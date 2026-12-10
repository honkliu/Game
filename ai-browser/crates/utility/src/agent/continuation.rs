//! Durable working context, separate from the conversation's display transcript.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use ai_platform_contract::failure::Failure;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{store::Store, tools::Stash};
use crate::control::{lock, now_ms};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
static IO_LOCK: Mutex<()> = Mutex::new(());
static NEXT_LEASE: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Deserialize)]
pub(super) struct Session {
    version: u32,
    lease: String,
    history: Vec<Value>,
    pub messages: Vec<Value>,
    pub stash: Stash,
    pub loaded_skills: Vec<String>,
    #[serde(skip)]
    id: Option<String>,
    #[serde(skip)]
    pub resumed: bool,
}

fn failure(code: &str, detail: impl ToString) -> Failure {
    Failure::unavailable(code).with_detail(detail.to_string())
}

fn read(store: &Store, id: &str) -> Result<Option<Session>, String> {
    let path = store.agent_session_path(id)?;
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("saved agent context exceeds 64 MiB".into());
    }
    let session: Session = serde_json::from_slice(&bytes)
        .map_err(|e| format!("could not read saved agent context: {e}"))?;
    if session.version != 1 {
        return Err("unsupported saved agent context version".into());
    }
    Ok(Some(session))
}

fn write(store: &Store, session: &Session) -> Result<(), String> {
    let Some(id) = &session.id else { return Ok(()) };
    let path = store.agent_session_path(id)?;
    let bytes = serde_json::to_vec(session).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("agent context exceeds the 64 MiB save limit".into());
    }
    let parent = path.parent().ok_or("agent context directory is missing")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = parent.join(format!("{id}-{}.tmp", session.lease));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&temp, &path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn incoming(params: &Value) -> Vec<Value> {
    params["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let role = m["role"].as_str()?;
            let content = m["content"].as_str().filter(|s| !s.is_empty())?;
            matches!(role, "user" | "assistant")
                .then(|| json!({ "role": role, "content": content }))
        })
        .collect()
}

fn additional<'a>(previous: &[Value], incoming: &'a [Value]) -> Option<&'a [Value]> {
    if previous.is_empty() {
        return Some(incoming);
    }
    if incoming.starts_with(previous) {
        return Some(&incoming[previous.len()..]);
    }
    // The host and pane keep bounded display histories. Match the retained suffix
    // without requiring old display turns to survive a reload.
    (1..=previous.len().min(incoming.len()))
        .rev()
        .find(|&n| previous[previous.len() - n..] == incoming[..n])
        .map(|n| &incoming[n..])
}

fn repair_interrupted(messages: &mut Vec<Value>) {
    let mut repaired = Vec::new();
    let mut pending: Vec<String> = Vec::new();
    let flush = |pending: &mut Vec<String>, repaired: &mut Vec<Value>| {
        for id in pending.drain(..) {
            repaired.push(json!({ "role": "tool", "tool_call_id": id,
                "content": "Interrupted before River recorded this tool's result. The action may or may not have completed. Do not replay it automatically; inspect current state before deciding what to do." }));
        }
    };
    for message in messages.drain(..) {
        if message["role"] == "tool" {
            if let Some(index) = pending
                .iter()
                .position(|id| Some(id.as_str()) == message["tool_call_id"].as_str())
            {
                pending.remove(index);
                repaired.push(message);
            }
            continue;
        }
        flush(&mut pending, &mut repaired);
        if let Some(calls) = message["tool_calls"].as_array() {
            pending.extend(
                calls
                    .iter()
                    .filter_map(|c| c["id"].as_str().map(str::to_string)),
            );
        }
        repaired.push(message);
    }
    flush(&mut pending, &mut repaired);
    *messages = repaired;
}

