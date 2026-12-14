//! Shared tool contracts. The native server publishes JSON schemas and the
//! extension checks the same arguments again before touching a browser tab.
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};

macro_rules! record {
    ($name:ident { $($field:ident : $ty:ty),* }) => {
        #[derive(Deserialize, JsonSchema)]
        #[serde(deny_unknown_fields)]
        pub struct $name {$(pub $field: $ty),*}
    }
}
record!(Point { x: i32, y: i32 });
record!(File {path:Option<String>,url:Option<String>,data:Option<String>,name:Option<String>,mime_type:Option<String>});
record!(Field {
    r#ref: String,
    value: FieldValue
});
#[derive(Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum FieldValue {
    Text(String),
    Checked(bool),
}
#[derive(Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum Target {
    Ref(String),
    Point(Point),
}
macro_rules! choices {
    ($name:ident $($choice:ident)*)=>{
        #[derive(Deserialize,JsonSchema)]
        #[serde(rename_all="lowercase")]
        pub enum $name {$($choice),*}
    }
}
choices!(Button Left Right Middle);
choices!(Kind Console Network);
choices!(World Isolated Main);
choices!(Recording Start Stop);
record!(Tabs {device_id:Option<String>,window_id:Option<i32>,query:Option<String>,group:Option<String>});
record!(Execute {device_id:Option<String>,tab_id:Option<i32>,name:Option<String>,steps:Vec<Step>});

#[derive(Deserialize, JsonSchema)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Step {
    Navigate {
        window_id: Option<i32>,
        url: String,
        group: Option<String>,
        wait_for: Option<String>,
    },
    Read {
        scope: Option<String>,
        query: Option<String>,
        interactive: Option<bool>,
        offset: Option<u32>,
        max_chars: Option<u32>,
        wait_for: Option<String>,
    },
    Click {
        r#ref: Option<String>,
        x: Option<i32>,
        y: Option<i32>,
        hover: Option<bool>,
        button: Option<Button>,
        count: Option<u8>,
        modifiers: Option<String>,
        drag_to: Option<Target>,
        wait_for: Option<String>,
    },
    Fill {
        fields: Vec<Field>,
        wait_for: Option<String>,
    },
    Key {
        key: String,
        wait_for: Option<String>,
    },
    Upload {
        r#ref: String,
        files: Vec<File>,
        wait_for: Option<String>,
    },
    Logs {
        kind: Option<Kind>,
        limit: Option<u16>,
        query: Option<String>,
        clear: Option<bool>,
        request_id: Option<String>,
        since: Option<u64>,
        errors_only: Option<bool>,
        resource_type: Option<String>,
        recording: Option<Recording>,
    },
    Eval {
        code: String,
        world: Option<World>,
        wait_for: Option<String>,
    },
    Screenshot {
        r#ref: Option<String>,
        quality: Option<u8>,
        max_edge: Option<u16>,
    },
    Close {},
    Wait {
        text: Option<String>,
        selector: Option<String>,
        url_contains: Option<String>,
        timeout_ms: Option<u32>,
    },
}

#[cfg(not(target_arch = "wasm32"))]
pub fn catalog() -> Vec<(&'static str, &'static str, Value)> {
    let mut execute = json!(schemars::schema_for!(Execute));
    // Publish common fields once. The tagged enum still validates each action strictly.
    let variants = execute["$defs"]["Step"]["oneOf"].take();
    let mut fields = serde_json::Map::new();
    let mut actions = Vec::new();
    for variant in variants.as_array().expect("tagged step schema") {
        let props = variant["properties"].as_object().unwrap();
        actions.push(props["action"]["const"].clone());
        for (key, field) in props {
            fields.insert(key.clone(), field.clone());
        }
    }
    fields.insert("action".into(), json!({"type":"string","enum":actions}));
    execute["$defs"]["Step"] = json!({"type":"object","required":["action"],"additionalProperties":false,"properties":fields});
    execute["properties"]["steps"]["minItems"] = json!(1);
    execute["properties"]["steps"]["maxItems"] = json!(12);
    vec![
        (
            "status",
            "List paired device IDs, connection state and workload.",
            json!({"type":"object","properties":{},"additionalProperties":false}),
        ),
        (
            "tabs",
            "List available tabs and names. Use device_id when multiple browsers are paired. Preserve user tabs.",
            json!(schemars::schema_for!(Tabs)),
        ),
        (
            "execute",
            r#"Run 1-12 ordered steps on one tab. Returns the last result. Stops on failure without undoing earlier steps. Start with {"action":"navigate","url":"https://example.org"} to open a tab. Reuse its tab_id or choose a name. Read with query for text or eN refs, scope all for the full page, offset for more. Click by ref or x,y. Fill fields [{ref,value}], key sends key. Wait for text, CSS selector or url_contains. Eval code is an async JS body in the page. Logs: recording start/stop, kind console/network. Screenshot and close must be last. Close only your own tabs."#,
            execute,
        ),
    ]
}

