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
        self.rpc_as("Test", method, params).await
    }
    async fn rpc_as(&self, agent: &str, method: &str, params: Value) -> Value {
        let r = self
            .client
            .post(format!("{}/mcp", self.base))
            .bearer_auth(&self.mcp)
            .header("x-agent-id", agent)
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
    async fn call(&self, name: &str, mut args: Value) -> Value {
        let mut name = name;
        if !matches!(name, "execute" | "tabs" | "status") {
            let mut params = json!({});
            for key in ["tab_id", "device_id"] {
                if let Some(v) = args.as_object_mut().unwrap().remove(key) {
                    params[key] = v
                }
            }
            args["action"] = json!(name);
            params["steps"] = json!([args]);
            args = params;
            name = "execute";
        }
        self.rpc("tools/call", json!({"name":name,"arguments":args}))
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
    assert_eq!(
        tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["status", "tabs", "execute"]
    );
    assert_eq!(t.tool("status", json!({})).await, r#"{"devices":[]}"#);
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
/// Another extension that puts its own frame on a page's focused field, as password managers do.
fn neighbor(dir: &std::path::Path) -> std::path::PathBuf {
    let path = dir.join("neighbor");
    std::fs::create_dir_all(&path).unwrap();
    let manifest = json!({
        "manifest_version": 3, "name": "Neighbor", "version": "1",
        "content_scripts": [{"matches": ["http://*/*"], "js": ["content.js"]}],
        "web_accessible_resources": [{"resources": ["menu.html"], "matches": ["http://*/*"]}],
    });
    std::fs::write(path.join("manifest.json"), manifest.to_string()).unwrap();
    std::fs::write(path.join("menu.html"), "<p>Menu</p>").unwrap();
    std::fs::write(
        path.join("content.js"),
        r#"addEventListener("focusin", (event) => {
            if (!event.composedPath()[0].matches("input")) return;
            const host = document.createElement("div");
            const frame = document.createElement("iframe");
            frame.src = chrome.runtime.getURL("menu.html");
            host.attachShadow({ mode: "closed" }).append(frame);
            document.documentElement.append(host);
        });"#,
    )
    .unwrap();
    path
}
struct Browser {
    _chrome: Process,
    port: u16,
}
impl Browser {
    async fn launch(t: &Test, name: &str) -> Self {
        let profile = t.dir.path().join(name);
        let extension = std::fs::canonicalize("extension/dist").expect("Run make extension first");
        let extensions = format!(
            "{},{}",
            extension.display(),
            neighbor(t.dir.path()).display()
        );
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
                "--password-store=basic",
                "--remote-debugging-port=0",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg(format!("--load-extension={extensions}"))
            .arg(format!("--disable-extensions-except={extensions}"))
            .arg("about:blank")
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
    async fn new_tab(&self, t: &Test, url: &str) {
        t.client
            .put(format!("http://127.0.0.1:{}/json/new?{url}", self.port))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        self.target(url).await;
    }
    async fn open(t: &Test, name: &str) -> Self {
        let b = Self::launch(t, name).await;
        let worker = b.target("/agent-worker.js").await;
        let url = worker["url"]
            .as_str()
            .unwrap()
            .replace("agent-worker.js", "popup.html");
        b.new_tab(t, &url).await;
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
    let app=axum::Router::new().fallback(||async{axum::response::Html(r#"<title>Fixture</title><main><h1>Invoices</h1><label>Name<input></label><button onclick="document.querySelector('p').textContent='Saved '+document.querySelector('input').value;console.error('saved')">Save</button><p></p><input type="file" aria-label="Report"><div><x-field></x-field></div><x-title>Totals</x-title><x-button><span>Add</span></x-button><iframe hidden srcdoc="" src="chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/decoy"></iframe></main><script>for(const [tag,html] of [['x-field','<input aria-label="Nickname">'],['x-title','<h2><slot></slot></h2>'],['x-button','<button><slot></slot></button>']])document.querySelector(tag).attachShadow({mode:'open'}).innerHTML=html</script>"#)});
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let b = Browser::launch(&t, "Work").await;
    let console = format!("{}/", t.base);
    // Create the dashboard only after the extension worker is running.
    b.new_tab(&t, &console).await;
    // The dashboard reveals the form after its initial session check.
    b.js(
        &console,
        r#"new Promise(resolve => {
        const timer = setInterval(() => {
            if (document.querySelector('#login:not([hidden])')) {
                clearInterval(timer);
                resolve(true);
            }
        }, 50);
    })"#,
    )
    .await;
    b.js(&console,&format!("document.querySelector('#key').value='{}';document.querySelector('#login').requestSubmit();true",t.admin)).await;
    b.wait_for_state(&console, "unpaired").await;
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
    // The browser says which commit its extension was built from.
    let manifest = std::fs::read_to_string("extension/dist/manifest.json").unwrap();
    let manifest: Value = serde_json::from_str(&manifest).unwrap();
    let build = manifest["version_name"].as_str().unwrap();
    assert!(!build.is_empty());
    assert!(t.tool("status", json!({})).await.contains(build));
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
        // A tab created outside the agent must survive even an explicit close step.
        assert_eq!(
            t.call("close", json!({"tab_id":info[1]})).await["isError"],
            true
        );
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
    let nickname = find("Nickname");
    // Text passed through a slot names its heading or button, once.
    assert!(
        read.contains("## Totals") && read.contains(r#"button "Add""#),
        "{read}"
    );
    assert!(!read.lines().any(|l| l == "Add" || l == "Totals"), "{read}");
    t.tool("logs", json!({"tab_id":id})).await;
    t.tool(
        "fill",
        json!({"tab_id":id,"fields":[{"ref":name,"value":"Ada"}]}),
    )
    .await;
    t.tool("key", json!({"tab_id":id,"key":"End"})).await;
    // Focusing a field makes the neighbor add its frame; the tab must stay controllable.
    let clicked = t.tool("click", json!({"tab_id":id,"ref":nickname})).await;
    assert!(!clicked.contains("covered_by"), "{clicked}");
    sleep(Duration::from_millis(500)).await;
    t.tool(
        "fill",
        json!({"tab_id":id,"fields":[{"ref":nickname,"value":"Countess"}]}),
    )
    .await;
    assert!(
        t.tool("read", json!({"tab_id":id}))
            .await
            .contains("Countess")
    );
    // A script cut off midway may have run, so it is reported, never run again.
    let other = t
        .tool("navigate", json!({"window_id":target,"url":base}))
        .await;
    let other = serde_json::from_str::<Value>(&other).unwrap()["opened"]["tab_id"].clone();
    // Nothing is blocked yet, so the page's own frames stay.
    let kept = t
        .tool(
            "eval",
            json!({"tab_id":other,"code":"return !!document.querySelector('iframe[src$=decoy]')"}),
        )
        .await;
    assert!(kept.contains("true"), "{kept}");
    let cut = t
        .call("eval", json!({"tab_id":other,"code":"document.body.dataset.runs = Number(document.body.dataset.runs || 0) + 1; document.querySelector('input').focus(); await new Promise(r => setTimeout(r, 1000))"}))
        .await;
    assert!(
        cut.to_string().contains("may already have happened"),
        "{cut}"
    );
    let state = t
        .tool(
            "eval",
            json!({"tab_id":other,"code":"return 'runs ' + document.body.dataset.runs"}),
        )
        .await;
    assert!(state.contains("runs 1"), "{state}");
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
    let report = t.dir.path().join("report.txt");
    std::fs::write(&report, "Hi").unwrap();
    assert!(
        t.tool(
            "upload",
            json!({"tab_id":id,"ref":file,"files":[{"path":report}]}),
        )
        .await
        .contains("report.txt")
    );
    assert!(
        t.tool("eval", json!({"tab_id":id,"code":"return document.title"}))
            .await
            .contains("Fixture")
    );
    let shot = t
        .call(
            "screenshot",
            json!({"tab_id":id,"quality":60,"max_edge":512}),
        )
        .await;
    assert_eq!(shot["content"][0]["type"], "image", "{shot}");
    let main = t
        .tool(
            "eval",
            json!({"tab_id":id,"world":"main","code":"return confirm('Sure?')"}),
        )
        .await;
    assert!(main.contains(r#""value":true"#), "{main}");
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
    // Stopping capture detaches the debugger. The next read must reattach.
    assert!(
        t.tool("read", json!({"tab_id":id,"query":"Invoices"}))
            .await
            .contains("# Invoices")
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

#[tokio::test]
#[ignore = "Requires unpacked extension and Chrome for Testing"]
async fn browser_stress() {
    timeout(Duration::from_secs(120), async {
        let t = Test::new().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/{id}",
            axum::routing::get(
                |axum::extract::Path(id): axum::extract::Path<u32>| async move {
                    axum::response::Html(format!("<title>Sample{id}</title><h1>Marker{id}</h1>"))
                },
            ),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let _browser = Browser::open(&t, "Stress").await;
        let mut tabs = Vec::new();
        for i in 0..4 {
            let opened = t
                .tool("navigate", json!({"url":format!("{base}/{i}")}))
                .await;
            tabs.push(
                serde_json::from_str::<Value>(&opened).unwrap()["opened"]["tab_id"]
                    .as_i64()
                    .unwrap(),
            );
        }
        let update = t.tool("eval", json!({
            "tab_id":tabs[0],
            "code":"document.body.insertAdjacentHTML('beforeend', '<p>Additional order details</p>'.repeat(250)); return true"
        })).await;
        assert!(serde_json::from_str::<Value>(&update).unwrap().get("changes").is_none());
        // Pages under the transport budget round-trip with or without a smaller window.
        let page = t.tool("read", json!({"tab_id":tabs[0],"max_chars":5000})).await;
        let first = page.strip_suffix("\nContinue with offset 5000.").unwrap();
        let rest = t.tool("read", json!({"tab_id":tabs[0],"offset":5000})).await;
        let full = t.tool("read", json!({"tab_id":tabs[0]})).await;
        assert!(full.len() > 5000 && !full.contains("Continue with offset"), "{full}");
        assert_eq!(format!("{first}{rest}"), full);
        t.tool("eval", json!({"tab_id":tabs[0],"code":"document.querySelectorAll('p').forEach(p => p.remove())"})).await;
        let tab = tabs[0];
        for (label, code) in [
            ("50k rows", "document.body.innerHTML='<ul>'+ '<li>Sample row</li>'.repeat(50000) +'</ul>'"),
            ("3M CJK", "document.body.textContent='界'.repeat(3000000)+'😀'"),
        ] {
            t.tool("execute", json!({"tab_id":tab,"steps":[{"action":"eval","code":code},{"action":"wait","selector":"body"}]})).await;
            let began = std::time::Instant::now();
            let whole = t.tool("read",json!({"tab_id":tab})).await;
            eprintln!("{label} read in {:?}, {} UTF-8 bytes", began.elapsed(), whole.len());
            if label == "50k rows" {
                assert_eq!(whole.matches("Sample row").count(), 50000);
            } else {
                assert_eq!(whole.matches('界').count(), 3000000);
                let offset = whole.split_once('😀').unwrap().0.encode_utf16().count();
                let last = t.tool("read",json!({"tab_id":tab,"offset":offset,"max_chars":1})).await;
                assert_eq!(last, "😀");
            }
        }
        t.tool("eval", json!({"tab_id":tab,"code":"document.body.innerHTML='<h1>Marker0</h1>'"})).await;
        let start = std::time::Instant::now();
        const COUNT: usize = 4096;
        let mut timings = futures_util::stream::iter(0..COUNT)
            .map(|n| {
                let i = n % tabs.len();
                let tab = tabs[i];
                let t = &t;
                async move {
                    let now = std::time::Instant::now();
                    if n / 4 % 3 == 0 {
                        let result = t.tool("tabs", json!({"query":format!("Sample{i}")})).await;
                        assert!(
                            result.contains(&format!("tab {tab}: Sample{i}")),
                            "{result}"
                        );
                    } else {
                        let result = t.tool("read", json!({"tab_id":tab})).await;
                        assert!(result.contains(&format!("Marker{i}")), "{result}");
                    }
                    now.elapsed()
                }
            })
            .buffer_unordered(16)
            .collect::<Vec<_>>()
            .await;
        timings.sort_unstable();
        eprintln!(
            "{COUNT} calls, concurrency 16, elapsed {:?}, p50 {:?}, p95 {:?}, max {:?}",
            start.elapsed(),
            timings[COUNT / 2 - 1],
            timings[COUNT * 95 / 100],
            timings[COUNT - 1]
        );
        // Each tab must serialize its own mutations while other tabs run in parallel.
        let mut counters = futures_util::stream::iter(tabs.iter().cycle().take(64).copied())
            .map(|tab| {
                let t = &t;
                async move {
                    let code = r#"
                        const el = document.body;
                        el.dataset.count = Number(el.dataset.count || 0) + 1;
                        return Number(el.dataset.count);
                    "#;
                    let args = json!({"tab_id":tab, "code":code, "wait_for":"Marker"});
                    let result = t.tool("eval", args).await;
                    let value = serde_json::from_str::<Value>(&result).unwrap();
                    assert!(value.get("changes").is_none());
                    (tab, value["value"].as_u64().unwrap())
                }
            })
            .buffer_unordered(16)
            .collect::<Vec<_>>()
            .await;
        counters.sort_unstable();
        for tab in &tabs {
            let values = counters.iter().filter(|(id, _)| id == tab).map(|(_, n)| *n);
            assert!(values.eq(1..=16), "{counters:?}");
        }
        futures_util::stream::iter(&tabs)
            .for_each_concurrent(4, |tab| {
                let t = &t;
                async move {
                    let args = json!({"tab_id":tab, "max_edge":512});
                    let shot = t.call("screenshot", args).await;
                    assert_eq!(shot["content"][0]["type"], "image", "{shot}");
                }
            })
            .await;
        for tab in tabs {
            t.tool("close", json!({"tab_id":tab})).await;
        }
    })
    .await
    .expect("Browser load test stalled");
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn receive(ws: &mut Socket) -> Value {
    let msg = ws.next().await.unwrap().unwrap();
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}

async fn connect_device(t: &Test, device: &Value) -> Socket {
    let ticket = t
        .client
        .post(format!("{}/api/ticket", t.base))
        .bearer_auth(device["credential"].as_str().unwrap())
        .json(&json!({"id":device["id"]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let (mut ws, _) = connect_async(format!("{}/ext", t.base.replace("http:", "ws:")))
        .await
        .unwrap();
    ws.send(Message::text(
        json!({"ticket":ticket["ticket"],"protocol":2}).to_string(),
    ))
    .await
    .unwrap();
    assert_eq!(receive(&mut ws).await["ready"], true);
    ws
}

#[tokio::test]
async fn overload_and_recovery() {
    timeout(Duration::from_secs(15), async {
        let t = std::sync::Arc::new(Test::new().await);
        let code = t.code().await;
        let device = t
            .api("pair", json!({"code":code.split_once('#').unwrap().1}))
            .await
            .json::<Value>()
            .await
            .unwrap();
        let mut ws = connect_device(&t, &device).await;
        let mut calls = tokio::task::JoinSet::new();
        let submit = |n| {
            let t = t.clone();
            async move { (n, t.call("read", json!({"tab_id":n})).await) }
        };
        // Hold all active slots before filling the waiting queue.
        for n in 1..=16 {
            calls.spawn(submit(n));
        }
        let mut active = Vec::new();
        for _ in 0..16 {
            active.push(receive(&mut ws).await);
        }
        for n in 17..=96 {
            calls.spawn(submit(n));
        }
        for _ in 0..64 {
            let (_, r) = calls.join_next().await.unwrap().unwrap();
            assert_eq!(r["isError"], true);
            assert!(
                r["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("queue full")
            );
        }
        sleep(Duration::from_millis(40)).await;
        let status = &t.devices().await[0];
        assert_eq!(status["pending"], 16);
        assert_eq!(status["queued"], 16);
        for batch in 0..2 {
            if batch == 1 {
                for _ in 0..16 {
                    let request = receive(&mut ws).await;
                    assert!(request["timeout_ms"].as_u64().unwrap() <= 89_960);
                    active.push(request);
                }
            }
            while let Some(req) = active.pop() {
                let reply =
                    json!({"id":req["id"],"result":{"text":req["params"]["tab_id"].to_string()}});
                ws.send(Message::text(reply.to_string())).await.unwrap();
            }
        }
        while let Some(call) = calls.join_next().await {
            let (n, r) = call.unwrap();
            assert_eq!(r["content"][0]["text"], n.to_string());
        }
        for n in 1..=16 {
            calls.spawn(submit(n));
        }
        for _ in 0..16 {
            receive(&mut ws).await;
        }
        drop(ws);
        while let Some(call) = calls.join_next().await {
            assert_eq!(call.unwrap().1["isError"], true);
        }
        let mut ws = connect_device(&t, &device).await;
        // A malformed reply must fail only its own call and leave this socket usable.
        calls.spawn(submit(1));
        let req = receive(&mut ws).await;
        assert!((1..=90_000).contains(&req["timeout_ms"].as_u64().unwrap()));
        let malformed = format!(r#"{{"id":{},"result":{{"text":"\ud800"}}}}"#, req["id"]);
        ws.send(Message::text(malformed)).await.unwrap();
        assert_eq!(calls.join_next().await.unwrap().unwrap().1["isError"], true);
        for result in [None, Some(json!({"text":"recovered"}))] {
            calls.spawn(submit(1));
            let req = receive(&mut ws).await;
            let mut reply = json!({"id":req["id"]});
            if let Some(value) = &result {
                reply["result"] = value.clone();
            }
            ws.send(Message::text(reply.to_string())).await.unwrap();
            let (_, r) = calls.join_next().await.unwrap().unwrap();
            if result.is_none() {
                assert_eq!(r["isError"], true, "{r}");
            } else {
                assert_eq!(r["content"][0]["text"], "recovered");
            }
        }
    })
    .await
    .expect("Bridge stalled");
}

#[tokio::test]
#[ignore = "Requires unpacked extension and Chrome for Testing"]
async fn batches() {
    timeout(Duration::from_secs(60), batch_scenario())
        .await
        .unwrap();
}
async fn batch_scenario() {
    let t = Test::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/orders", listener.local_addr().unwrap());
    let app = axum::Router::new()
        .route("/orders",axum::routing::get(||async {
            axum::response::Html(r#"<title>Orders</title><nav>Outside</nav><main><h1>Inside</h1>
            <label>Search<input></label><button onclick="document.querySelector('p').textContent=document.querySelector('input').value">Find</button>
            <p>Ready</p></main>"#)
        }))
        .route("/api",axum::routing::post(||async {axum::Json(json!({"order":42,"nested":{"access_token":"private-value"}}))}));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let browser = Browser::open(&t, "Batch").await;
    let batch = |steps: Value| t.call("execute", json!({"name":"orders","steps":steps}));
    let out = t
        .tool(
            "execute",
            json!({"name":"orders","steps":[
                {"action":"navigate","url":url},
                {"action":"wait","url_contains":"/orders"},
                {"action":"wait","selector":"main input"},
                {"action":"read"}
            ]}),
        )
        .await;
    assert!(out.contains("Inside") && !out.contains("Outside"), "{out}");
    let id = out
        .lines()
        .next()
        .unwrap()
        .strip_prefix("tab ")
        .unwrap()
        .parse::<i32>()
        .unwrap();
    let find = |role: &str| {
        out.lines()
            .find(|line| line.contains(role))
            .unwrap()
            .split(']')
            .next()
            .unwrap()
            .trim_start_matches('[')
    };
    let input = find("textbox");
    let button = find("button");
    let saved = batch(json!([
        {"action":"fill","fields":[{"ref":input,"value":"Matched"}]},
        {"action":"click","ref":button},
        {"action":"wait","text":"Matched"},
        {"action":"read","query":"Matched"}
    ]))
    .await;
    assert!(
        saved["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Matched"),
        "{saved}"
    );
    // Numeric IDs and names for the same tab share one queue for the whole batch.
    futures_util::stream::iter(0..8)
        .for_each_concurrent(8, |i| {
            let mut args = if i%2==0 { json!({"name":"orders"}) } else { json!({"tab_id":id}) };
            args["steps"]=json!([
                {"action":"eval","code":format!("document.body.dataset.batch = '{i}'"),"wait_for":"Inside"},
                {"action":"eval","code":"return document.body.dataset.batch","wait_for":"Inside"}
            ]);
            let client=&t;
            async move {
                let result=client.tool("execute",args).await;
                assert_eq!(serde_json::from_str::<Value>(&result).unwrap()["value"],i.to_string());
            }
        }).await;
    let outsider = t
        .rpc_as(
            "Other",
            "tools/call",
            json!({"name":"execute","arguments":{"tab_id":id,"steps":[{"action":"read"}]}}),
        )
        .await;
    assert_eq!(outsider["isError"], true, "{outsider}");
    let blocked =
        batch(json!([{"action":"wait","selector":"#missing","timeout_ms":100},{"action":"close"}]))
            .await;
    assert_eq!(blocked["isError"], true);
    assert!(
        blocked["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Step 1")
    );
    let rejected =
        batch(json!([{"action":"eval","code":"document.title='oops'"},{"action":"click","x":3}]))
            .await;
    assert_eq!(rejected["isError"], true);
    let all = t.tool("read", json!({"tab_id":id,"scope":"all"})).await;
    assert!(
        all.contains("Outside") && all.contains("Title: Orders"),
        "{all}"
    );
    let fetch = r#"
        const response = await fetch('/api?key=private-value', {
            method: 'POST',
            headers: {Authorization: 'Bearer private-value'},
            body: JSON.stringify({password: 'private-value'})
        });
        return await response.json();
    "#;
    let logs = t
        .tool(
            "execute",
            json!({"name":"orders","steps":[
                {"action":"logs","recording":"start"},
                {"action":"eval","code":fetch},
                {"action":"logs","kind":"network","query":"/api"}
            ]}),
        )
        .await;
    assert!(!logs.contains("private-value"));
    let req = serde_json::from_str::<Value>(&logs).unwrap()["entries"][0]["id"].clone();
    assert!(req.is_string(), "{logs}");
    let details = t.tool("logs", json!({"tab_id":id,"request_id":req})).await;
    assert!(
        details.contains("42")
            && details.contains("[redacted]")
            && !details.contains("private-value"),
        "{details}"
    );
    let stop =
        batch(json!([{"action":"logs","recording":"stop"},{"action":"read","query":"Inside"}]))
            .await;
    assert_ne!(stop["isError"], true, "{stop}");
    // The same text can identify a replacement within a document, never across navigation.
    let rerender = batch(json!([
        {"action":"eval","code":"const b=document.querySelector('button'); b.outerHTML='<button>Find</button>'"},
        {"action":"click","ref":button}
    ])).await;
    assert_ne!(rerender["isError"], true, "{rerender}");
    let stale = batch(json!([
        {"action":"navigate","url":"reload"},
        {"action":"wait","selector":"main button"},
        {"action":"click","ref":button}
    ]))
    .await;
    assert_eq!(stale["isError"], true, "{stale}");
    assert!(
        stale["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Step 3"),
        "{stale}"
    );

    // Stop must work during a wait and prevent subsequent page changes.
    let waiting = batch(json!([
        {"action":"wait","selector":"#not-here","timeout_ms":10000},
        {"action":"eval","code":"document.title='not stopped'"}
    ]));
    let press = async {
        let script = r#"(async () => {
          const tabId = TAB;
          for(let i=0;i<50;i++) {
            const [hit] = await chrome.scripting.executeScript({target:{tabId},func:()=>{
              const ui=globalThis.__browserAgentOverlay;
              if(!ui?.root.classList.contains('busy')) return;
              const rect=ui.button.getBoundingClientRect();
              return [rect.left+rect.width/2, rect.top+rect.height/2];
            }});
            if(hit.result) {
              const [x,y]=hit.result;
              for(const type of ['mousePressed','mouseReleased'])
                await chrome.debugger.sendCommand({tabId},'Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
              return true;
            }
            await new Promise(r=>setTimeout(r,100));
          }
          return false;
        })()"#.replace("TAB", &id.to_string());
        assert_eq!(browser.js("/agent-worker.js", &script).await, true);
    };
    let (stopped, ()) = tokio::join!(waiting, press);
    assert_eq!(stopped["isError"], true, "{stopped}");
    assert!(
        stopped["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Stop"),
        "{stopped}"
    );
    assert_eq!(batch(json!([{"action":"read"}])).await["isError"], true);
    let resume = format!(
        r#"chrome.scripting.executeScript({{target:{{tabId:{id}}},func:()=>{{
        const ui=globalThis.__browserAgentOverlay;
        const box=ui.button.getBoundingClientRect();
        return [box.left+box.width/2,box.top+box.height/2];
    }}}}).then(async ([hit])=>{{
        const [x,y]=hit.result;
        for(const type of ['mousePressed','mouseReleased']) await chrome.debugger.sendCommand({{tabId:{id}}},'Input.dispatchMouseEvent',{{type,x,y,button:'left',clickCount:1}});
    }})"#
    );
    browser.js("/agent-worker.js", &resume).await;
    sleep(Duration::from_millis(200)).await;
    assert!(
        t.tool("read", json!({"tab_id":id}))
            .await
            .contains("Title: Orders")
    );
    assert_ne!(batch(json!([{"action":"close"}])).await["isError"], true);
    assert_eq!(batch(json!([{"action":"read"}])).await["isError"], true);
}
