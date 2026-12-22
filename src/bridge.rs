use crate::*;
use axum::extract::ws::{Message, WebSocket};
use tokio::sync::{mpsc, oneshot};

pub struct Connection {
    pub tx: mpsc::Sender<Work>,
    pub seen: Instant,
    pub info: Value,
    pub pending: usize,
}
const CALL_LIMIT: Duration = Duration::from_secs(90);
pub struct Work {
    admitted: Instant,
    dispatched: oneshot::Sender<()>,
    pub method: String,
    pub params: Value,
    pub agent: String,
    pub reply: oneshot::Sender<Result<Value, String>>,
}
struct Pending {
    reply: oneshot::Sender<Result<Value, String>>,
    start: Instant,
    meta: Value,
    action: String,
}

impl App {
    pub fn event(&self, mut event: Value) {
        let mut feed = self.feed.lock().unwrap();
        let now = epoch();
        event["time"] = json!(now);
        event["id"] = json!(self.seq.fetch_add(1, Ordering::Relaxed));
        feed.push_back(event);
        while feed.len() > 500
            || feed
                .front()
                .is_some_and(|v| v["time"].as_u64().unwrap() + 900 < now)
        {
            feed.pop_front();
        }
        self.notify.send_replace(());
    }

    pub async fn run(&self, method: String, params: Value, agent: String) -> Result<Value, String> {
        let admitted = Instant::now();
        let (dispatched, mut sent) = oneshot::channel();
        let (tx, rx) = oneshot::channel();
        {
            let devices = self.devices.lock().unwrap();
            let id = match params["device_id"].as_str() {
                Some(d) => d,
                None if devices.len() == 1 => devices.keys().next().unwrap(),
                None if devices.is_empty() => {
                    return Err("Pair a browser in the console first".into());
                }
                _ => {
                    return Err(format!(
                        "Specify device_id. Paired IDs: {}",
                        devices.keys().cloned().collect::<Vec<_>>().join(", ")
                    ));
                }
            };
            if !devices.contains_key(id) {
                return Err("Unknown device".into());
            }
            let connections = self.live.lock().unwrap();
            let conn = connections.get(id).ok_or("Device offline")?;
            conn.tx
                .try_send(Work {
                    admitted,
                    dispatched,
                    method,
                    params,
                    agent,
                    reply: tx,
                })
                .map_err(|_| "Browser queue full or disconnected")?;
        }
        match tokio::time::timeout_at((admitted + CALL_LIMIT).into(), rx).await {
            Ok(result) => {
                result.map_err(|_| "Browser disconnected. Check the outcome before retrying.")?
            }
            Err(_) => {
                // Close first so a concurrent dequeue cannot send after we report a queue timeout.
                sent.close();
                if sent.try_recv().is_ok() {
                    Err("Browser timed out. Check the outcome before retrying.".into())
                } else {
                    Err("Timed out in the queue. No browser action was dispatched.".into())
                }
            }
        }
    }

