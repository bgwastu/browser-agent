mod bridge;
mod mcp;
use axum::{
    Json, Router,
    extract::{Request, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode as Code},
    middleware::{self, Next},
    response::{
        Html, IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    env, fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};
use subtle::ConstantTimeEq;

type Shared = Arc<App>;
type Reply = Result<Json<Value>, Code>;
#[derive(Serialize, Deserialize, Clone)]
struct Device {
    label: String,
    digest: String,
}
struct App {
    origin: String,
    admin: String,
    mcp: String,
    path: PathBuf,
    writer: Mutex<()>,
    boot: String,
    started: Instant,
    devices: Mutex<HashMap<String, Device>>,
    sessions: Mutex<HashMap<String, Instant>>,
    codes: Mutex<HashMap<String, Instant>>,
    tickets: Mutex<HashMap<String, (String, Instant)>>,
    live: Mutex<HashMap<String, bridge::Connection>>,
    feed: Mutex<VecDeque<Value>>,
    notify: tokio::sync::watch::Sender<()>,
    seq: AtomicU64,
    attempts: Mutex<VecDeque<Instant>>,
}
fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn key() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}
fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}
fn matches_key(a: &str, b: &str) -> bool {
    bool::from(hash(a).as_bytes().ct_eq(hash(b).as_bytes()))
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|v| v.to_str().ok()).unwrap_or("")
}
fn bearer(h: &HeaderMap) -> &str {
    header(h, "authorization")
        .strip_prefix("Bearer ")
        .unwrap_or("")
}
fn cookie(h: &HeaderMap) -> &str {
    header(h, "cookie")
        .split(';')
        .find_map(|v| v.trim().strip_prefix("ba="))
        .unwrap_or("")
}
impl App {
    fn authenticated(&self, h: &HeaderMap) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(cookie(h))
            .is_some_and(|t| *t > Instant::now())
    }
    fn update(&self, change: impl FnOnce(&mut HashMap<String, Device>)) -> Result<(), Code> {
        // Serialize writers but allow status and dispatch during disk I/O.
        let _writer = self.writer.lock().unwrap();
        let mut next = self.devices.lock().unwrap().clone();
        change(&mut next);
        let tmp = self.path.with_extension("tmp");
        fs::write(&tmp, serde_json::to_vec(&next).unwrap())
            .and_then(|_| fs::rename(tmp, &self.path))
            .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
        *self.devices.lock().unwrap() = next;
        Ok(())
    }
}
async fn guard(State(app): State<Shared>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let h = req.headers();
    let origin = header(h, "origin");
    let ext = matches!(path, "/ext" | "/api/pair" | "/api/ticket");
    let valid_origin = origin.is_empty()
        || if ext {
            origin
                .strip_prefix("chrome-extension://")
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)))
        } else {
            origin == app.origin
        };
    if header(h, "host") != app.origin.split_once("://").unwrap().1 || !valid_origin {
        return Code::FORBIDDEN.into_response();
    }
    if path == "/mcp" {
        if !matches_key(bearer(h), &app.mcp) {
            return Code::UNAUTHORIZED.into_response();
        }
    } else if path.starts_with("/api/") && !ext && path != "/api/login" && !app.authenticated(h) {
        return Code::UNAUTHORIZED.into_response();
    }
    if req.method() == "POST" && path.starts_with("/api/") && !ext && origin != app.origin {
        return Code::FORBIDDEN.into_response();
    }
    if matches!(path, "/api/login" | "/api/pair") {
        let mut attempts = app.attempts.lock().unwrap();
        attempts.retain(|t| t.elapsed().as_secs() < 60);
        if attempts.len() >= 30 {
            return Code::TOO_MANY_REQUESTS.into_response();
        }
        attempts.push_back(Instant::now());
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("cache-control", "no-store".parse().unwrap());
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert(
        "content-security-policy",
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
            .parse()
            .unwrap(),
    );
    res
}
async fn login(State(a): State<Shared>, h: HeaderMap) -> Response {
    if !matches_key(&a.admin, bearer(&h)) {
        return Code::UNAUTHORIZED.into_response();
    }
    let token = key();
    let mut sessions = a.sessions.lock().unwrap();
    sessions.retain(|_, v| *v > Instant::now());
    sessions.insert(token.clone(), Instant::now() + Duration::from_secs(28800));
    let secure = if a.origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    (
        [(
            "set-cookie",
            format!("ba={token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=28800{secure}"),
        )],
        Code::OK,
    )
        .into_response()
}
async fn code(State(a): State<Shared>) -> Json<Value> {
    let token = key();
    let mut codes = a.codes.lock().unwrap();
    codes.retain(|_, v| *v > Instant::now());
    codes.insert(token.clone(), Instant::now() + Duration::from_secs(120));
    Json(json!({"pair":format!("{}#{token}",a.origin)}))
}
async fn pair(State(a): State<Shared>, Json(v): Json<Value>) -> Reply {
    let Some(until) = a
        .codes
        .lock()
        .unwrap()
        .remove(v["code"].as_str().unwrap_or(""))
    else {
        return Err(Code::UNAUTHORIZED);
    };
    if until <= Instant::now() {
        return Err(Code::UNAUTHORIZED);
    }
    let id = key()[..16].to_string();
    let credential = key();
    let device = Device {
        label: v["label"]
            .as_str()
            .unwrap_or("Browser")
            .chars()
            .take(40)
            .collect(),
        digest: hash(&credential),
    };
    let registry = a.clone();
    let device_id = id.clone();
    tokio::task::spawn_blocking(move || {
        registry.update(|d| {
            d.insert(device_id, device);
        })
    })
    .await
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)??;
    a.event(json!({"device":id,"state":"paired"}));
    Ok(Json(json!({"id":id,"credential":credential})))
}
async fn ticket(State(a): State<Shared>, h: HeaderMap, Json(v): Json<Value>) -> Reply {
    let id = v["id"].as_str().ok_or(Code::BAD_REQUEST)?;
    if !a
        .devices
        .lock()
        .unwrap()
        .get(id)
        .is_some_and(|d| bool::from(d.digest.as_bytes().ct_eq(hash(bearer(&h)).as_bytes())))
    {
        return Err(Code::UNAUTHORIZED);
    }
    if a.live.lock().unwrap().contains_key(id) {
        return Err(Code::CONFLICT);
    }
    let token = key();
    let mut tickets = a.tickets.lock().unwrap();
    tickets.retain(|_, (device, t)| *t > Instant::now() && device != id);
    tickets.insert(
        token.clone(),
        (id.to_owned(), Instant::now() + Duration::from_secs(15)),
    );
    Ok(Json(json!({"ticket":token})))
}
async fn revoke(State(a): State<Shared>, Json(v): Json<Value>) -> Reply {
    let id = v["id"].as_str().ok_or(Code::BAD_REQUEST)?;
    if !a.devices.lock().unwrap().contains_key(id) {
        return Err(Code::NOT_FOUND);
    }
    let registry = a.clone();
    let device_id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        registry.update(|d| {
            d.remove(&device_id);
        })
    })
    .await
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)??;
    a.event(json!({"device":id,"state":"revoked"}));
    Ok(Json(json!({"ok":true})))
}
async fn status(State(a): State<Shared>) -> Json<Value> {
    let devices = a.devices.lock().unwrap();
    let live = a.live.lock().unwrap();
    let list: Vec<_> = devices
        .iter()
        .map(|(id, d)| {
            let mut v = json!({"id":id,"label":d.label});
            if let Some(c) = live.get(id) {
                v["info"] = c.info.clone();
                v["age"] = json!(c.seen.elapsed().as_secs());
                v["pending"] = json!(c.pending);
                v["queued"] = json!(c.tx.max_capacity() - c.tx.capacity());
            }
            v
        })
        .collect();
    Json(json!({"devices":list,"uptime":a.started.elapsed().as_secs()}))
}
async fn events(State(a): State<Shared>, h: HeaderMap) -> Response {
    let mut rx = a.notify.subscribe();
    let mut cursor = header(&h, "last-event-id")
        .split_once(':')
        .filter(|(boot, _)| *boot == a.boot)
        .and_then(|(_, n)| n.parse::<u64>().ok())
        .unwrap_or(0);
    let reset = cursor == 0 && !header(&h, "last-event-id").is_empty();
    let stream = async_stream::stream! {
        if reset {
            yield Ok::<_,std::convert::Infallible>(Event::default().event("reset").data("{}"));
        }
        loop{
            if !a.authenticated(&h){break}
            let batch:Vec<_>=a.feed.lock().unwrap().iter().filter(|v|v["id"].as_u64().unwrap()>cursor&&v["time"].as_u64().unwrap()+900>=epoch()).cloned().collect();
            for entry in batch{
                cursor=entry["id"].as_u64().unwrap();
                yield Ok::<_,std::convert::Infallible>(Event::default().id(format!("{}:{cursor}",a.boot)).data(entry.to_string()));
            }
            tokio::select!{_=rx.changed()=>{},_=tokio::time::sleep(Duration::from_secs(10))=>{}}
        }
    };
    (
        [("x-accel-buffering", "no")],
        Sse::new(stream).keep_alive(KeepAlive::default()),
    )
        .into_response()
}
fn routes(a: Shared) -> Router {
    Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../web/index.html")) }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [("content-type", "text/javascript")],
                    include_str!("../web/app.js"),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async {
                (
                    [("content-type", "text/css")],
                    include_str!("../web/style.css"),
                )
            }),
        )
        .route(
            "/logo.png",
            get(|| async {
                (
                    [("content-type", "image/png")],
                    include_bytes!("../extension/browser/icons/icon-128.png").as_slice(),
                )
            }),
        )
        .route("/healthz", get(|| async { Json(json!({"ok":true})) }))
        .route("/api/login", post(login))
        .route(
            "/api/logout",
            post(|State(a): State<Shared>, h: HeaderMap| async move {
                a.sessions.lock().unwrap().remove(cookie(&h));
                Code::OK
            }),
        )
        .route("/api/code", post(code))
        .route("/api/pair", post(pair))
        .route("/api/ticket", post(ticket))
        .route("/api/revoke", post(revoke))
        .route("/api/status", get(status))
        .route("/api/events", get(events))
        .route(
            "/ext",
            get(|State(a): State<Shared>, ws: WebSocketUpgrade| async move {
                // Use the same serialized byte limit as the extension.
                ws.max_message_size(protocol::reply_limit())
                    .max_frame_size(protocol::reply_limit())
                    .on_upgrade(move |ws| a.socket(ws))
            }),
        )
        .with_state(a.clone())
        .merge(mcp::service(a.clone()))
        .layer(middleware::from_fn_with_state(a, guard))
}
fn valid_keys(admin: &str, mcp: &str, shared: bool) -> bool {
    if admin == mcp {
        shared && admin.len() >= 20 && admin.bytes().all(|b| b.is_ascii_graphic())
    } else {
        admin.len() >= 32 && mcp.len() >= 32
    }
}

