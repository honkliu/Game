#![allow(clippy::unwrap_used, clippy::expect_used)]
//! Drives the real `ai-utility` binary over stdio as a fake shell would.

mod common;
#[cfg(shennong_bundled)]
mod memory_service;

mod tabs { pub use ai_platform_contract::identity::TabId; }
#[cfg_attr(windows, path = r"..\..\shell\src\ipc.rs")]
#[cfg_attr(not(windows), path = "../../shell/src/ipc.rs")]
#[allow(dead_code)]
mod ipc;

#[cfg_attr(windows, path = r"..\..\shell\src\api_server.rs")]
#[cfg_attr(not(windows), path = "../../shell/src/api_server.rs")]
#[allow(dead_code)]
mod api_server;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

use ai_platform_contract::contract::{
    ActionLevel, CancelReason, CancellationRequest, CancellationResult, CancelledAt, CancellationToken, TaskOutcome,
    TaskRequest, TaskRequestView,
};
use ai_platform_contract::failure::{Failure, FailureKind};
use ai_platform_contract::frame::{self, Frame, Method, Peer, ResponsePayload};
use ai_platform_contract::identity::{DocumentIdentityRegistry, DocumentToken, RequestScope, TaskId};
use ai_platform_contract::model::{BrowserEvent, TaskOptions};
use ai_utility::control::now_ms;
use common::*;
use serde_json::{json, Value};
use api_server::{ApiRequest, ApiServer};

const URL: &str = "https://shop.example/returns";

struct Shell {
    profile: PathBuf,
    #[cfg(shennong_bundled)]
    _memory: memory_service::MemoryService,
    api: ApiServer,
    api_requests: Receiver<ApiRequest>,
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<String>,
    stderr: std::thread::JoinHandle<String>,
    next_id: u64,
    registry: DocumentIdentityRegistry,
    scope: RequestScope,
    document: ai_platform_contract::identity::DocumentKey,
    version: ai_platform_contract::identity::SnapshotVersion,
    tab: ai_platform_contract::identity::TabId,
}

impl Shell {
    fn start(config: Option<Value>, name: &str) -> Shell {
        let directory = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("ai.json");
        match config {
            Some(config) => std::fs::write(&path, config.to_string()).unwrap(),
            None => {
                let _ = std::fs::remove_file(&path);
            }
        }
        let (api_send, api_requests) = channel();
        let api = ApiServer::start(path.parent().unwrap().join(format!("{name}-mcp")).as_path(), move |request| {
            api_send.send(request).map_err(|_| "closed".into())
        }).unwrap();
        #[cfg(shennong_bundled)]
        let memory = memory_service::MemoryService::start(&directory.join("memory"));
        let mut child = Command::new(env!("CARGO_BIN_EXE_ai-utility"))
            .env("AI_BROWSER_CONFIG", &path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let stderr = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            text
        });

        let mut registry = DocumentIdentityRegistry::new();
        let profile = registry.create_profile();
        let workspace = registry.create_workspace(profile).unwrap();
        let tab = registry.open_tab(workspace).unwrap();
        let document = registry.on_document_committed(tab, 0, None, URL).unwrap();
        let scope = RequestScope { profile_id: profile, workspace_id: workspace };
        let version = registry.next_snapshot_version(document.document_token(), &scope).unwrap();
        Shell { profile:directory, #[cfg(shennong_bundled)] _memory:memory, api, api_requests, child, stdin, rx, stderr, next_id: 100, registry, scope, document, version, tab }
    }