    pub async fn socket(self: Arc<Self>, mut ws: WebSocket) {
        let Ok(Some(Ok(Message::Text(raw)))) =
            tokio::time::timeout(Duration::from_secs(5), ws.recv()).await
        else {
            return;
        };
        let Ok(hello) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        if hello["protocol"] != 2 {
            return;
        }
        let Some(id) = self
            .tickets
            .lock()
            .unwrap()
            .remove(hello["ticket"].as_str().unwrap_or(""))
            .filter(|(_, until)| *until > Instant::now())
            .map(|(id, _)| id)
        else {
            return;
        };
        let (tx, mut rx) = mpsc::channel(16);
        let version = |k: &str| {
            hello[k]
                .as_str()
                .unwrap_or("")
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == '.')
                .take(24)
                .collect::<String>()
        };
        let browser = match hello["browser"].as_str() {
            Some("Brave") => "Brave",
            Some("Chrome") => "Chrome",
            Some("Edge") => "Edge",
            _ => "Chromium",
        };
        let build: String = hello["build"]
            .as_str()
            .unwrap_or("")
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(24)
            .collect();
        let info = json!({"browser":browser,"version":version("version"),"build":build});
        {
            let devices = self.devices.lock().unwrap();
            let mut live = self.live.lock().unwrap();
            if !devices.contains_key(&id) || live.contains_key(&id) {
                return;
            }
            live.insert(
                id.clone(),
                Connection {
                    tx,
                    seen: Instant::now(),
                    info,
                    pending: 0,
                },
            );
        }
        self.event(json!({"device":id,"state":"connected"}));
        let mut pending = HashMap::<String, Pending>::new();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut last = Instant::now();
        if ws
            .send(Message::Text(
                json!({"ready":true,"device":id}).to_string().into(),
            ))
            .await
            .is_ok()
        {
            'session: loop {
                tokio::select! {
                    _ = tick.tick() => {
                        if last.elapsed().as_secs() > 60 || !self.devices.lock().unwrap().contains_key(&id) {
                            break;
                        }
                        let expired = pending.iter()
                            .filter(|(_, p)| p.reply.is_closed() || p.start.elapsed() >= CALL_LIMIT)
                            .map(|(key, _)| key.clone()).collect::<Vec<_>>();
                        for key in expired {
                            let p = pending.remove(&key).unwrap();
                            let state = if p.start.elapsed() >= CALL_LIMIT { "timeout" } else { "cancelled" };
                            finish(&self, p, state, Err("Outcome uncertain. Check the tab before retrying.".into()));
                            if !send(&mut ws, json!({"cancel":key})).await { break 'session }
                        }
                    }
                    Some(work) = rx.recv(), if pending.len() < 16 => {
                        if work.reply.is_closed() { continue }
                        if !self.devices.lock().unwrap().contains_key(&id) { break }
                        let queued = work.admitted.elapsed();
                        if queued >= CALL_LIMIT {
                            let _ = work.reply.send(Err("Timed out in the queue. No browser action was dispatched.".into()));
                            continue
                        }
                        if work.dispatched.send(()).is_err() { continue }
                        let key = self.seq.fetch_add(1, Ordering::Relaxed).to_string();
                        let alias = hash(&format!("{}{}", self.boot, work.agent));
                        let mut meta = json!({
                            "device":id, "call":key, "queue_ms":queued.as_millis(), "tool":work.method,
                            "state":"started", "agent":&alias[..8]
                        });
                        for field in ["tab_id", "window_id"] {
                            if work.params[field].is_number() { meta[field] = work.params[field].clone() }
                        }
                        let mut action = work.method.clone();
                        if let Some(steps) = work.params["steps"].as_array() {
                            let actions = steps.iter().filter_map(|s| s["action"].as_str()).collect::<Vec<_>>();
                            action = actions.last().unwrap_or(&"execute").to_string();
                            meta["tool"] = json!(actions.join(" → "));
                        }
                        self.event(meta.clone());
                        pending.insert(key.clone(), Pending { meta, action, start:work.admitted, reply:work.reply });
                        let request = json!({"id":key,"timeout_ms":(CALL_LIMIT-queued).as_millis(),"method":work.method,"params":work.params,"agent":work.agent});
                        if !send(&mut ws, request).await { break }
                    }
                    frame = ws.recv() => {
                        let Some(Ok(frame)) = frame else { break };
                        if matches!(frame, Message::Close(_)) { break }
                        let Message::Text(text) = frame else { continue };
                        let Ok(mut value) = serde_json::from_str::<Value>(&text) else {
                            // Ignore an unreadable payload without interrupting independent tabs.
                            // Serde can often skip the invalid result while recovering its call ID.
                            #[derive(Deserialize)]
                            struct Envelope { id: String }
                            if let Ok(envelope) = serde_json::from_str::<Envelope>(&text)
                                && let Some(p) = pending.remove(&envelope.id) {
                                finish(&self, p, "failed", Err("Malformed browser reply. Check the tab before retrying.".into()));
                            }
                            continue
                        };
                        last = Instant::now();
                        if let Some(c) = self.live.lock().unwrap().get_mut(&id) {
                            c.seen = last;
                            if value["type"] == "ping" {
                                c.info["paused"] = json!(value["paused"]==true);
                                for k in ["windows", "tabs"] { c.info[k] = json!(value[k].as_u64()) }
                            }
                        }
                        if let Some(mut p) = value["id"].as_str().and_then(|key| pending.remove(key)) {
                            p.meta["bytes"] = json!(text.len());
                            if let Some(e) = value["error"].as_str() {
                                finish(&self, p, "failed", Err(e.into()))
                            } else if !value["error"].is_null() || !valid_result(&p.action, &value["result"]) {
                                finish(&self, p, "failed", Err("Invalid browser reply. Check the tab before retrying.".into()))
                            } else {
                                finish(&self, p, "ok", Ok(value["result"].take()))
                            }
                        }
                    }
                }
                if let Some(c) = self.live.lock().unwrap().get_mut(&id) {
                    c.pending = pending.len()
                } else {
                    break;
                }
            }
        }
        self.live.lock().unwrap().remove(&id);
        for (_, p) in pending {
            finish(
                &self,
                p,
                "interrupted",
                Err("Disconnected. Check outcome before retrying.".into()),
            )
        }
        self.event(json!({"device":id,"state":"disconnected"}));
    }
}
// The MCP formatter unwraps these fields into text or image content.
fn valid_result(action: &str, result: &Value) -> bool {
    match action {
        "read" => result["text"].is_string(),
        "tabs" => result["tabs"].is_array(),
        "screenshot" => result["data"].as_str().is_some_and(|data| !data.is_empty()),
        "wait" => result["found"] == true,
        "close" => result["closed"].is_number(),
        "eval" => result.get("value").is_some(),
        _ => result.as_object().is_some_and(|v| !v.is_empty()),
    }
}

async fn send(ws: &mut WebSocket, v: Value) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_secs(5),
            ws.send(Message::Text(v.to_string().into()))
        )
        .await,
        Ok(Ok(()))
    )
}
fn finish(app: &App, mut p: Pending, state: &str, result: Result<Value, String>) {
    p.meta["state"] = json!(state);
    let total = p.start.elapsed().as_millis();
    p.meta["ms"] = json!(total);
    p.meta["browser_ms"] =
        json!(total.saturating_sub(p.meta["queue_ms"].as_u64().unwrap_or_default() as u128));
    app.event(p.meta);
    let _ = p.reply.send(result);
}
