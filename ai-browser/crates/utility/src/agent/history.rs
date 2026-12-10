//! Searchable original turns, independent of the model's curated memory notes.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use ai_platform_contract::contract::TaskOutcome;
use ai_platform_contract::failure::Failure;
use ai_platform_contract::frame::{Method, ResponsePayload};
use serde_json::{json, Value};

use super::store::Store;
use crate::control::{lock, now_ms, TaskControl};
use crate::shell::ShellLink;

static NEXT: AtomicU64 = AtomicU64::new(0);

// Retrieved history already has durable originals. Avoid recursively copying it.
pub(super) fn tool_evidence(name: &str, args: &Value, value: &Value) -> Value {
    let reference = |item: &Value| {
        let mut item = item.clone();
        if let Some(fields) = item.as_object_mut() {
            fields.remove("value");
        }
        item
    };
    match name {
        "memory_get" | "memory_put" if value.is_object() => {
            json!({"memory_reference":true, "item":reference(value)})
        }
        "memory_read" => json!({"memory_reference":true, "locator":args["locator"]}),
        "memory_search" => {
            json!({"memory_reference":true, "items":value.as_array().into_iter().flatten().map(reference).collect::<Vec<_>>()})
        }
        "memory_history" => {
            json!({"memory_reference":true, "events":value.as_array().into_iter().flatten().map(|event| {
            let mut event = event.clone();
            if event["item"].is_object() { event["item"] = reference(&event["item"]); }
            event
        }).collect::<Vec<_>>()})
        }
        _ => value.clone(),
    }
}

pub(super) struct Turn {
    key: String,
    value: Value,
}

impl Turn {
    pub fn new(mode: &str, question: &str, conversation: &Value, page: &Value) -> Self {
        Self {
            key: format!(
                "river-history-{}-{}-{}",
                std::process::id(),
                now_ms(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ),
            value: json!({
                "kind":"conversation_turn", "mode":mode, "conversation_id":conversation,
                "created_at":now_ms(), "question":question, "answer":"", "tools":[],
                "page":{"title":page["title"], "url":page["url"], "document_token":page["document_token"]},
            }),
        }
    }

    pub fn agent(params: &Value) -> Self {
        let question = params["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|message| message["role"] == "user")
            .and_then(|message| message["content"].as_str())
            .unwrap_or("");
        Self::new(
            "agent",
            question,
            &params["conversation_id"],
            &params["page"],
        )
    }

    pub fn tool(&mut self, name: &str, args: &Value, result: Value, ok: bool) {
        if let Some(tools) = self.value["tools"].as_array_mut() {
            tools.push(json!({"name":name, "arguments":args, "result":result, "ok":ok}));
        }
    }

    pub fn save(
        &mut self,
        store: &Store,
        answer: &str,
        failure: Option<&Failure>,
    ) -> Result<(), Failure> {
        self.value["answer"] = json!(answer);
        self.value["status"] = json!(if failure.is_some() {
            "failed"
        } else {
            "answered"
        });
        if let Some(failure) = failure {
            self.value["failure"] = json!(failure);
        }
        store
            .memory_tool("memory_put", &json!({"key":self.key, "value":self.value}))
            .map(|_| ())
            .map_err(|error| Failure::unavailable("memory.archive_failed").with_detail(error))
    }
}

/// Records the ordinary cited-answer path without changing its provider contract.
pub(crate) struct TaskRecorder<'a> {
    shell: &'a dyn ShellLink,
    store: &'a Store,
    turn: Mutex<Turn>,
}

impl<'a> TaskRecorder<'a> {
    pub fn new(shell: &'a dyn ShellLink, store: &'a Store, question: &str) -> Self {
        Self {
            shell,
            store,
            turn: Mutex::new(Turn::new("answer", question, &Value::Null, &Value::Null)),
        }
    }
}

impl ShellLink for TaskRecorder<'_> {
    fn notify(&self, method: Method, params: &Value) {
        if method == Method::FinishTask {
            if let Ok(outcome) = serde_json::from_value::<TaskOutcome>(params.clone()) {
                let mut turn = lock(&self.turn);
                let (answer, failure) = match &outcome {
                    TaskOutcome::Answered(answer) => (answer.answer.as_str(), None),
                    TaskOutcome::NoAnswer(detail) => ("", Some(&detail.failure)),
                    TaskOutcome::Failed(detail) => ("", Some(&detail.failure)),
                };
                if turn.save(self.store, answer, failure).is_err() {
                    crate::audit::line("memory.archive_failed", Some(outcome.task()), &[]);
                }
            }
        }
        self.shell.notify(method, params);
    }

    fn call(
        &self,
        name: &str,
        params: &Value,
        control: &TaskControl,
    ) -> Result<ResponsePayload, Failure> {
        let result = self.shell.call(name, params, control);
        let mut turn = lock(&self.turn);
        if name == "shell_page_snapshot" {
            if let Ok(ResponsePayload::Ok(snapshot)) = &result {
                turn.value["page"] = json!({"title":snapshot["title"], "url":snapshot["url"], "document_token":snapshot["document"]["document_token"]});
            }
        }
        let (value, ok) = match &result {
            Ok(ResponsePayload::Ok(value)) => (value.clone(), true),
            Ok(ResponsePayload::Failure(failure)) | Err(failure) => {
                (json!({"failure":failure}), false)
            }
        };
        turn.tool(name, params, value, ok);
        result
    }
}