    fn send(&mut self, frame: &Frame) {
        let line = frame::encode(frame).unwrap();
        let stdin = self.stdin.as_mut().expect("stdin open");
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    fn send_raw(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    fn request(&mut self, method: Method, params: &Value) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        self.send(&Frame::request(id, method, params));
        id
    }

    fn recv(&self, within: Duration) -> Option<Frame> {
        let line = self.rx.recv_timeout(within).ok()?;
        Some(frame::decode(&line, Peer::Utility).unwrap_or_else(|e| panic!("utility sent an invalid frame {line}: {e:?}")))
    }

    /// Browser requests use MCP, never the utility's NDJSON control pipe.
    fn next_request(&self) -> ApiRequest {
        self.api_requests.recv_timeout(Duration::from_secs(10)).expect("timed out waiting for MCP request")
    }

    /// Next response to `id`; other frames seen meanwhile are returned too.
    fn response_to(&self, id: u64) -> (ResponsePayload, Vec<Frame>) {
        let mut others = Vec::new();
        loop {
            match self.recv(Duration::from_secs(10)).expect("timed out waiting for a response") {
                Frame::Response(r) if r.id == id => return (r.payload, others),
                other => others.push(other),
            }
        }
    }

    fn new_task(&mut self, question: &str, options: TaskOptions) -> (TaskId, Value) {
        let task = self.registry.create_task(self.scope.workspace_id).unwrap();
        let request = TaskRequest {
            task,
            question: question.into(),
            document: self.document,
            snapshot_version: self.version,
            action_ceiling: ActionLevel::Navigate,
            cancel: CancellationToken { task, deadline_ms_since_epoch: now_ms() + 30_000 },
            options,
        };
        let mut params = TaskRequestView::of(&request).to_params().unwrap();
        params["browser_api"] = serde_json::to_value(self.api.builtin_connection()).unwrap();
        (task, params)
    }

    fn snapshot_payload(&self) -> ResponsePayload {
        let blocks: Vec<Value> = page_blocks().iter().map(|b| json!({"block_id": b.block_id, "text": b.text})).collect();
        ResponsePayload::Ok(json!({
            "document": serde_json::to_value(self.document).unwrap(),
            "snapshot_version": self.version,
            "captured_at_ms": now_ms(),
            "url": URL,
            "origin": "https://shop.example",
            "title": "Returns",
            "coverage": {},
            "payload": {"blocks": blocks, "links": [{"link_id": "l0", "text": "Pricing", "url": "https://shop.example/pricing"}]},
        }))
    }

    fn answer_snapshot(&mut self, request: ApiRequest) {
        assert_eq!(request.name, "shell_page_snapshot");
        assert_eq!(request.args["document"], json!(self.document.document_token()));
        let ResponsePayload::Ok(payload) = self.snapshot_payload() else { panic!() };
        request.reply.send(Ok(payload)).unwrap();
    }

    /// Serves utility requests until `task.finish`, then waits for stragglers.
    fn run_until_finish(&mut self, mut on_request: impl FnMut(&mut Shell, ApiRequest)) -> (Vec<Frame>, Vec<TaskOutcome>) {
        let mut seen = Vec::new();
        let mut finishes = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            while let Ok(request) = self.api_requests.try_recv() { on_request(self, request); }
            assert!(std::time::Instant::now() < deadline, "no task.finish");
            let Some(frame) = self.recv(Duration::from_millis(25)) else { continue };
            match &frame {
                Frame::Request(request) => panic!("private browser RPC must not be used: {request:?}"),
                Frame::Notification(n) if n.method == Method::FinishTask => {
                    finishes.push(serde_json::from_value(n.params.clone()).unwrap());
                    seen.push(frame);
                    break;
                }
                _ => seen.push(frame),
            }
        }
        while let Some(frame) = self.recv(Duration::from_millis(400)) {
            if let Frame::Notification(n) = &frame {
                if n.method == Method::FinishTask {
                    finishes.push(serde_json::from_value(n.params.clone()).unwrap());
                }
            }
            seen.push(frame);
        }
        (seen, finishes)
    }

    /// Closes stdin and returns everything the process wrote to stderr.
    fn shutdown(mut self) -> String {
        drop(self.stdin.take());
        let status = self.child.wait().unwrap();
        assert!(status.success(), "utility exited with {status}");
        self.stderr.join().unwrap()
    }
}

fn stalled_http_config() -> (FakeServer, Value) {
    let server = FakeServer::start(Script { status: 200, steps: vec![Step::Sleep(20_000)] });
    let config = json!({
        "providers": [{"id": "slow", "kind": "open_ai_compatible", "enabled": true, "execution": "local",
                       "base_url": server.base_url, "models": [{"model_id": "m", "supports_tools": true}]}],
    });
    (server, config)
}

fn kinds(frames: &[Frame]) -> Vec<String> {
    frames
        .iter()
        .filter_map(|f| match f {
            Frame::Notification(n) if n.method == Method::PublishProgress => Some(n.params["event"].as_str().unwrap().to_string()),
            _ => None,
        })
        .collect()
}

