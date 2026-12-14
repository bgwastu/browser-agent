//! Black-box tests. Both credentials and browser profiles are disposable.
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Response};
use serde_json::{Value, json};
use std::{
    process::{Child, Command},
    time::Duration,
};
use tempfile::TempDir;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
struct Test {
    _server: Process,
    dir: TempDir,
    base: String,
    client: Client,
    admin: String,
    mcp: String,
    cookie: String,
}
impl Test {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let addr = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let admin = hex::encode(rand::random::<[u8; 32]>());
        let mcp = hex::encode(rand::random::<[u8; 32]>());
        let base = format!("http://{addr}");
        let child = Command::new(env!("CARGO_BIN_EXE_browser-agent"))
            .env("BIND", addr.to_string())
            .env("ORIGIN", &base)
            .env("ADMIN_KEY", &admin)
            .env("MCP_KEY", &mcp)
            .env("DEVICE_FILE", dir.path().join("devices.json"))
            .spawn()
            .unwrap();
        let mut t = Self {
            _server: Process(child),
            dir,
            base,
            client: Client::new(),
            admin,
            mcp,
            cookie: String::new(),
        };
        for _ in 0..100 {
            if t.client
                .get(format!("{}/healthz", t.base))
                .send()
                .await
                .is_ok()
            {
                break;
            }
            sleep(Duration::from_millis(40)).await;
        }
        let r = t
            .client
            .post(format!("{}/api/login", t.base))
            .header("origin", &t.base)
            .bearer_auth(&t.admin)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        t.cookie = r.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .into();
        t
    }
    async fn api(&self, path: &str, v: Value) -> Response {
        self.client
            .post(format!("{}/api/{path}", self.base))
            .header(
                "origin",
                if path == "pair" {
                    "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
                } else {
                    &self.base
                },
            )
            .header("cookie", &self.cookie)
            .json(&v)
            .send()
            .await
            .unwrap()
    }
    async fn code(&self) -> String {
        self.api("code", json!({}))
            .await
            .json::<Value>()
            .await
            .unwrap()["pair"]
            .as_str()
            .unwrap()
            .to_string()
    }
    async fn devices(&self) -> Vec<Value> {
        self.client
            .get(format!("{}/api/status", self.base))
            .header("cookie", &self.cookie)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["devices"]
            .as_array()
            .unwrap()
            .clone()
    }
    async fn rpc(&self, method: &str, params: Value) -> Value {
        let r = self
            .client
            .post(format!("{}/mcp", self.base))
            .bearer_auth(&self.mcp)
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .json(&json!({"jsonrpc":"2.0","method":method,"params":params,"id":1}))
            .send()
            .await
            .unwrap();
        let raw = r.text().await.unwrap();
        let v: Value =
            serde_json::from_str(&raw).unwrap_or_else(|_| panic!("Unexpected response {raw}"));
        assert!(v["error"].is_null(), "{v}");
        v["result"].clone()
    }
    async fn call(&self, name: &str, args: Value) -> Value {
        self.rpc(
            "tools/call",
            json!({"name":format!("browser_{name}"),"arguments":args}),
        )
        .await
    }
    async fn tool(&self, name: &str, args: Value) -> String {
        let r = self.call(name, args).await;
        assert_ne!(r["isError"], true, "{name}: {r}");
        r["content"][0]["text"].as_str().unwrap().into()
    }
}
#[tokio::test]
async fn authentication_and_schema() {
    let t = Test::new().await;
    for path in ["api/status", "api/events", "mcp"] {
        let r = t
            .client
            .get(format!("{}/{path}", t.base))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 401);
    }
    let r = t
        .client
        .post(format!("{}/mcp", t.base))
        .bearer_auth(&t.admin)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let r = t
        .client
        .post(format!("{}/api/code", t.base))
        .header("cookie", &t.cookie)
        .header("origin", "https://example.org")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 403);
    let init=t.rpc("initialize",json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}})).await;
    assert!(init["capabilities"]["tools"].is_object());
    let tools = t.rpc("tools/list", json!({})).await;
    assert_eq!(tools["tools"].as_array().unwrap().len(), 11);
    assert_eq!(t.call("click", json!({"tab_id":1})).await["isError"], true);
    assert_eq!(t.call("tabs", json!({})).await["isError"], true);
    let code = t.code().await;
    let body = json!({"label":"private name","code":code.split_once('#').unwrap().1});
    assert_eq!(t.api("pair", body.clone()).await.status(), 200);
    assert_eq!(t.api("pair", body).await.status(), 401);
    assert_eq!(t.devices().await.len(), 1);
    let mut sse = t
        .client
        .get(format!("{}/api/events", t.base))
        .header("cookie", &t.cookie)
        .send()
        .await
        .unwrap();
    let chunk = timeout(Duration::from_secs(2), sse.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let event = String::from_utf8(chunk.to_vec()).unwrap();
    assert!(event.contains("paired") && !event.contains("private name") && !event.contains(&code));
    assert_eq!(t.api("logout", json!({})).await.status(), 200);
    assert_eq!(t.api("code", json!({})).await.status(), 401);
}
struct Browser {
    _chrome: Process,
    port: u16,
}
impl Browser {
    async fn launch(t: &Test, name: &str) -> Self {
        let profile = t.dir.path().join(name);
        let extension = std::fs::canonicalize("extension/dist").expect("Run make extension first");
        let mut command =
            Command::new(std::env::var("CHROMIUM").expect("Set CHROMIUM to Chrome for Testing"));
        // Hosted Linux runners restrict unprivileged user namespaces. This
        // throwaway profile only loads the test server and local fixtures.
        if cfg!(target_os = "linux") && std::env::var_os("GITHUB_ACTIONS").is_some() {
            command.arg("--no-sandbox");
        }
        let child = command
            .args([
                "--headless=new",
                "--window-size=1360,1170",
                "--no-first-run",
                "--no-default-browser-check",
                "--use-mock-keychain",
                "--remote-debugging-port=0",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg(format!("--load-extension={}", extension.display()))
            .arg(format!(
                "--disable-extensions-except={}",
                extension.display()
            ))
            .arg(&t.base)
            .spawn()
            .unwrap();
        let mut chrome = Process(child);
        let port = loop {
            if let Some(status) = chrome.0.try_wait().unwrap() {
                panic!("Chromium exited at startup: {status}");
            }
            if let Ok(f) = std::fs::read_to_string(profile.join("DevToolsActivePort")) {
                break f.lines().next().unwrap().parse().unwrap();
            }
            sleep(Duration::from_millis(100)).await;
        };
        let b = Self {
            _chrome: chrome,
            port,
        };
        b.target("/agent-worker.js").await;
        b
    }
    async fn open(t: &Test, name: &str) -> Self {
        let b = Self::launch(t, name).await;
        let port = b.port;
        let worker = b.target("/agent-worker.js").await;
        let url = worker["url"]
            .as_str()
            .unwrap()
            .replace("agent-worker.js", "popup.html");
        t.client
            .put(format!("http://127.0.0.1:{port}/json/new?{url}"))
            .send()
            .await
            .unwrap();
        b.target("popup.html").await;
        sleep(Duration::from_millis(300)).await;
        let pair = t.code().await;
        b.js("popup.html",&format!("document.querySelector('#name').value='{name}';document.querySelector('#code').value='{pair}';document.querySelector('#pair').requestSubmit();true")).await;
        for _ in 0..80 {
            if t.devices()
                .await
                .iter()
                .any(|d| d["label"] == name && d["info"].is_object())
            {
                return b;
            }
            sleep(Duration::from_millis(100)).await;
        }
        panic!(
            "Connection failed: {}",
            b.js("popup.html", "document.body.innerText").await
        )
    }
    async fn wait_for_state(&self, console: &str, expected: &str) {
        let state = self
            .js(
                console,
                &format!(
                    r#"new Promise(resolve=>{{
            let attempts=0;
            const poll=setInterval(()=>{{
                const state=document.querySelector('#local').dataset.state;
                if(state==='{expected}'||++attempts>80){{clearInterval(poll);resolve(state)}}
            }},100);
        }})"#
                ),
            )
            .await;
        assert_eq!(state, expected);
    }
    async fn request(&self, console: &str) {
        self.cdp(console, "Page.bringToFront", json!({})).await;
        let point=self.js(console,"(()=>{const r=document.querySelector('#pair').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()").await;
        for kind in ["mousePressed", "mouseReleased"] {
            self.cdp(
                console,
                "Input.dispatchMouseEvent",
                json!({"type":kind,"x":point[0],"y":point[1],"button":"left","clickCount":1}),
            )
            .await;
        }
        self.target("/approve.html").await;
        let origin = self
            .js(
                "/approve.html",
                r#"new Promise(resolve=>{
            let n=0;const poll=setInterval(()=>{
                const current=document.querySelector('#origin')?.textContent;
                if(current||++n>20){clearInterval(poll);resolve(current)}
            },100);
        })"#,
            )
            .await;
        assert_eq!(origin, console.trim_end_matches('/'));
    }
    async fn accept(&self, console: &str) {
        self.js("/approve.html","document.querySelector('#name').value='Work';document.querySelector('#approval').requestSubmit();true").await;
        sleep(Duration::from_millis(500)).await;
        self.js(console, "window.dispatchEvent(new Event('focus'))")
            .await;
        self.wait_for_state(console, "connected").await;
    }
    async fn target(&self, suffix: &str) -> Value {
        for _ in 0..50 {
            let list = reqwest::get(format!("http://127.0.0.1:{}/json/list", self.port))
                .await
                .unwrap()
                .json::<Vec<Value>>()
                .await
                .unwrap();
            if let Some(t) = list.into_iter().find(|v| {
                v["url"]
                    .as_str()
                    .is_some_and(|u| u.split('#').next().is_some_and(|url| url.ends_with(suffix)))
            }) {
                return t;
            }
            sleep(Duration::from_millis(100)).await;
        }
        panic!("Missing target {suffix}");
    }
    async fn js(&self, suffix: &str, script: &str) -> Value {
        self.cdp(
            suffix,
            "Runtime.evaluate",
            json!({"expression":script,"returnByValue":true,"awaitPromise":true}),
        )
        .await["result"]["value"]
            .clone()
    }
    async fn cdp(&self, suffix: &str, method: &str, params: Value) -> Value {
        let t = self.target(suffix).await;
        let (mut ws, _) = connect_async(t["webSocketDebuggerUrl"].as_str().unwrap())
            .await
            .unwrap();
        ws.send(Message::text(
            json!({"id":1,"method":method,"params":params}).to_string(),
        ))
        .await
        .unwrap();
        while let Some(Ok(msg)) = ws.next().await {
            let r: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if r["id"] == 1 {
                assert!(r["result"]["exceptionDetails"].is_null(), "{r}");
                assert!(r["error"].is_null(), "{r}");
                return r["result"].clone();
            }
        }
        panic!("DevTools disconnected")
    }
}
#[tokio::test]
#[ignore = "Requires unpacked extension and Chrome for Testing"]
async fn real_browsers() {
    timeout(Duration::from_secs(80), scenario())
        .await
        .expect("Chromium test timed out")
}
async fn scenario() {
    let t = Test::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app=axum::Router::new().fallback(||async{axum::response::Html(r#"<title>Fixture</title><main><h1>Invoices</h1><label>Name<input></label><button onclick="document.querySelector('p').textContent='Saved '+document.querySelector('input').value;console.error('saved')">Save</button><p></p><input type="file" aria-label="Report"></main>"#)});
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let b = Browser::launch(&t, "Work").await;
    let console = format!("{}/", t.base);
    b.js(&console,&format!("document.querySelector('#key').value='{}';document.querySelector('#login').requestSubmit();true",t.admin)).await;
    sleep(Duration::from_millis(400)).await;
    assert_eq!(
        b.js(&console, "document.querySelector('#home').hidden")
            .await,
        false
    );
    assert_eq!(
        b.js(
            &console,
            "document.querySelector('#install').hidden && !document.querySelector('#pair').hidden"
        )
        .await,
        true
    );
    b.wait_for_state(&console, "unpaired").await;
    b.js(&console, "document.querySelector('#pair').click();true")
        .await;
    sleep(Duration::from_millis(150)).await;
    assert_eq!(
        b.js(
            "/agent-worker.js",
            "chrome.storage.session.get('approval').then(x => !x.approval)"
        )
        .await,
        true
    );
    b.request(&console).await;
    assert!(t.devices().await.is_empty());
    if let Ok(path) = std::env::var("APPROVAL_PREVIEW") {
        let shot = b
            .cdp("/approve.html", "Page.captureScreenshot", json!({}))
            .await;
        std::fs::write(path, shot["data"].as_str().unwrap()).unwrap();
    }
    b.js(
        "/approve.html",
        "document.querySelector('#cancel').click();true",
    )
    .await;
    sleep(Duration::from_millis(250)).await;
    b.js(&console, "window.dispatchEvent(new Event('focus'))")
        .await;
    b.wait_for_state(&console, "unpaired").await;
    assert!(t.devices().await.is_empty());
    b.request(&console).await;
    b.accept(&console).await;
    assert_eq!(t.devices().await.len(), 1);
    assert_eq!(b.js(&console,"document.querySelector('#pair').hidden && document.querySelector('#local-title').textContent==='Work'").await,true);
    assert_eq!(
        b.js("/agent-worker.js", "chrome.action.getBadgeText({})")
            .await,
        ""
    );
    assert_eq!(
        b.js(
            &console,
            r#"document.dispatchEvent(new Event('browser-agent:present'));
        !document.querySelector('#update').hidden && document.querySelector('#pair').hidden"#
        )
        .await,
        true
    );
    // Simulate an absent local extension with an already connected remote browser.
    assert_eq!(b.js(&console,r#"new Promise(resolve=>{
        document.addEventListener("browser-agent:check", e=>e.stopImmediatePropagation(), {capture:true,once:true});
        window.dispatchEvent(new Event("focus"));
        setTimeout(()=>resolve(!document.querySelector('#install').hidden),1000)
    })"#).await,true);
    b.js(&console, "window.dispatchEvent(new Event('focus'))")
        .await;
    b.wait_for_state(&console, "connected").await;
    let mut target = Value::Null;
    for kind in ["normal", "popup"] {
        let info=b.js("/agent-worker.js",&format!("chrome.windows.create({{type:'{kind}',url:'{base}/{kind}'}}).then(w=>[w.id,w.tabs[0].id])")).await;
        if kind == "normal" {
            target = info[0].clone()
        }
        let tabs = t.tool("tabs", json!({})).await;
        assert!(
            tabs.contains(&format!("Window {}", info[0])) && tabs.contains(kind),
            "{tabs}"
        );
        assert!(
            t.tool("read", json!({"tab_id":info[1]}))
                .await
                .contains("Invoices")
        );
    }
    let opened = t
        .tool(
            "navigate",
            json!({"window_id":target,"url":base,"group":"Testing"}),
        )
        .await;
    let tab = serde_json::from_str::<Value>(&opened).unwrap()["opened"].clone();
    assert_eq!(tab["window_id"], target);
    let id = &tab["tab_id"];
    let read = t.tool("read", json!({"tab_id":id,"scope":"main"})).await;
    let find = |needle: &str| {
        read.lines()
            .find(|l| l.contains(needle))
            .unwrap_or_else(|| panic!("{read}"))
            .split(']')
            .next()
            .unwrap()
            .trim_start_matches('[')
            .to_owned()
    };
    let name = find("textbox");
    let save = find("button");
    let file = find("Report");
    t.tool("logs", json!({"tab_id":id})).await;
    t.tool(
        "fill",
        json!({"tab_id":id,"fields":[{"ref":name,"value":"Ada"}]}),
    )
    .await;
    t.tool("key", json!({"tab_id":id,"key":"End"})).await;
    assert!(
        t.tool(
            "click",
            json!({"tab_id":id,"ref":save,"wait_for":"Saved Ada"})
        )
        .await
        .contains("Saved Ada")
    );
    let logs = t
        .tool("logs", json!({"tab_id":id,"errors_only":true}))
        .await;
    assert!(logs.contains("saved"), "{logs}");
    let cursor = serde_json::from_str::<Value>(&logs).unwrap()["cursor"].clone();
    assert!(
        !t.tool("logs", json!({"tab_id":id,"since":cursor}))
            .await
            .contains("saved")
    );
    t.tool(
        "upload",
        json!({"tab_id":id,"ref":file,"files":[{"data":"SGk=","name":"file.txt"}]}),
    )
    .await;
    assert!(
        t.tool("eval", json!({"tab_id":id,"code":"return document.title"}))
            .await
            .contains("Fixture")
    );
    assert_eq!(
        t.call(
            "screenshot",
            json!({"tab_id":id,"quality":60,"max_edge":512})
        )
        .await["content"][0]["type"],
        "image"
    );
    let denied = t
        .call(
            "eval",
            json!({"tab_id":id,"world":"main","code":"return 42"}),
        )
        .await;
    assert_eq!(denied["isError"], true);
    assert_eq!(
        t.call("navigate", json!({"url":base,"window_id":-999}))
            .await["isError"],
        true
    );
    assert!(
        t.tool(
            "tabs",
            json!({"window_id":target,"query":"Fixture","group":"Testing"})
        )
        .await
        .contains("Testing")
    );
    assert!(
        t.tool("logs", json!({"tab_id":id,"recording":"stop"}))
            .await
            .contains("stopped")
    );
    t.tool("close", json!({"tab_id":id})).await;
    let _second = Browser::open(&t, "Personal").await;
    assert_eq!(t.call("tabs", json!({})).await["isError"], true);
    b.cdp(&console, "Page.bringToFront", json!({})).await;
    let content = b
        .js(
            &console,
            r#"new Promise(resolve=>{let n=0;const timer=setInterval(()=>{
        const feed=document.querySelector('#events').innerText;
        if((feed.includes('close')&&document.querySelectorAll('#devices article').length===2)||++n>50){clearInterval(timer);resolve(feed)}
    },100)})"#,
        )
        .await;
    assert_eq!(
        b.js(&console, "document.querySelector('#install').hidden")
            .await,
        true
    );
    let activity = content.as_str().unwrap();
    assert!(
        activity.contains("close") && activity.contains("fill"),
        "Missing live events"
    );
    for private in ["Ada", "file.txt", "document.title", "Invoices", "Fixture"] {
        assert!(
            !activity.contains(private),
            "Page content leaked into the console"
        )
    }
    if let Ok(path) = std::env::var("CONSOLE_PREVIEW") {
        let shot = b.cdp(&console, "Page.captureScreenshot", json!({})).await;
        std::fs::write(path, shot["data"].as_str().unwrap()).unwrap();
    }
    let devices = t.devices().await;
    let first = devices.iter().find(|d| d["label"] == "Work").unwrap();
    assert!(
        t.tool("tabs", json!({"device_id":first["id"]}))
            .await
            .contains("Fixture")
    );
    b.js(
        "/agent-worker.js",
        "chrome.storage.local.set({paused:true})",
    )
    .await;
    assert_eq!(
        t.call("tabs", json!({"device_id":first["id"]})).await["isError"],
        true
    );
    b.js(&console, "window.dispatchEvent(new Event('focus'))")
        .await;
    b.wait_for_state(&console, "paused").await;
    b.request(&console).await;
    b.accept(&console).await;
    b.js(
        "/agent-worker.js",
        "chrome.storage.local.set({offline:true})",
    )
    .await;
    b.js(&console, "window.dispatchEvent(new Event('focus'))")
        .await;
    b.wait_for_state(&console, "offline").await;
    b.request(&console).await;
    b.accept(&console).await;
    assert_eq!(t.devices().await.len(), 2);
    assert_eq!(
        t.api("revoke", json!({"id":first["id"]})).await.status(),
        200
    );
    assert_eq!(t.devices().await.len(), 1);
    b.wait_for_state(&console, "revoked").await;
    b.request(&console).await;
    b.accept(&console).await;
    let registrations = t.devices().await;
    assert_eq!(registrations.len(), 2);
    assert!(registrations.iter().all(|d| d["id"] != first["id"]));
}
