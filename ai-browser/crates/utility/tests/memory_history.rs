#![allow(clippy::unwrap_used, clippy::expect_used)]
#![cfg(shennong_bundled)]

mod common;
mod memory_service;

use std::fs;
use std::path::PathBuf;

use ai_platform_contract::config::AiConfig;
use ai_platform_contract::frame::{Method, ResponsePayload};
use ai_utility::agent::{self, mcp::Hub, store::Store, Approvals};
use ai_utility::control::{now_ms, TaskControl};
use ai_utility::provider::Catalog;
use common::*;
use serde_json::{json, Value};

fn tool(name: &str, args: Value) -> Script {
    Script { status:200, steps:vec![
        Step::Data(json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":format!("call-{name}"),"type":"function","function":{"name":name,"arguments":args.to_string()}}]}}]}).to_string()),
        finish_chunk("tool_calls", None), Step::Raw("data: [DONE]\n\n".into()),
    ] }
}

fn turn(
    store: &Store,
    provider: &FakeServer,
    shell: &FakeShell,
    conversation: &str,
    question: &str,
) -> Value {
    let config: AiConfig = serde_json::from_value(json!({"providers":[{
        "id":"memory-test", "kind":"open_ai_compatible", "enabled":true, "execution":"local",
        "base_url":provider.base_url, "models":[{"model_id":"test", "supports_tools":true, "context_window":128000}]
    }]})).unwrap();
    let catalog = Catalog::from_config(&config);
    let approvals = Approvals::default();
    let hub = Hub::default();
    let env = agent::Env {
        shell,
        approvals: &approvals,
        store,
        catalog: &catalog,
        mcp: &hub,
    };
    agent::run(
        &env,
        &json!({"run_id":1, "conversation_id":conversation,
        "messages":[{"role":"user","content":question}], "page":{"title":"Release notes","url":"https://example.test/release"}}),
        &TaskControl::new(0),
    );
    let notes = shell.notifications.lock().unwrap();
    notes
        .iter()
        .rev()
        .find(|(method, event)| {
            *method == Method::AgentEvent
                && matches!(event["type"].as_str(), Some("done" | "error"))
        })
        .map(|(_, event)| event.clone())
        .expect("agent did not finish")
}

fn profile(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "river-history-{tag}-{}-{}",
        std::process::id(),
        now_ms()
    ))
}

#[test]
fn normal_agent_use_archives_full_evidence_and_recalls_after_reopening_in_a_new_chat() {
    let profile = profile("recall");
    let service = memory_service::MemoryService::start(&profile.join("memory"));
    let store = Store::new(&profile);
    store
        .save_prompt("system", "Custom assistant. {{browser_context}}")
        .unwrap();
    let evidence = format!("{} archivewitness", "x".repeat(20000));
    let expected = evidence.clone();
    let shell = FakeShell::new(move |name, _, _| {
        assert_eq!(name, "shell_page_read");
        Ok(ResponsePayload::Ok(json!({"text":evidence})))
    });
    let provider = FakeServer::sequence(vec![
        tool("shell_page_read", json!({"tab_id":1})),
        script_for("The release marker is amberheron734."),
    ]);
    assert_eq!(
        turn(
            &store,
            &provider,
            &shell,
            "first-chat",
            "Find the release marker."
        )["type"],
        "done"
    );
    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].body["messages"][0]["content"]
        .as_str()
        .unwrap()
        .contains("# Memory"));
    assert!(requests[1].body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["role"] == "tool"
            && message["content"].as_str().unwrap().contains("stashed")));
    assert_eq!(
        store.memory_tool("memory_info", &json!({})).unwrap()["records"],
        1
    );
    let saved = store
        .memory_tool("memory_search", &json!({"query":"archivewitness"}))
        .unwrap();
    assert_eq!(saved[0]["value"]["kind"], "conversation_turn");
    assert_eq!(saved[0]["value"]["conversation_id"], "first-chat");
    assert_eq!(saved[0]["value"]["tools"][0]["result"]["text"], expected);
    let locator = saved[0]["source"]["locator"].clone();
    drop(store);

    let reopened = Store::new(&profile);
    let reader =
        FakeShell::new(|_, _, _| panic!("recall should use local MoonShot, not the browser"));
    let provider = FakeServer::sequence(vec![
        tool("memory_search", json!({"query":"release marker"})),
        tool("memory_read", json!({"locator":locator})),
        script_for("The earlier release marker was amberheron734."),
    ]);
    assert_eq!(
        turn(
            &reopened,
            &provider,
            &reader,
            "different-chat",
            "Use the release marker in a short announcement."
        )["type"],
        "done"
    );
    let requests = provider.requests();
    assert_eq!(requests.len(), 3);
    assert!(!requests[0].body["messages"]
        .to_string()
        .contains("amberheron734"));
    assert!(requests[2].body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["role"] == "tool"
            && message["content"]
                .as_str()
                .unwrap()
                .contains("amberheron734")));
    assert_eq!(
        reopened.memory_tool("memory_info", &json!({})).unwrap()["records"],
        2
    );
    let recalled = reopened
        .memory_tool(
            "memory_search",
            &json!({"filter":{"conversation_id":"different-chat"}}),
        )
        .unwrap();
    assert_eq!(
        recalled[0]["value"]["tools"][0]["result"]["memory_reference"],
        true
    );
    assert!(recalled[0]["value"]["tools"][0]["result"]["items"][0]
        .get("value")
        .is_none());
    assert_eq!(
        recalled[0]["value"]["tools"][1]["result"]["locator"],
        locator
    );
    drop(reopened);
    drop(service);
    fs::remove_dir_all(profile).unwrap();
}

#[test]
fn failed_automatic_capture_does_not_replace_a_successful_chat_answer() {
    let profile = profile("failure");
    fs::create_dir_all(&profile).unwrap();
    fs::write(profile.join("memory"), "not a directory").unwrap();
    let store = Store::new(&profile);
    let shell = FakeShell::new(|_, _, _| panic!("no tools expected"));
    let provider = FakeServer::start(script_for("A completed model answer."));
    let result = turn(
        &store,
        &provider,
        &shell,
        "failed-save",
        "Answer this question.",
    );
    assert_eq!(result["type"], "done");
    assert_eq!(store.memory_status()["status"], "error");
    assert!(!store.memory_status()["error"].as_str().unwrap().is_empty());
    drop(store);
    fs::remove_dir_all(profile).unwrap();
}