#[test]
fn ping_list_and_wrong_direction_frames() {
    let mut shell = Shell::start(None, "ping");
    let id = shell.request(Method::Ping, &json!({}));
    assert!(matches!(shell.response_to(id).0, ResponsePayload::Ok(_)));

    let id = shell.request(Method::ListModels, &json!({}));
    let ResponsePayload::Ok(models) = shell.response_to(id).0 else { panic!() };
    let first = &models.as_array().unwrap()[0];
    assert_eq!(first["manifest"]["provider_id"], "extractive");
    assert_eq!(first["available"], true);

    // A method only the utility may issue, sent by the "shell", is refused with the same id.
    shell.send_raw(r#"{"kind":"request","schema_version":{"major":1,"minor":0},"id":777,"method":"task.finish","params":{}}"#);
    // Garbage is dropped without killing the loop.
    shell.send_raw("this is not json");
    let id = shell.request(Method::Ping, &json!({}));
    let (payload, others) = shell.response_to(id);
    assert!(matches!(payload, ResponsePayload::Ok(_)));
    let rejected = others.iter().find_map(|f| match f {
        Frame::Response(r) if r.id == 777 => Some(r.payload.clone()),
        _ => None,
    });
    let Some(ResponsePayload::Failure(failure)) = rejected else { panic!("wrong-direction request must be refused by id") };
    assert_eq!(failure.kind, FailureKind::Blocked);
    shell.shutdown();
}

#[test]
fn ask_over_stdio_finishes_exactly_once_with_verifiable_citations() {
    let mut shell = Shell::start(None, "ask");
    let (task, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    let (ack, _) = shell.response_to(id);
    assert!(matches!(ack, ResponsePayload::Ok(_)), "{ack:?}");

    let mut snapshot_requests = 0;
    let (frames, finishes) = shell.run_until_finish(|shell, request| {
        snapshot_requests += 1;
        shell.answer_snapshot(request);
    });
    assert_eq!(snapshot_requests, 1);
    assert_eq!(finishes.len(), 1, "exactly one task.finish");
    let TaskOutcome::Answered(answer) = &finishes[0] else { panic!("{:?}", finishes[0]) };
    assert_eq!(answer.task, task);
    assert!(!answer.citations.is_empty());

    let trusted = answer.verify(&shell.registry, &shell.scope).expect("the shell accepts the citations");
    assert!(trusted.citations().iter().all(|c| BLOCK_0.contains(c.quote()) || BLOCK_1.contains(c.quote())));

    let events = kinds(&frames);
    assert_eq!(events.first().map(String::as_str), Some("stage"));
    assert!(events.iter().any(|e| e == "routed") && events.iter().any(|e| e == "delta"));

    #[cfg(shennong_bundled)]
    {
        let records = std::fs::read_to_string(shell.profile.join("memory").join("records.jsonl")).unwrap();
        let events: Vec<Value> = records.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(events.len(), 1, "ordinary chat must archive without a model memory tool call");
        let turn = &events[0]["item"]["value"];
        assert_eq!(turn["question"], QUESTION);
        assert_eq!(turn["answer"], answer.answer);
        assert_eq!(turn["mode"], "answer");
        assert_eq!(turn["tools"][0]["name"], "shell_page_snapshot");
        assert_eq!(turn["page"]["url"], URL);
    }

    let stderr = shell.shutdown();
    assert!(stderr.contains("event=task.finish") && stderr.contains("provider=extractive"));
    assert!(!stderr.contains("Returns are accepted") && !stderr.contains("days do I have"), "audit must be content-free");
}

#[test]
#[cfg(shennong_bundled)]
fn remember_page_indexes_content_for_another_river_store() {
    let summary = "An observatory explains the beacon.";
    let model = FakeServer::sequence(vec![
        script_for(summary),
        Script { status: 503, steps: vec![] },
    ]);
    let mut shell = Shell::start(Some(json!({"providers":[{
        "id":"summarizer","kind":"open_ai_compatible","enabled":true,"execution":"local",
        "base_url":model.base_url,"models":[{"model_id":"m"}]
    }]})), "remember-page");
    let params = json!({
        "op":"remember_page", "url":URL, "title":"An interesting article",
        "text":"This article describes a quasar lighthouse.", "truncated":true,
    });
    let id = shell.request(Method::AgentControl, &params);
    let (ResponsePayload::Ok(saved), _) = shell.response_to(id) else {
        panic!("page save failed");
    };
    assert_eq!(saved["truncated"], true);
    assert_eq!(saved["summarized"], true);
    let memory = ai_utility::agent::store::Store::new(&shell.profile);
    let hits = memory.memory_tool("memory_search", &json!({
        "query":"quasar", "filter":{"kind":"saved_page"}
    })).unwrap();
    assert_eq!(hits[0]["value"]["text"], params["text"]);
    assert_eq!(hits[0]["value"]["url"], URL);
    let original = memory.memory_tool("memory_read", &json!({
        "locator":saved["source"]["locator"]
    })).unwrap();
    assert_eq!(original["value"]["title"], params["title"]);
    assert_eq!(original["value"]["truncated"], true);
    assert_eq!(original["value"]["summary"], summary);
    let summary_hits = memory.memory_tool("memory_search", &json!({
        "query":"observatory", "filter":{"kind":"saved_page"}
    })).unwrap();
    assert_eq!(summary_hits[0]["key"], original["key"]);

    let mut changed = params.clone();
    changed["text"] = json!("Another account of the lighthouse.");
    let id = shell.request(Method::AgentControl, &changed);
    let (ResponsePayload::Ok(second), _) = shell.response_to(id) else {
        panic!("second page save failed");
    };
    assert_ne!(saved["source"]["locator"], second["source"]["locator"]);
    assert_eq!(second["summarized"], false);
    let records = memory.memory_tool("memory_search", &json!({
        "filter":{"kind":"saved_page", "url":URL}
    })).unwrap();
    let records = records.as_array().unwrap();
    assert_eq!(records.len(), 2);
    assert!(records.iter().any(|item| item["value"]["text"] == params["text"]));
    assert!(records.iter().any(|item| item["value"]["text"] == changed["text"]));

    let id = shell.request(Method::AgentControl, &json!({
        "op":"remember_page", "url":URL, "text":"  "
    }));
    assert!(matches!(shell.response_to(id).0, ResponsePayload::Failure(_)));
    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].body.get("tools").is_none());
    assert!(requests[0].body["messages"][1]["content"].as_str().unwrap().contains("quasar lighthouse"));
    shell.shutdown();
}