impl Session {
    pub fn begin(store: &Store, params: &Value) -> Result<Self, Failure> {
        let id = match params.get("conversation_id").filter(|v| !v.is_null()) {
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|s| super::store::valid_id(s))
                    .ok_or_else(|| failure("agent.session_id", "invalid conversation_id"))?
                    .to_string(),
            ),
            None => None,
        };
        let history = incoming(params);
        if history.is_empty() {
            return Err(failure(
                "agent.empty_conversation",
                "no conversation messages",
            ));
        }
        let _guard = lock(&IO_LOCK);
        let saved = id
            .as_ref()
            .map(|id| read(store, id))
            .transpose()
            .map_err(|e| failure("agent.session_load", e))?
            .flatten();
        let mut session = Self {
            version: 1,
            lease: format!(
                "{}-{}-{}",
                std::process::id(),
                now_ms(),
                NEXT_LEASE.fetch_add(1, Ordering::Relaxed)
            ),
            history: history.clone(),
            messages: history.clone(),
            stash: Stash::default(),
            loaded_skills: Vec::new(),
            id,
            resumed: false,
        };
        if let Some(saved) = saved {
            if let Some(extra) = additional(&saved.history, &history) {
                session.resumed = true;
                session.messages = saved.messages;
                session.stash = saved.stash;
                session.loaded_skills = saved.loaded_skills;
                repair_interrupted(&mut session.messages);
                let extra = if extra
                    .first()
                    .is_some_and(|m| m["role"] == "assistant" && session.messages.last() == Some(m))
                {
                    &extra[1..]
                } else {
                    extra
                };
                session.messages.extend_from_slice(extra);
            }
        }
        for id in params["loaded_skills"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !session.loaded_skills.iter().any(|loaded| loaded == id) {
                session.loaded_skills.push(id.to_string());
            }
        }
        write(store, &session).map_err(|e| failure("agent.session_save", e))?;
        Ok(session)
    }

    pub fn save(
        &mut self,
        store: &Store,
        messages: &[Value],
        stash: &Mutex<Stash>,
        loaded: &Mutex<Vec<String>>,
    ) -> Result<(), Failure> {
        let Some(id) = &self.id else { return Ok(()) };
        self.messages = messages
            .iter()
            .filter(|m| m["role"] != "system")
            .cloned()
            .collect();
        self.stash = lock(stash).clone();
        self.loaded_skills = lock(loaded).clone();
        let _guard = lock(&IO_LOCK);
        let current = read(store, id).map_err(|e| failure("agent.session_load", e))?;
        if current.is_none_or(|current| current.lease != self.lease) {
            return Err(failure("agent.session_superseded", "This conversation was replaced or deleted; its older run cannot overwrite the saved context."));
        }
        write(store, self).map_err(|e| failure("agent.session_save", e))
    }
}