pub fn validate(method: &str, p: &Value) -> Result<(), String> {
    if p.as_object().is_none_or(|v| v.values().any(Value::is_null)) {
        return Err("Omit unused parameters".into());
    }
    match method {
        "status" if p == &json!({}) => return Ok(()),
        "tabs" => {
            return Tabs::deserialize(p).map(|_| ()).map_err(|e| e.to_string());
        }
        "execute" => {}
        _ => return Err("Use browser_status, browser_tabs or browser_execute".into()),
    }
    let steps = p["steps"]
        .as_array()
        .filter(|s| (1..=12).contains(&s.len()))
        .ok_or("Provide 1-12 steps")?;
    Execute::deserialize(p).map_err(|e| {
        // Identify a malformed step before any work is dispatched.
        steps
            .iter()
            .enumerate()
            .find_map(|(i, step)| {
                Step::deserialize(step)
                    .err()
                    .map(|error| format!("Step {}: {error}", i + 1))
            })
            .unwrap_or_else(|| e.to_string())
    })?;
    if p["name"].is_string()
        && (!p["tab_id"].is_null()
            || p["name"]
                .as_str()
                .is_some_and(|s| s.trim().is_empty() || s.len() > 64))
    {
        return Err("Use either tab_id or a nonempty name up to 64 bytes".into());
    }
    if p["tab_id"].is_null() && p["name"].is_null() && steps[0]["action"] != "navigate" {
        return Err("Specify tab_id or name, or start with navigate".into());
    }
    for (i, step) in steps.iter().enumerate() {
        let method = step["action"].as_str().unwrap_or("");
        let result = if matches!(method, "close" | "screenshot") && i + 1 != steps.len() {
            Err("Must be the last step".into())
        } else if step.get("window_id").is_some() && (i != 0 || p.get("tab_id").is_some()) {
            Err("window_id only targets new tabs".into())
        } else {
            check(method, step)
        };
        result.map_err(|e| format!("Step {}: {e}", i + 1))?;
    }
    Ok(())
}
fn check(method: &str, p: &Value) -> Result<(), String> {
    let has = |k: &str| p.get(k).is_some();
    if p.as_object().is_none_or(|v| v.values().any(Value::is_null)) {
        return Err("Omit unused parameters".into());
    }
    if p.as_object()
        .unwrap()
        .values()
        .any(|v| v.as_str().is_some_and(|s| s.trim().is_empty()))
    {
        return Err("Empty step argument".into());
    }
    let err = match method {
        "read"
            if p["scope"].as_str().is_some_and(|s| {
                !matches!(s, "all" | "main" | "dialog")
                    && !s
                        .strip_prefix('e')
                        .is_some_and(|n| n.parse::<u32>().is_ok())
            }) =>
        {
            "Use scope main, dialog, all or eN"
        }
        "read" if !(1000..=60000).contains(&p["max_chars"].as_u64().unwrap_or(5000)) => {
            "max_chars must be 1000-60000"
        }
        "wait"
            if ["text", "selector", "url_contains"]
                .iter()
                .filter(|k| has(k))
                .count()
                != 1
                || !(1..=20000).contains(&p["timeout_ms"].as_u64().unwrap_or(10000)) =>
        {
            "Use one wait condition and timeout_ms 1-20000"
        }
        "navigate"
            if !matches!(p["url"].as_str(), Some("back" | "forward" | "reload"))
                && !p["url"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("http://") || s.starts_with("https://")) =>
        {
            "Use HTTP(S), back, forward or reload"
        }
        "click" if has("x") != has("y") || has("x") == has("ref") => "Specify ref or both x and y",
        "click" if !(1..=3).contains(&p["count"].as_u64().unwrap_or(1)) => "Invalid click count",
        "fill" if p["fields"].as_array().unwrap().is_empty() => "No fields",
        "upload"
            if p["files"].as_array().unwrap().is_empty()
                || p["files"].as_array().unwrap().iter().any(|f| {
                    ["path", "url", "data"]
                        .iter()
                        .filter(|k| f[**k].is_string())
                        .count()
                        != 1
                }) =>
        {
            "Each file requires exactly one source"
        }
        "screenshot"
            if !(1..=100).contains(&p["quality"].as_u64().unwrap_or(80))
                || !(128..=4096).contains(&p["max_edge"].as_u64().unwrap_or(1568)) =>
        {
            "Invalid image size or quality"
        }
        _ => return Ok(()),
    };
    Err(err.into())
}

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn check_request(method: &str, params: &str) -> Result<(), String> {
    validate(
        method,
        &serde_json::from_str(params).map_err(|e| e.to_string())?,
    )
}