#[test]
#[cfg(shennong_bundled)]
fn remember_page_keeps_text_when_summary_route_blocks_cloud() {
    let model = FakeServer::start(script_for("This should not be requested."));
    let mut shell = Shell::start(Some(json!({
        "flags":{"cloud_models_enabled":true},
        "domains":{"cloud_denied":[url::Url::parse(URL).unwrap().host_str().unwrap()]},
        "providers":[{"id":"cloud","kind":"open_ai_compatible","enabled":true,"execution":"cloud",
            "base_url":model.base_url,"models":[{"model_id":"m"}]}]
    })), "remember-private-page");
    let id = shell.request(Method::AgentControl, &json!({
        "op":"remember_page","url":URL,"text":"Private article text."
    }));
    let (ResponsePayload::Ok(saved), _) = shell.response_to(id) else {
        panic!("page save failed without a summary");
    };
    assert_eq!(saved["summarized"], false);
    assert!(model.requests().is_empty());
    let memory = ai_utility::agent::store::Store::new(&shell.profile);
    let record = memory.memory_tool("memory_read", &json!({
        "locator":saved["source"]["locator"]
    })).unwrap();
    assert_eq!(record["value"]["text"], "Private article text.");
    assert!(record["value"]["summary"].is_null());
    shell.shutdown();
}

