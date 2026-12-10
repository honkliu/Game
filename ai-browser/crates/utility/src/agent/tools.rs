//! The agent's tool registry: what the model may call, how risky each tool is, and the
//! tools the utility runs itself (web, skills, stored results).

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{package, tool_config, web, Env};
use crate::control::lock;

/// Results longer than this are stored; the model gets a preview and drills in.
const STASH_OVER: usize = 12_000;
const PREVIEW: usize = 3_000;
const READ_CAP: usize = 64 * 1024;
const GREP_LINES: usize = 50;
const MAX_STASHED: usize = 40;
const FETCH_TEXT: usize = 200_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    /// Executed over the running shell's fixed MCP connection.
    Browser,
    /// Executed here.
    Local,
    /// Executed by an MCP server.
    Mcp { server: String, tool: String },
    Http(tool_config::HttpTool),
}

#[derive(Debug, Clone)]
pub struct ToolDef {
    pub id: String,
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub kind: Kind,
    /// Changes something (a page, a remote system): asks the user unless trusted.
    pub write: bool,
    pub trusted: bool,
}

impl ToolDef {
    pub fn schema(&self) -> Value {
        json!({ "type": "function", "function": {
            "name": self.name, "description": self.description, "parameters": self.parameters } })
    }

    pub fn server(&self) -> Value {
        match &self.kind {
            Kind::Mcp { server, .. } => json!(server),
            _ => Value::Null,
        }
    }
}

