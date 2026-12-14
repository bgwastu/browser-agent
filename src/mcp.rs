use crate::*;
use rmcp::{
    ServerHandler,
    model::*,
    service::{RequestContext, RoleServer},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
#[derive(Clone)]
struct Browser(Arc<App>);
pub fn service(app: Arc<App>) -> Router {
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .disable_allowed_hosts()
        .enforce_origin_validation()
        .with_max_request_body_bytes(8 * 1024 * 1024);
    let server = StreamableHttpService::new(
        move || Ok(Browser(app.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    Router::new().route_service("/mcp", server)
}
impl ServerHandler for Browser {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        let tools = protocol::catalog()
            .into_iter()
            .map(|(method, desc, schema)| {
                let Value::Object(mut input) = schema else {
                    unreachable!()
                };
                input.remove("title");
                Tool::new(format!("browser_{method}"), desc, input)
            })
            .collect();
        Ok(ListToolsResult::with_all_items(tools))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        let method = request.name.strip_prefix("browser_").unwrap_or("");
        let mut params = Value::Object(request.arguments.unwrap_or_default());
        // Apply the same read budget to browsers running older extensions.
        if method == "read" && params["max_chars"].is_null() {
            params["max_chars"] = json!(5000);
        }
        let agent = ctx
            .extensions
            .get::<axum::http::request::Parts>()
            .and_then(|p| p.headers.get("x-agent-id"))
            .and_then(|v| v.to_str().ok())
            .unwrap_or("Agent")
            .chars()
            .take(40)
            .collect();
        let result = match protocol::validate(method, &params) {
            Ok(()) => self.0.run(method.to_owned(), params, agent).await,
            Err(e) => Err(e),
        };
        let reply = match result {
            Err(e) => CallToolResult::error(vec![ContentBlock::text(e)]),
            Ok(v) if method == "screenshot" => CallToolResult::success(vec![ContentBlock::image(
                v["data"].as_str().unwrap_or_default().to_string(),
                "image/jpeg",
            )]),
            Ok(v) => CallToolResult::success(vec![ContentBlock::text(format_result(method, v))]),
        };
        Ok(reply.into())
    }
}
fn format_result(method: &str, mut v: Value) -> String {
    if method == "read" {
        let mut out = v["text"].as_str().unwrap_or_default().to_owned();
        if v["wait_for"]["found"] == false {
            out.insert_str(0, "Wait timed out.\n")
        }
        if let Some(n) = v["nextOffset"].as_u64() {
            out.push_str(&format!("\nContinue with offset {n}."))
        }
        if v["truncated"] == true {
            out.push_str("\nTraversal limit reached. Narrow scope.")
        }
        return out;
    }
    if method == "tabs" {
        let mut out = String::new();
        let mut last = None;
        for tab in v["tabs"].as_array().into_iter().flatten() {
            let window = tab["window_id"].as_i64();
            if last != window {
                out.push_str(&format!(
                    "Window {} {}{}\n",
                    tab["window_id"],
                    tab["type"].as_str().unwrap_or("normal"),
                    if tab["focused"] == true {
                        " focused"
                    } else {
                        ""
                    }
                ));
                last = window;
            }
            out.push_str(&format!(
                "tab {}: {} — {}",
                tab["tab_id"],
                tab["title"].as_str().unwrap_or_default(),
                tab["url"].as_str().unwrap_or_default()
            ));
            if let Some(group) = tab["group"].as_str() {
                out.push_str(&format!(" [group: {group}]"))
            }
            for k in ["active", "discarded", "frozen"] {
                if tab[k] == true {
                    out.push_str(&format!(" ({k})"))
                }
            }
            out.push('\n');
        }
        return if out.is_empty() {
            "No matching tabs".into()
        } else {
            out
        };
    }
    // Keep page identity and action results, but skip empty diff bookkeeping.
    if let Some(changes) = v.get_mut("changes").and_then(Value::as_object_mut) {
        changes.retain(|key, value| match key.as_str() {
            "added" | "removed" => !value.as_array().is_some_and(Vec::is_empty),
            "truncated" => value != false,
            _ => true,
        });
        if changes.is_empty() {
            v.as_object_mut().unwrap().remove("changes");
        }
    }
    v.to_string()
}