pub(super) fn delete(store: &Store, id: &str) -> Result<(), String> {
    let _guard = lock(&IO_LOCK);
    match fs::remove_file(store.agent_session_path(id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn store(tag: &str) -> (Store, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "continuation-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        (Store::new(&dir), dir)
    }

    #[test]
    fn reload_preserves_tool_history_stash_ids_and_skills_without_duplicating_answers() {
        let (store, dir) = store("reload");
        let mut session = Session::begin(
            &store,
            &json!({"conversation_id":"c1","messages":[{"role":"user","content":"Read it"}]}),
        )
        .unwrap();
        let stash = Mutex::new(Stash::default());
        let result =
            super::super::tools::envelope(&stash, json!("UNIQUE-RESULT".repeat(2000)), true);
        let result: Value = serde_json::from_str(&result).unwrap();
        let messages = vec![
            json!({"role":"system","content":"OLD BROWSER CONTEXT"}),
            json!({"role":"user","content":"Read it"}),
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"read1","type":"function","function":{"name":"shell_page_read","arguments":"{}"}}]}),
            json!({"role":"tool","tool_call_id":"read1","content":result.to_string()}),
            json!({"role":"assistant","content":"Read complete"}),
        ];
        session
            .save(
                &store,
                &messages,
                &stash,
                &Mutex::new(vec!["research".into()]),
            )
            .unwrap();
        drop(session);
        let reopened = Store::new(&dir);
        let mut next = Session::begin(&reopened, &json!({"conversation_id":"c1","messages":[
                {"role":"user","content":"Read it"},{"role":"assistant","content":"Read complete"},{"role":"user","content":"continue"}
            ]})).unwrap();
        assert!(next.resumed);
        assert!(!next.messages.iter().any(|m| m["role"] == "system"));
        assert_eq!(
            next.messages
                .iter()
                .filter(|m| m["content"] == "Read complete")
                .count(),
            1
        );
        assert!(next.messages.iter().any(|m| m["tool_call_id"] == "read1"));
        assert_eq!(next.messages.last().unwrap()["content"], "continue");
        assert_eq!(next.loaded_skills, ["research"]);
        let stash = Mutex::new(std::mem::take(&mut next.stash));
        let text = super::super::tools::read_result(
            &stash,
            &json!({"result_id":result["result_id"],"length":13}),
        )
        .unwrap();
        assert!(text["text"].as_str().unwrap().starts_with("UNIQUE-RESULT"));
        let second: Value = serde_json::from_str(&super::super::tools::envelope(
            &stash,
            json!("second".repeat(3000)),
            true,
        ))
        .unwrap();
        assert_ne!(second["result_id"], result["result_id"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn interrupted_calls_get_unknown_results_and_stale_runs_cannot_overwrite_or_resurrect() {
        let (store, dir) = store("interrupt");
        let params =
            json!({"conversation_id":"c1","messages":[{"role":"user","content":"Change it"}]});
        let mut first = Session::begin(&store, &params).unwrap();
        let messages = vec![
            json!({"role":"user","content":"Change it"}),
            json!({"role":"assistant","content":null,"tool_calls":[
                {"id":"done","type":"function","function":{"name":"shell_page_fill","arguments":"{}"}},
                {"id":"unknown","type":"function","function":{"name":"shell_page_click","arguments":"{}"}}
            ]}),
            json!({"role":"tool","tool_call_id":"done","content":"Completed once"}),
        ];
        let stash = Mutex::new(Stash::default());
        let loaded = Mutex::new(Vec::new());
        first.save(&store, &messages, &stash, &loaded).unwrap();
        let mut resumed = Session::begin(&store, &params).unwrap();
        assert_eq!(
            resumed
                .messages
                .iter()
                .filter(|m| m["tool_call_id"] == "done")
                .count(),
            1
        );
        assert!(resumed.messages.last().unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("may or may not have completed"));
        assert!(first.save(&store, &messages, &stash, &loaded).is_err());
        delete(&store, "c1").unwrap();
        assert!(resumed.save(&store, &messages, &stash, &loaded).is_err());
        assert!(!store.agent_session_path("c1").unwrap().exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn bounded_display_history_can_resume_but_changed_history_starts_clean() {
        let (store, dir) = store("history");
        let params = json!({"conversation_id":"c1","messages":[{"role":"user","content":"first"},{"role":"assistant","content":"answer"},{"role":"user","content":"second"}]});
        let mut session = Session::begin(&store, &params).unwrap();
        let mut messages = session.messages.clone();
        messages.push(json!({"role":"assistant","content":"second answer"}));
        session
            .save(
                &store,
                &messages,
                &Mutex::new(Stash::default()),
                &Mutex::new(Vec::new()),
            )
            .unwrap();
        let resumed = Session::begin(&store, &json!({"conversation_id":"c1","messages":[{"role":"user","content":"second"},{"role":"assistant","content":"second answer"},{"role":"user","content":"third"}]})).unwrap();
        assert!(resumed.resumed);
        assert_eq!(resumed.messages[0]["content"], "first");
        let changed = Session::begin(&store, &json!({"conversation_id":"c1","messages":[{"role":"user","content":"different conversation"}]})).unwrap();
        assert!(!changed.resumed);
        assert_eq!(changed.messages.len(), 1);
        assert!(Session::begin(
            &store,
            &json!({"conversation_id":"../escape","messages":[{"role":"user","content":"x"}]})
        )
        .is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