#[test]
#[cfg(shennong_bundled)]
fn remember_page_keeps_searchable_text_if_the_pdf_capture_is_incomplete() {
    let mut shell = Shell::start(None, "remember-incomplete-pdf");
    let stage = "remember-pdf-0123456789abcdefghijklmn";
    let staged = shell.profile.join(stage);
    std::fs::create_dir(&staged).unwrap();
    std::fs::write(staged.join("part-01.pdf"), b"%PDF-1.4\n").unwrap();
    let id = shell.request(Method::AgentControl, &json!({
        "op":"remember_page", "url":URL, "title":"Lu You and his poems",
        "text":"A commentary on Lu You's poem for his son. 陆游《示儿》。",
        "pdf_capture":{"directory":stage,"parts":2},
    }));
    let (ResponsePayload::Ok(saved), _) = shell.response_to(id) else {
        panic!("PDF failure should not prevent a text save");
    };
    assert_eq!(saved["pdf_parts"], 0);
    assert!(saved["pdf_error"].is_string());
    let store = ai_utility::agent::store::Store::new(&shell.profile);
    for query in ["Lu You", "陆游"] {
        let hits = store.memory_tool("memory_search", &json!({
            "query":query, "filter":{"kind":"saved_page"}
        })).unwrap();
        assert_eq!(hits[0]["value"]["url"], URL);
        assert!(hits[0]["value"].get("pdf").is_none());
    }
    assert!(!shell.profile.join("memory").join("attachments").exists());
    shell.shutdown();
}

#[test]
#[cfg(shennong_bundled)]
fn remember_page_uploads_the_pdf_through_memory_put() {
    let mut shell = Shell::start(None, "remember-pdf");
    let stage = "remember-pdf-abcdefghijklmn0123456789";
    let staged = shell.profile.join(stage);
    std::fs::create_dir(&staged).unwrap();
    let pdf = b"%PDF-1.4\nsaved page\n%%EOF\n";
    std::fs::write(staged.join("part-01.pdf"), pdf).unwrap();
    let id = shell.request(Method::AgentControl, &json!({
        "op":"remember_page", "url":URL, "title":"PDF page", "text":"",
        "pdf_capture":{"directory":stage,"parts":1},
    }));
    let (ResponsePayload::Ok(saved), _) = shell.response_to(id) else {
        panic!("PDF page save failed");
    };
    assert_eq!(saved["pdf_parts"], 1);
    let store = ai_utility::agent::store::Store::new(&shell.profile);
    let record = store.memory_tool("memory_read", &json!({"locator":saved["source"]["locator"]})).unwrap();
    let link = record["value"]["pdf"][0].as_str().unwrap();
    let path = link.split_once("](/v1/memory/").unwrap().1.trim_end_matches(')');
    assert_eq!(std::fs::read(shell.profile.join("memory").join(path)).unwrap(), pdf);
    shell.shutdown();
}