pub(super) fn def(name: &str, description: &str, properties: Value, required: &[&str], kind: Kind, write: bool) -> ToolDef {
    ToolDef {
        id: name.into(),
        name: name.into(),
        description: description.into(),
        parameters: json!({ "type": "object", "properties": properties, "required": required }),
        kind,
        write,
        trusted: false,
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Stash {
    items: Vec<(String, StoredResult)>,
    counter: u32,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredResult {
    raw: String,
    text: String,
}

impl Stash {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    fn put(&mut self, raw: String, text: String) -> String {
        self.counter += 1;
        let id = format!("r{}", self.counter);
        self.items.push((id.clone(), StoredResult { raw, text }));
        if self.items.len() > MAX_STASHED {
            self.items.remove(0);
        }
        id
    }

    fn get(&self, id: &str) -> Option<&StoredResult> {
        self.items.iter().find(|(i, _)| i == id).map(|(_, result)| result)
    }
}

/// Turns a tool's value into the text the model sees, stashing it when it is large.
pub fn envelope(stash: &Mutex<Stash>, value: Value, stash_large: bool) -> String {
    let text = match &value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    if !stash_large || text.len() <= STASH_OVER {
        return text;
    }
    let readable = value.as_str().or_else(|| value.get("text").and_then(Value::as_str))
        .map(str::to_string).unwrap_or_else(|| serde_json::to_string_pretty(&value).unwrap_or_else(|_| text.clone()));
    let total = readable.chars().count();
    let preview: String = text.chars().take(PREVIEW).collect();
    let id = lock(stash).put(text, readable);
    json!({
        "stashed": true, "result_id": id, "total_chars": total, "preview": preview,
        "hint": "The full result is stored. read_result pages through readable text using Unicode character offsets; grep_result searches that text. Use read_result with format: json for the original structured result."
    })
    .to_string()
}

pub fn builtins() -> Vec<ToolDef> {
    let l = Kind::Local;
    let mut tools: Vec<ToolDef> = ai_platform_contract::browser::definitions().into_iter()
        .map(|api| ToolDef {
            id: api.name.clone(), name: api.name, description: api.description,
            parameters: api.parameters, kind: Kind::Browser, write: !api.read_only, trusted: false,
        }).collect();
    tools.push(def(
        "fetch_url",
        "Download a public web page or text/JSON file and return readable text. Cannot run scripts or log in.",
        json!({"url":{"type":"string"}}), &["url"], l.clone(), false,
    ));
    tools.push(def(
        "fetch_skill", "Load full skill instructions by id from the system prompt catalog.",
        json!({"skill_id":{"type":"string"}}), &["skill_id"], l.clone(), false,
    ));
    tools.push(def(
        "skill_resource", "List or read files inside a skill package, including references, scripts and assets. Paths are relative to the skill directory. Text reads use Unicode character offsets; binary assets return a path for existing file tools. Never executes scripts.",
        json!({"skill_id":{"type":"string"},"operation":{"type":"string","enum":["list","read"]},"path":{"type":"string"},"offset":{"type":"integer","minimum":0},"length":{"type":"integer","minimum":1,"maximum":65536}}),
        &["skill_id"], l.clone(), false,
    ));
    tools.push(def(
        "read_result", "Read part of a stored result's text (not JSON-escaped), using Unicode character offsets. format: json returns the original structured result instead.",
        json!({"result_id":{"type":"string"},"offset":{"type":"integer","minimum":0},"length":{"type":"integer","minimum":1,"maximum":65536},"format":{"type":"string","enum":["text","json"]}}),
        &["result_id"], l.clone(), false,
    ));
    tools.push(def(
        "grep_result", "Search stored readable text (case-insensitive; | separates alternatives). Returns up to 50 matching line excerpts with Unicode character offsets usable by read_result.",
        json!({"result_id":{"type":"string"},"pattern":{"type":"string"}}),
        &["result_id","pattern"], l, false,
    ));
    tools.extend(super::memory::definitions());
    tools
}

pub fn registry(env: &Env, _stash: &Mutex<Stash>) -> Vec<ToolDef> {
    let Ok(config) = tool_config::load(env.store, env.mcp) else { return Vec::new() };
    if !config.enabled { return Vec::new(); }
    tool_config::definitions(&config, env.mcp)
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| format!("`{key}` is required"))
}

pub(super) fn read_result(stash: &Mutex<Stash>, args: &Value) -> Result<Value, String> {
    let id = str_arg(args, "result_id")?;
    let stash = lock(stash);
    let result = stash.get(id).ok_or("no such result_id")?;
    let text = match args["format"].as_str().unwrap_or("text") {
        "text" => &result.text,
        "json" => &result.raw,
        _ => return Err("format must be text or json".into()),
    };
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let length = (args.get("length").and_then(Value::as_u64).unwrap_or(16_000) as usize).clamp(1, READ_CAP);
    let slice: String = text.chars().skip(offset).take(length).collect();
    let total = text.chars().count();
    let returned = slice.chars().count();
    let next = offset.saturating_add(returned);
    Ok(json!({ "offset": offset, "returned": returned, "total_chars": total, "next_offset": (next < total).then_some(next), "text": slice }))
}

fn grep_result(stash: &Mutex<Stash>, args: &Value) -> Result<Value, String> {
    let id = str_arg(args, "result_id")?;
    let pattern = str_arg(args, "pattern")?.to_lowercase();
    let alternatives: Vec<&str> = pattern.split('|').map(str::trim).filter(|p| !p.is_empty()).collect();
    let stash = lock(stash);
    let text = &stash.get(id).ok_or("no such result_id")?.text;
    let mut offset = 0;
    let lines: Vec<String> = text.split_inclusive('\n').enumerate().filter_map(|(index, raw)| {
        let line_offset = offset;
        offset += raw.chars().count();
        let line = raw.trim_end_matches(['\r', '\n']);
        let folded = line.to_lowercase();
        let matched = alternatives.iter().filter_map(|term| folded.find(term)).min()?;
        let mut folded_end = 0;
        let position = line.chars().position(|character| {
            folded_end += character.to_lowercase().map(char::len_utf8).sum::<usize>();
            folded_end > matched
        })?;
        let start = position.saturating_sub(100);
        let excerpt: String = line.chars().skip(start).take(400).collect();
        let trailing = start + excerpt.chars().count() < line.chars().count();
        Some(format!("{} (offset {}): {}{}{}", index + 1, line_offset + position,
            if start > 0 { "..." } else { "" }, excerpt, if trailing { "..." } else { "" }))
    }).take(GREP_LINES).collect();
    Ok(Value::String(if lines.is_empty() { "No matches.".into() } else { lines.join("\n") }))
}

pub fn run_local(env: &Env, name: &str, args: &Value, stash: &Mutex<Stash>, loaded: &Mutex<Vec<String>>) -> Result<Value, String> {
    match name {
        "fetch_url" => {
            let url = str_arg(args, "url")?;
            let page = web::fetch(url)?;
            let text = if page.content_type.contains("html") {
                let (title, text) = web::html_to_text(&page.body);
                format!("Title: {title}\nURL: {}\n\n{text}", page.final_url)
            } else {
                format!("URL: {}\nContent-Type: {}\n\n{}", page.final_url, page.content_type, page.body)
            };
            Ok(Value::String(text.chars().take(FETCH_TEXT).collect()))
        }
        "fetch_skill" => {
            let wanted = str_arg(args, "skill_id")?;
            let skill = env.store.skill(wanted).filter(|s| s.mode != "off").ok_or_else(|| {
                let ids: Vec<String> = env.store.skills().into_iter().filter(|s| s.mode != "off").map(|s| s.id).collect();
                format!("No skill `{wanted}`. Available: {}", ids.join(", "))
            })?;
            let mut loaded = lock(loaded);
            loaded.retain(|i| *i != skill.id);
            loaded.push(skill.id.clone());
            Ok(Value::String(format!("# Skill: {}\n{}", skill.name, skill.prompt())))
        }
        "skill_resource" => package::resource(env.store, args),
        "read_result" => read_result(stash, args),
        "grep_result" => grep_result(stash, args),
        "memory_put" | "memory_get" | "memory_search" | "memory_read" | "memory_history" | "memory_delete" | "memory_info" => env.store.memory_tool(name, args),
        other => Err(format!("no local tool `{other}`")),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn large_results_are_stashed_with_a_preview() {
        let stash = Mutex::new(Stash::default());
        let small = envelope(&stash, json!("hello"), true);
        assert_eq!(small, "hello");
        let big = envelope(&stash, Value::String("x".repeat(20_000)), true);
        let v: Value = serde_json::from_str(&big).unwrap();
        assert_eq!(v["stashed"], true);
        assert_eq!(v["total_chars"], 20_000);
        assert!(lock(&stash).get("r1").is_some());
    }

    #[test]
    fn structured_text_is_searchable_by_line_and_pages_without_escaping() {
        let stash = Mutex::new(Stash::default());
        let text = format!("{}\n松弛变量 ξᵢ ≥ 0\n最后一行😀", "开头\n".repeat(2_000));
        let value = json!({"kind":"text","text":text,"next_offset":null});
        envelope(&stash, value.clone(), true);
        let found = grep_result(&stash, &json!({"result_id":"r1","pattern":"松弛变量"})).unwrap();
        assert_eq!(found, "2002 (offset 6001): 松弛变量 ξᵢ ≥ 0");
        let tail = read_result(&stash, &json!({"result_id":"r1","offset":text.chars().count()-6,"length":6})).unwrap();
        assert_eq!(tail["text"], "\n最后一行😀");
        assert_eq!(tail["next_offset"], Value::Null);
        let raw = read_result(&stash, &json!({"result_id":"r1","format":"json","length":65536})).unwrap();
        assert_eq!(serde_json::from_str::<Value>(raw["text"].as_str().unwrap()).unwrap(), value);
    }

    #[test]
    fn large_result_pages_are_not_stashed_again() {
        let stash = Mutex::new(Stash::default());
        envelope(&stash, json!({"text":"内容".repeat(10_000)}), true);
        let page = read_result(&stash, &json!({"result_id":"r1","length":7_000})).unwrap();
        let output: Value = serde_json::from_str(&envelope(&stash, page, false)).unwrap();
        assert_eq!(output["returned"], 7_000);
        assert_eq!(output["next_offset"], 7_000);
        assert_eq!(output["text"].as_str().unwrap().chars().count(), 7_000);
        assert_eq!(lock(&stash).items.len(), 1);
    }

    #[test]
    fn search_excerpts_include_late_matches_and_exact_unicode_offsets() {
        let stash = Mutex::new(Stash::default());
        let text = format!("{}\r\nİ{}TARGET{}", "前".repeat(5_000), "x".repeat(500), "z".repeat(500));
        envelope(&stash, json!({"text":text}), true);
        let found = grep_result(&stash, &json!({"result_id":"r1","pattern":"target"})).unwrap();
        let found = found.as_str().unwrap();
        assert!(found.starts_with("2 (offset 5503): ..."));
        assert!(found.contains("TARGET"));
        assert!(found.ends_with("..."));
        let page = read_result(&stash, &json!({"result_id":"r1","offset":5503,"length":6})).unwrap();
        assert_eq!(page["text"], "TARGET");
    }
}