#[test]
fn shared_keys_require_explicit_opt_in() {
    let long = "x".repeat(32);
    let shared = "s".repeat(22);
    assert!(valid_keys(&long, &"y".repeat(32), false));
    assert!(!valid_keys(&long, &long, false));
    assert!(!valid_keys(&shared, &long, true));
    assert!(!valid_keys("short", "short", true));
    assert!(valid_keys(&shared, &shared, true));
}

#[tokio::main]
async fn main() {
    if env::args().nth(1).as_deref() == Some("keys") {
        println!("ADMIN_KEY={}\nMCP_KEY={}", key(), key());
        return;
    }
    let admin = env::var("ADMIN_KEY").expect("Set ADMIN_KEY");
    let mcp = env::var("MCP_KEY").expect("Set MCP_KEY");
    let shared = env::var("ALLOW_SHARED_KEY").as_deref() == Ok("true");
    assert!(
        valid_keys(&admin, &mcp, shared),
        "Use distinct keys of at least 32 bytes or explicitly enable a shared key of at least 20 bytes"
    );
    let addr = env::var("BIND").unwrap_or_else(|_| "127.0.0.1:3000".into());
    let origin = env::var("ORIGIN").unwrap_or_else(|_| format!("http://{addr}"));
    let uri = origin.parse::<axum::http::Uri>().expect("Invalid ORIGIN");
    assert!(
        uri.path() == "/"
            && !origin.ends_with('/')
            && !origin.contains('@')
            && uri.host().is_some()
            && uri.query().is_none()
            && (uri.scheme_str() == Some("https")
                || uri.scheme_str() == Some("http")
                    && matches!(uri.host(), Some("localhost" | "127.0.0.1"))),
        "ORIGIN must be HTTPS or HTTP loopback without trailing slash"
    );
    let path = PathBuf::from(env::var("DEVICE_FILE").unwrap_or_else(|_| "devices.json".into()));
    let devices = match fs::read(&path) {
        Ok(data) => serde_json::from_slice(&data).expect("Invalid device file"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(e) => panic!("{e}"),
    };
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind listener");
    eprintln!("Browser Agent listening at {origin}");
    let a = Arc::new(App {
        origin,
        admin,
        mcp,
        path,
        writer: Mutex::new(()),
        devices: Mutex::new(devices),
        boot: key()[..12].into(),
        started: Instant::now(),
        sessions: Mutex::default(),
        codes: Mutex::default(),
        tickets: Mutex::default(),
        live: Mutex::default(),
        feed: Mutex::default(),
        attempts: Mutex::default(),
        notify: tokio::sync::watch::channel(()).0,
        seq: AtomicU64::new(1),
    });
    axum::serve(listener, routes(a)).await.unwrap();
}