// Treat lines as a multiset so reordering and duplicate names remain stable.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn diff(before: Option<Vec<String>>, after: Vec<String>, navigated: bool) -> String {
    use std::collections::HashMap;
    let outline = || {
        let text = after.join("\n");
        json!({"added":[],"removed":[],"outline":text.chars().take(4000).collect::<String>(),"truncated":text.chars().count()>4000}).to_string()
    };
    let Some(before) = before else {
        return outline();
    };
    let mut counts = HashMap::new();
    for s in &before {
        *counts.entry(s).or_insert(0usize) += 1
    }
    let mut added = vec![];
    for s in &after {
        match counts.get_mut(s) {
            Some(n) if *n > 0 => *n -= 1,
            _ => added.push(s),
        }
    }
    let mut removed = vec![];
    for s in &before {
        let n = counts.get_mut(s).unwrap();
        if *n > 0 {
            removed.push(s);
            *n -= 1
        }
    }
    if !added.is_empty()
        && (navigated || (added.len() + removed.len() > 40 && added.len() * 2 > after.len()))
    {
        return outline();
    }
    let truncated = added.len() > 40 || removed.len() > 40;
    added.truncate(40);
    removed.truncate(40);
    json!({"added":added,"removed":removed,"truncated":truncated}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_targets() {
        for step in [
            json!({"action":"navigate","url":"reload","window_id":3}),
            json!({"action":"click","x":2}),
            json!({"action":"close","other":true}),
            json!({"action":"close","tab_id":3}),
            json!({"action":"execute","steps":[]}),
            json!({"action":"wait","text":"a","selector":"p"}),
            json!({"action":"wait","selector":"p","timeout_ms":20001}),
            json!({"action":"screenshot","quality":0}),
            json!({"action":"upload","files":[]}),
        ] {
            assert!(
                validate("execute", &json!({"tab_id":1,"steps":[step]})).is_err(),
                "{step}"
            );
        }
        let many = vec![json!({"action":"read"}); 13];
        assert!(validate("execute", &json!({"tab_id":1,"steps":many})).is_err());
        assert!(
            validate(
                "execute",
                &json!({"name":"test","steps":[{"action":"close"},{"action":"read"}]})
            )
            .is_err()
        );
    }
    #[test]
    fn duplicate_lines() {
        let d: Value = serde_json::from_str(&diff(
            Some(vec!["x".into(), "x".into()]),
            vec!["x".into()],
            false,
        ))
        .unwrap();
        assert_eq!(d["removed"], json!(["x"]));
    }
}
