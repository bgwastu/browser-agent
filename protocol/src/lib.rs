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
macro_rules! tools {
    ($($name:ident $method:literal $description:literal { $($field:ident : $ty:ty),* })*) => {
        $(record!($name { device_id: Option<String>, $($field: $ty),* });)*
        #[cfg(not(target_arch = "wasm32"))]
        pub fn catalog() -> Vec<(&'static str, &'static str,Value)> {
            vec![$(($method,$description,json!(schemars::schema_for!($name)))),*]
        }
        pub fn validate(method:&str, params:&Value)->Result<(),String>{
            match method {
                $($method => {serde_json::from_value::<$name>(params.clone()).map_err(|e|e.to_string())?;})*
                _=>return Err("Unknown browser tool".into())
            }
            check(method,params)
        }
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
tools! {
    Tabs "tabs" "List windows and tabs. With multiple browsers pass device_id from the console. Remember existing IDs. Groups do not prove ownership." {window_id:Option<i32>,query:Option<String>,group:Option<String>}
    Navigate "navigate" "Open a background tab in an optional normal window and task group. With tab_id navigate that tab or use back, forward or reload. Track IDs for cleanup." {tab_id:Option<i32>,window_id:Option<i32>,url:String,group:Option<String>,wait_for:Option<String>}
    Read "read" "Prefer query for text or an eN ref. Use scope for main, dialog or a ref. Set interactive for controls and headings. Default 5000 chars. Continue with offset." {tab_id:i32,scope:Option<String>,query:Option<String>,interactive:Option<bool>,offset:Option<u32>,max_chars:Option<u32>,wait_for:Option<String>}
    Click "click" "Click a ref or x,y viewport point. Supports hover, drag, modifiers and double/triple click. Actions report changes and new tab IDs. wait_for waits for text." {tab_id:i32,r#ref:Option<String>,x:Option<i32>,y:Option<i32>,hover:Option<bool>,button:Option<Button>,count:Option<u8>,modifiers:Option<String>,drag_to:Option<Target>,wait_for:Option<String>}
    Fill "fill" "Fill controls in order by ref. Use a string for text or select, boolean for checkboxes. Does not submit." {tab_id:i32,fields:Vec<Field>,wait_for:Option<String>}
    Key "key" "Send a key or combination such as Enter or Control+A." {tab_id:i32,key:String,wait_for:Option<String>}
    Upload "upload" "Upload to a file input or drop target ref. Specify one source per file. Local paths and remote downloads need browser opt-in." {tab_id:i32,r#ref:String,files:Vec<File>,wait_for:Option<String>}
    Logs "logs" "Record console/network from first call. Poll with since equal to the previous cursor. Details require request_id. Use recording stop to release capture." {tab_id:i32,kind:Option<Kind>,limit:Option<u16>,query:Option<String>,clear:Option<bool>,request_id:Option<String>,since:Option<u64>,errors_only:Option<bool>,resource_type:Option<String>,recording:Option<Recording>}
    Eval "eval" "Run an async JS function body in an isolated world. Return only the JSON needed. Main world requires browser opt-in." {tab_id:i32,code:String,world:Option<World>,wait_for:Option<String>}
    Screenshot "screenshot" "Capture the viewport or crop to a ref. JPEG quality 1-100 and max_edge 128-4096 pixels." {tab_id:i32,r#ref:Option<String>,quality:Option<u8>,max_edge:Option<u16>}
    Close "close" "Close only a tab opened by this task. Preserve user tabs, other agents' tabs and unsaved work. Leave ambiguous tabs open." {tab_id:i32}
}
fn check(method: &str, p: &Value) -> Result<(), String> {
    let has = |k: &str| p.get(k).is_some();
    if p.as_object().is_none_or(|v| v.values().any(Value::is_null)) {
        return Err("Omit unused parameters".into());
    }
    let err = match method {
        "navigate" if has("tab_id") && has("window_id") => "window_id only targets new tabs",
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
        assert!(
            validate(
                "navigate",
                &json!({"url":"reload","window_id":3,"tab_id":1})
            )
            .is_err()
        );
        assert!(validate("click", &json!({"tab_id":1,"x":2})).is_err());
        assert!(validate("close", &json!({"tab_id":1,"other":true})).is_err());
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