#[test]
fn ordinary_chat_succeeds_when_memory_capture_is_unavailable() {
    let mut shell = Shell::start(None, "memory-failure");
    std::fs::write(shell.profile.join("blocked"), "not a directory").unwrap();
    std::fs::write(shell.profile.join("agent.json"), json!({"memory_directory":"blocked"}).to_string()).unwrap();
    let (_, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    shell.response_to(id);
    let (_, finishes) = shell.run_until_finish(|shell, request| shell.answer_snapshot(request));
    assert_eq!(finishes.len(), 1);
    assert!(matches!(&finishes[0], TaskOutcome::Answered(_)), "{finishes:?}");
    assert!(shell.shutdown().contains("event=memory.archive_failed"));
}

#[test]
fn cancel_over_stdio_acks_and_the_task_still_finishes_once() {
    let (_server, config) = stalled_http_config();
    let mut shell = Shell::start(Some(config), "cancel");
    let (task, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    shell.response_to(id);

    // Serve the snapshot, then cancel while the model is stalled.
    let snapshot_request = shell.next_request();
    shell.answer_snapshot(snapshot_request);
    std::thread::sleep(Duration::from_millis(500));
    let cancel = serde_json::to_value(CancellationRequest { task, reason: CancelReason::UserStopped }).unwrap();
    let id = shell.request(Method::CancelTask, &cancel);
    let (payload, mut seen) = shell.response_to(id);
    let ResponsePayload::Ok(result) = payload else { panic!("{payload:?}") };
    let result: CancellationResult = serde_json::from_value(result).unwrap();
    assert_eq!((result.task, result.cancelled_at, result.effect_unverified), (task, CancelledAt::BeforeFirstAction, false));

    let (rest, finishes) = shell.run_until_finish(|_, r| panic!("unexpected request {r:?}"));
    seen.extend(rest);
    let finishes: Vec<TaskOutcome> = seen
        .iter()
        .filter_map(|f| match f {
            Frame::Notification(n) if n.method == Method::FinishTask => Some(serde_json::from_value(n.params.clone()).unwrap()),
            _ => None,
        })
        .chain(finishes.into_iter().take(0))
        .collect();
    assert_eq!(finishes.len(), 1, "exactly one task.finish");
    let TaskOutcome::Failed(failed) = &finishes[0] else { panic!("{:?}", finishes[0]) };
    assert_eq!(failed.failure.kind, FailureKind::Cancelled);

    // Cancelling a task that already finished says so.
    let id = shell.request(Method::CancelTask, &cancel);
    let ResponsePayload::Ok(result) = shell.response_to(id).0 else { panic!() };
    let result: CancellationResult = serde_json::from_value(result).unwrap();
    assert_eq!(result.cancelled_at, CancelledAt::AlreadyFinished);
    shell.shutdown();
}

#[test]
fn navigation_event_makes_the_running_task_stale() {
    let (_server, config) = stalled_http_config();
    let mut shell = Shell::start(Some(config), "stale");
    let (_task, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    shell.response_to(id);
    let snapshot_request = shell.next_request();
    shell.answer_snapshot(snapshot_request);
    std::thread::sleep(Duration::from_millis(300));

    let event = serde_json::to_value(BrowserEvent::NavigationCommitted {
        tab_id: shell.tab.0,
        document: DocumentToken(shell.document.document_token().0 + 1000),
        navigation_sequence: 2,
        replaced: Some(shell.document.document_token()),
    })
    .unwrap();
    shell.send(&Frame::notification(Method::BrowserEvent, &event));

    let (frames, finishes) = shell.run_until_finish(|_, r| panic!("unexpected request {r:?}"));
    assert_eq!(finishes.len(), 1, "exactly one task.finish");
    let TaskOutcome::Failed(failed) = &finishes[0] else { panic!("{:?}", finishes[0]) };
    assert_eq!((failed.failure.kind, failed.failure.code.as_str()), (FailureKind::Stale, "task.document_replaced"));
    assert!(frames.iter().all(|f| !matches!(f, Frame::Request(_))));
    shell.shutdown();
}

#[test]
fn user_stopped_event_cancels_and_closing_stdin_ends_running_tasks() {
    let (_server, config) = stalled_http_config();
    let mut shell = Shell::start(Some(config), "stopped");
    let (task, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    shell.response_to(id);
    let snapshot_request = shell.next_request();
    shell.answer_snapshot(snapshot_request);
    std::thread::sleep(Duration::from_millis(300));
    let event = serde_json::to_value(BrowserEvent::UserStopped { task }).unwrap();
    shell.send(&Frame::notification(Method::BrowserEvent, &event));
    let (_, finishes) = shell.run_until_finish(|_, r| panic!("unexpected request {r:?}"));
    assert_eq!(finishes.len(), 1);
    let TaskOutcome::Failed(failed) = &finishes[0] else { panic!("{:?}", finishes[0]) };
    assert_eq!(failed.failure.kind, FailureKind::Cancelled);

    // A second task is abandoned by closing stdin: it still finishes once and the process exits cleanly.
    let (_, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    shell.response_to(id);
    let snapshot_request = shell.next_request();
    shell.answer_snapshot(snapshot_request);
    std::thread::sleep(Duration::from_millis(200));
    drop(shell.stdin.take());
    let mut finishes = 0;
    while let Some(frame) = shell.recv(Duration::from_secs(10)) {
        if matches!(&frame, Frame::Notification(n) if n.method == Method::FinishTask) {
            finishes += 1;
        }
    }
    assert_eq!(finishes, 1);
    assert!(shell.child.wait().unwrap().success());
}

#[test]
fn duplicate_and_malformed_requests_are_refused() {
    let (_server, config) = stalled_http_config();
    let mut shell = Shell::start(Some(config), "dup");
    let (_task, params) = shell.new_task(QUESTION, TaskOptions::default());
    let id = shell.request(Method::CompleteModel, &params);
    assert!(matches!(shell.response_to(id).0, ResponsePayload::Ok(_)));
    let id = shell.request(Method::CompleteModel, &params);
    let (payload, _) = shell.response_to(id);
    assert!(matches!(payload, ResponsePayload::Failure(Failure { kind: FailureKind::Unsupported, .. })), "{payload:?}");
    let id = shell.request(Method::CompleteModel, &json!({"nonsense": true}));
    assert!(matches!(shell.response_to(id).0, ResponsePayload::Failure(_)));
    shell.shutdown();
}
