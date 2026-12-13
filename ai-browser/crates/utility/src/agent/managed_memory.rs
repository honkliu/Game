//! Discovery and owner-bound startup for the single-writer service.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::super::mcp::TypedClient;
use crate::control::lock;

const START_TIMEOUT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(50);
const DESCRIPTOR: &str = "shennong-service.json";

// Keep the owner-only stdin pipes open across MCP reconnects. Process exit
// closes them even when Rust destructors do not run.
static OWNED_SERVICES: Mutex<Vec<Child>> = Mutex::new(Vec::new());

#[derive(Deserialize)]
struct Descriptor {
    version: u32,
    url: String,
    index_path: PathBuf,
    token: String,
}

pub(super) fn directory(path: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(path).map_err(|error| format!("create memory directory: {error}"))?;
    path.canonicalize()
        .map_err(|error| format!("canonicalize memory directory: {error}"))
}

fn same_index(path: &Path, expected: &Path) -> bool {
    path.is_absolute()
        && path
            .canonicalize()
            .ok()
            .zip(expected.canonicalize().ok())
            .is_some_and(|(actual, wanted)| actual == wanted)
}

fn origin(descriptor: &Descriptor) -> Result<url::Url, String> {
    let url = url::Url::parse(&descriptor.url).map_err(|_| "invalid Shennong origin")?;
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if descriptor.version != 1
        || url.scheme() != "http"
        || !loopback
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default() == Some(0)
        || descriptor.token.is_empty()
        || descriptor.token.len() > 4096
        || !descriptor.token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err("invalid Shennong descriptor (expected authenticated loopback origin)".into());
    }
    Ok(url)
}

fn discover(directory: &Path) -> Result<Descriptor, String> {
    let mut bytes = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        bytes.clear();
        match File::open(directory.join(DESCRIPTOR))
            .and_then(|file| file.take(64 * 1024 + 1).read_to_end(&mut bytes))
        {
            Ok(_) => break,
            Err(error)
                if error.kind() == std::io::ErrorKind::PermissionDenied
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(POLL)
            }
            Err(error) => return Err(format!("read Shennong descriptor: {error}")),
        }
    }
    if bytes.len() > 64 * 1024 {
        return Err("Shennong descriptor is too large".into());
    }
    let descriptor: Descriptor = serde_json::from_slice(&bytes)
        .map_err(|error| format!("invalid Shennong descriptor: {error}"))?;
    let mut url = origin(&descriptor)?;
    let index = directory.join("memory.idx");
    if !same_index(&descriptor.index_path, &index) {
        return Err("Shennong descriptor belongs to a different index".into());
    }
    url.set_path("/v1/health/ready");
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(1))
        .build();
    let response = agent
        .get(url.as_str())
        .set("Authorization", &format!("Bearer {}", descriptor.token))
        .call()
        .map_err(|_| "Shennong service is not ready")?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(64 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read Shennong readiness: {error}"))?;
    if bytes.len() > 64 * 1024 {
        return Err("Shennong readiness response is too large".into());
    }
    let health: Value =
        serde_json::from_slice(&bytes).map_err(|_| "invalid Shennong readiness response")?;
    if health["status"] != "ready"
        || !health["index"]
            .as_str()
            .is_some_and(|path| same_index(Path::new(path), &index))
    {
        return Err("Shennong readiness index does not match".into());
    }
    Ok(descriptor)
}

fn executable() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("SHENNONG_EXECUTABLE").filter(|path| !path.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    if env!("RIVER_MEMORY_BUNDLED") == "0" {
        return Err("River was built without bundled memory; configure an external memory server or SHENNONG_EXECUTABLE".into());
    }
    let current =
        std::env::current_exe().map_err(|error| format!("locate River executable: {error}"))?;
    let parent = current
        .parent()
        .ok_or("River executable has no directory")?;
    let name = if cfg!(windows) {
        "shennong.exe"
    } else {
        "shennong"
    };
    let mut candidates = vec![parent.join(name), parent.join("shennong").join(name)];
    #[cfg(test)]
    candidates.push(PathBuf::from(env!("SHENNONG_BUNDLE_DIR")).join(name));
    if parent.file_name().is_some_and(|name| name == "deps") {
        if let Some(profile) = parent.parent() {
            candidates.push(profile.join("shennong").join(name));
        }
    }
    #[cfg(target_os = "macos")]
    candidates.push(parent.join("../Resources/shennong").join(name));
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or("Shennong executable is missing from the installed River bundle".into())
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("generate Shennong token: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn web_files(root: &Path, relative: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(root.join(relative))
        .map_err(|error| format!("read Shennong web assets: {error}"))?
    {
        let entry = entry.map_err(|error| format!("read Shennong web asset: {error}"))?;
        let path = relative.join(entry.file_name());
        let kind = entry
            .file_type()
            .map_err(|error| format!("inspect Shennong web asset: {error}"))?;
        if kind.is_symlink() {
            return Err("Shennong web bundle must not contain symbolic links".into());
        }
        if kind.is_dir() {
            web_files(root, &path, files)?;
        } else if kind.is_file() {
            files.push(path);
        }
    }
    Ok(())
}

fn bundle_files(executable: &Path) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let executable = executable
        .canonicalize()
        .map_err(|error| format!("locate Shennong bundle: {error}"))?;
    let root = executable
        .parent()
        .ok_or("Shennong executable has no directory")?
        .to_path_buf();
    let mut files = vec![PathBuf::from(
        executable
            .file_name()
            .ok_or("Shennong executable has no filename")?,
    )];
    for entry in fs::read_dir(&root).map_err(|error| format!("read Shennong bundle: {error}"))? {
        let entry = entry.map_err(|error| format!("read Shennong runtime library: {error}"))?;
        let name = entry.file_name();
        let name_text = name.to_string_lossy().to_ascii_lowercase();
        if name_text.ends_with(".dll")
            || name_text.ends_with(".dylib")
            || name_text.ends_with(".so")
            || name_text.contains(".so.")
        {
            let source = entry
                .path()
                .canonicalize()
                .map_err(|error| format!("resolve Shennong runtime library: {error}"))?;
            if !source.starts_with(&root) || !source.is_file() {
                return Err("Shennong runtime libraries must be files within the bundle".into());
            }
            files.push(PathBuf::from(name));
        }
    }
    let embedded_marker = root.join("embedded-web.txt");
    let has_marker = match fs::symlink_metadata(&embedded_marker) {
        Ok(metadata) if metadata.file_type().is_file() => true,
        Ok(_) => return Err("Shennong embedded UI marker must be a regular file".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("read Shennong embedded UI marker: {error}")),
    };
    let embedded = has_marker
        || executable.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
            name.eq_ignore_ascii_case("shennong_rs") || name.eq_ignore_ascii_case("shennong_rs.exe")
        }) && !root.join("web").join("index.html").is_file();
    if embedded {
        if has_marker { files.push(PathBuf::from("embedded-web.txt")); }
    } else {
        web_files(&root, Path::new("web"), &mut files)?;
    }
    files.sort();
    files.dedup();
    Ok((root, files))
}

fn bundle_hash(root: &Path, files: &[PathBuf]) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    for relative in files {
        let name = relative.as_os_str().as_encoded_bytes();
        hash.update((name.len() as u64).to_le_bytes());
        hash.update(name);
        let mut file = File::open(root.join(relative))
            .map_err(|error| format!("read Shennong bundle file: {error}"))?;
        let metadata = file
            .metadata()
            .map_err(|error| format!("inspect Shennong bundle file: {error}"))?;
        hash.update(metadata.len().to_le_bytes());
        // Permission representations can change across filesystems (e.g.
        // ext4 to DrvFS); runtime identity depends on paths and contents only.
        loop {
            let length = file
                .read(&mut buffer)
                .map_err(|error| format!("hash Shennong bundle: {error}"))?;
            if length == 0 {
                break;
            }
            hash.update(&buffer[..length]);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn stage(executable: &Path, directory: &Path) -> Result<PathBuf, String> {
    let executable = executable
        .canonicalize()
        .map_err(|error| format!("locate Shennong executable: {error}"))?;
    let (source, files) = bundle_files(&executable)?;
    let executable_name = executable
        .file_name()
        .ok_or("Shennong executable has no filename")?;
    let digest = bundle_hash(&source, &files)?;
    let runtime = directory.join(".shennong-runtime");
    fs::create_dir_all(&runtime)
        .map_err(|error| format!("create Shennong runtime cache: {error}"))?;
    if !runtime
        .canonicalize()
        .map_err(|error| format!("resolve Shennong runtime cache: {error}"))?
        .starts_with(directory)
    {
        return Err("Shennong runtime cache must be inside the memory directory".into());
    }
    let version = runtime.join(&digest);
    if version.is_dir() {
        if version
            .canonicalize()
            .map_err(|error| format!("resolve staged Shennong runtime: {error}"))?
            .parent()
            != Some(runtime.as_path())
            || !version.join(executable_name).is_file()
        {
            return Err("invalid staged Shennong runtime".into());
        }
        return Ok(version.join(executable_name));
    }
    let staging = Staging(runtime.join(format!(".stage-{}-{}", std::process::id(), token()?)));
    fs::create_dir_all(&staging.0)
        .map_err(|error| format!("create Shennong runtime staging: {error}"))?;
    for relative in &files {
        let target = staging.0.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create Shennong runtime asset directory: {error}"))?;
        }
        // fs::copy also preserves file permissions, including Unix executable bits.
        fs::copy(source.join(relative), &target)
            .map_err(|error| format!("stage Shennong runtime file: {error}"))?;
    }
    if bundle_hash(&staging.0, &files)? != digest {
        return Err(
            "Shennong bundle changed while staging; retry after its update completes".into(),
        );
    }
    fs::rename(&staging.0, &version)
        .map_err(|error| format!("publish Shennong runtime: {error}"))?;
    Ok(version.join(executable_name))
}

fn ensure(directory: &Path) -> Result<Descriptor, String> {
    if let Ok(descriptor) = discover(directory) {
        return Ok(descriptor);
    }
    let election = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join("shennong-start.lock"))
        .map_err(|error| format!("open Shennong startup lock: {error}"))?;
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        match election.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err("timed out waiting for Shennong startup lock".into());
                }
                std::thread::sleep(POLL);
            }
            Err(TryLockError::Error(error)) => {
                return Err(format!("lock Shennong startup: {error}"))
            }
        }
    }
    if let Ok(descriptor) = discover(directory) {
        return Ok(descriptor);
    }
    let executable = stage(&executable()?, directory)?;
    let mut command = Command::new(executable);
    command
        .arg("--index")
        .arg(directory.join("memory.idx"))
        .args(["--listen", "127.0.0.1", "--port", "0", "--service-file"])
        .arg(directory.join(DESCRIPTOR))
        .arg("--token")
        .arg(token()?)
        .arg("--exit-on-stdin-close")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("start Shennong service: {error}"))?;
    #[cfg(test)]
    tests::record_child(directory, child.id());
    loop {
        match discover(directory) {
            Ok(descriptor) => {
                let mut owned = lock(&OWNED_SERVICES);
                owned.retain_mut(|child| !matches!(child.try_wait(), Ok(Some(_))));
                owned.push(child);
                return Ok(descriptor);
            }
            Err(error) => {
                if let Some(status) = child
                    .try_wait()
                    .map_err(|error| format!("inspect Shennong startup: {error}"))?
                {
                    // A separately launched winner may own the writer lock.
                    return discover(directory).map_err(|_| {
                        format!("Shennong exited during startup ({status}): {error}")
                    });
                }
                if Instant::now() >= deadline {
                    return Err(format!("timed out starting Shennong: {error}"));
                }
            }
        }
        std::thread::sleep(POLL);
    }
}

pub(super) struct Service {
    directory: PathBuf,
    client: TypedClient,
    url: String,
    ui_url: String,
    token: String,
}

impl Service {
    pub(super) fn connect(directory: &Path) -> Result<Self, String> {
        Self::from_descriptor(directory, ensure(directory)?)
    }

    fn from_descriptor(directory: &Path, descriptor: Descriptor) -> Result<Self, String> {
        let mut url = origin(&descriptor)?;
        url.set_path("/memmcp");
        let client = TypedClient::connect(url.to_string(), descriptor.token.clone())?;
        let endpoint = url.to_string();
        url.set_path("/");
        url.query_pairs_mut()
            .append_pair("token", &descriptor.token);
        Ok(Self {
            directory: directory.to_path_buf(),
            client,
            url: endpoint,
            ui_url: url.to_string(),
            token: descriptor.token,
        })
    }

    pub(super) fn directory(&self) -> &Path {
        &self.directory
    }

    pub(super) fn call(&mut self, name: &str, args: &Value) -> Result<Value, String> {
        let descriptor = ensure(&self.directory)?;
        let mut endpoint = origin(&descriptor)?;
        endpoint.set_path("/memmcp");
        if endpoint.as_str() != self.url || descriptor.token != self.token {
            *self = Self::from_descriptor(&self.directory, descriptor)?;
        }
        self.client.call(name, args)
    }

    pub(super) fn url(&self) -> &str {
        &self.url
    }

    pub(super) fn ui_url(&self) -> &str {
        &self.ui_url
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
pub(super) mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::sync::Mutex;

    use serde_json::json;

    static CHILDREN: Mutex<Vec<(PathBuf, u32)>> = Mutex::new(Vec::new());

    pub(super) fn record_child(directory: &Path, pid: u32) {
        CHILDREN
            .lock()
            .unwrap()
            .push((directory.to_path_buf(), pid));
    }

    pub(crate) struct Cleanup(pub PathBuf);

    pub(crate) fn stop_spawned(root: &Path) {
        let Ok(root) = root.canonicalize() else {
            return;
        };
        let mut children = CHILDREN.lock().unwrap();
        children.retain(|(directory, pid)| {
            if !directory.starts_with(&root) {
                return true;
            }
            #[cfg(windows)]
            let _ = Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Command",
                    &format!("Stop-Process -Id {pid} -ErrorAction SilentlyContinue"),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            #[cfg(not(windows))]
            let _ = Command::new("kill").arg(pid.to_string()).status();
            false
        });
    }

    impl Drop for Cleanup {
        fn drop(&mut self) {
            stop_spawned(&self.0);
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct MockService {
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
        calls: Arc<Mutex<Vec<Value>>>,
        methods: Arc<Mutex<Vec<String>>>,
    }

    impl MockService {
        // None simulates a committed request whose connection closes before reply.
        fn start(directory: &Path, replies: Vec<Option<Value>>) -> Self {
            fs::create_dir_all(directory).unwrap();
            fs::write(directory.join("memory.idx"), "test index").unwrap();
            let index = directory.join("memory.idx").canonicalize().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            fs::write(
                directory.join(DESCRIPTOR),
                json!({"version":1,"url":url,"index_path":index,"token":"test-secret"}).to_string(),
            )
            .unwrap();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let calls = Arc::new(Mutex::new(Vec::new()));
            let methods = Arc::new(Mutex::new(Vec::new()));
            let (stop_thread, calls_thread, methods_thread) =
                (Arc::clone(&stop), Arc::clone(&calls), Arc::clone(&methods));
            let thread = std::thread::spawn(move || {
                let mut replies = VecDeque::from(replies);
                while !stop_thread.load(Ordering::Relaxed) {
                    let (mut stream, _) = match listener.accept() {
                        Ok(pair) => pair,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        Err(error) => panic!("mock accept: {error}"),
                    };
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let health = line.starts_with("GET /v1/health/ready ");
                    let mut length = 0;
                    let mut authenticated = false;
                    loop {
                        line.clear();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                        if let Some((name, value)) = line.split_once(':') {
                            if name.eq_ignore_ascii_case("content-length") {
                                length = value.trim().parse::<usize>().unwrap();
                            }
                            if name.eq_ignore_ascii_case("authorization") {
                                authenticated = value.trim() == "Bearer test-secret";
                            }
                        }
                    }
                    assert!(authenticated);
                    let response = if health {
                        json!({"status":"ready","index":index})
                    } else {
                        let mut bytes = vec![0; length];
                        reader.read_exact(&mut bytes).unwrap();
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        let method = body["method"].as_str().unwrap();
                        methods_thread.lock().unwrap().push(method.into());
                        let result = match method {
                            "initialize" => json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"mock","version":"1"}}),
                            "notifications/initialized" => Value::Null,
                            "tools/list" => json!({"tools":[{"name":"memory_put"},{"name":"memory_get"},{"name":"memory_delete"},{"name":"memory_info"}]}),
                            "tools/call" => {
                                calls_thread.lock().unwrap().push(body["params"].clone());
                                let Some(reply) = replies.pop_front().expect("unexpected replay/call") else { continue };
                                reply
                            }
                            _ => panic!("unexpected method {method}"),
                        };
                        json!({"jsonrpc":"2.0","id":body["id"],"result":result})
                    }.to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
                }
            });
            Self {
                stop,
                calls,
                methods,
                thread: Some(thread),
            }
        }
    }

    impl Drop for MockService {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            self.thread.take().unwrap().join().unwrap();
        }
    }

    #[test]
    fn ambiguous_writes_and_tool_failures_are_not_replayed_and_next_call_reconnects() {
        let directory = std::env::temp_dir().join(format!(
            "mock-memory-{}-{}",
            std::process::id(),
            crate::control::now_ms()
        ));
        let _cleanup = Cleanup(directory.clone());
        let mock = MockService::start(
            &directory,
            vec![
                None,
                Some(json!({"structuredContent":{"result":{"value":"persisted"}},"isError":false})),
                Some(
                    json!({"content":[{"type":"text","text":"delete denied"}],"structuredContent":{"result":true},"isError":true}),
                ),
                Some(json!({"structuredContent":{"result":null},"isError":false})),
            ],
        );
        let memory = super::super::Memory::default();
        assert!(memory
            .execute(&directory, "memory_put", &json!({"key":"key","value":{}}))
            .is_err());
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        assert_eq!(
            memory
                .execute(&directory, "memory_get", &json!({"key":"key"}))
                .unwrap(),
            json!({"value":"persisted"})
        );
        assert_eq!(
            memory
                .execute(&directory, "memory_delete", &json!({"key":"key"}))
                .unwrap_err(),
            "delete denied"
        );
        assert_eq!(mock.calls.lock().unwrap().len(), 3);
        assert_eq!(
            memory
                .execute(&directory, "memory_get", &json!({"key":"key"}))
                .unwrap(),
            Value::Null
        );
        let calls = mock.calls.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert!(calls
            .iter()
            .all(|call| call["arguments"]["namespace"] == json!(["memory"])));
        assert_eq!(
            mock.methods
                .lock()
                .unwrap()
                .iter()
                .filter(|method| *method == "initialize")
                .count(),
            3
        );
    }

    #[test]
    fn external_endpoint_has_no_local_fallback_and_status_backoff_and_refresh_are_nonblocking() {
        let profile = std::env::temp_dir().join(format!(
            "external-memory-{}-{}",
            std::process::id(),
            crate::control::now_ms()
        ));
        let _cleanup = Cleanup(profile.clone());
        let directory = profile.join("unused-local");
        let server_directory = profile.join("server");
        let mock = MockService::start(
            &server_directory,
            vec![
                None,
                Some(json!({"structuredContent":{"result":{"value":"external"}},"isError":false})),
                Some(
                    json!({"structuredContent":{"result":{"records":0,"records_path":"/srv/shared-memory/records.jsonl"}},"isError":false}),
                ),
                Some(
                    json!({"structuredContent":{"result":{"value":"after info"}},"isError":false}),
                ),
                None,
            ],
        );
        let descriptor: Value =
            serde_json::from_slice(&fs::read(server_directory.join(DESCRIPTOR)).unwrap()).unwrap();
        let mut config: crate::agent::store::McpServerConfig = serde_json::from_value(json!({
            "id":"memory", "name":"External memory", "url":format!("{}/memmcp",descriptor["url"].as_str().unwrap()),"token":"test-secret","enabled":true,"trust":true,
        })).unwrap();
        let memory = super::super::Memory::default();
        assert_eq!(
            memory.status(&directory, Some(&config))["status"],
            "disconnected"
        );
        assert!(memory
            .execute_configured(
                &directory,
                Some(&config),
                "memory_put",
                &json!({"key":"key","value":{}})
            )
            .is_err());
        assert_eq!(memory.status(&directory, Some(&config))["status"], "error");
        let start = Instant::now();
        assert!(memory
            .execute_configured(
                &directory,
                Some(&config),
                "memory_get",
                &json!({"key":"key"})
            )
            .is_err());
        assert!(start.elapsed() < Duration::from_millis(100));
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        memory.reconnect();
        assert_eq!(
            memory
                .execute_configured(
                    &directory,
                    Some(&config),
                    "memory_get",
                    &json!({"key":"key"})
                )
                .unwrap()["value"],
            "external"
        );
        assert_eq!(mock.calls.lock().unwrap().len(), 2);
        let methods = mock.methods.lock().unwrap().len();
        let _busy = memory.store.lock().unwrap();
        let start = Instant::now();
        let status = memory.status(&directory, Some(&config));
        assert_eq!(status["status"], "connected");
        assert_eq!(status["url"], config.url.as_deref().unwrap());
        assert!(status["ui_url"]
            .as_str()
            .unwrap()
            .ends_with("/?token=test-secret"));
        assert_eq!(status["managed"], false);
        assert!(start.elapsed() < Duration::from_millis(100));
        assert_eq!(mock.methods.lock().unwrap().len(), methods);
        config.enabled = false;
        assert_eq!(
            memory.status(&directory, Some(&config))["status"],
            "disabled"
        );
        assert!(memory
            .execute_configured(
                &directory,
                Some(&config),
                "memory_get",
                &json!({"key":"key"})
            )
            .is_err());
        assert!(!directory.exists());
        config.enabled = true;
        fs::write(
            profile.join("agent.json"),
            json!({"memory_mcp":config,"memory_directory":"unused-local"}).to_string(),
        )
        .unwrap();
        let store = crate::agent::store::Store::new(&profile);
        let start = Instant::now();
        store.memory_reconnect();
        assert!(start.elapsed() < Duration::from_millis(100));
        store.memory_wait_for_probes();
        assert_eq!(store.memory_status()["status"], "connected");
        assert_eq!(store.memory_status()["directory"], "/srv/shared-memory/");
        assert_eq!(
            mock.calls.lock().unwrap().last().unwrap()["name"],
            "memory_info"
        );
        assert_eq!(
            store
                .memory_tool("memory_get", &json!({"key":"key"}))
                .unwrap()["value"],
            "after info"
        );
        assert_eq!(store.memory_status()["directory"], "/srv/shared-memory/");
        assert!(store
            .memory_tool("memory_get", &json!({"key":"key"}))
            .is_err());
        assert_eq!(store.memory_status()["directory"], "/srv/shared-memory/");
        assert!(!directory.exists());
    }

    #[test]
    fn external_read_timeout_is_bounded_and_a_failed_endpoint_is_cached() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let config: crate::agent::store::McpServerConfig = serde_json::from_value(json!({
            "id":"memory", "name":"Unresponsive memory", "url":format!("http://{}/memmcp",listener.local_addr().unwrap()),"enabled":true,
        })).unwrap();
        let directory =
            std::env::temp_dir().join(format!("unavailable-memory-{}", std::process::id()));
        let memory = super::super::Memory::default();
        let start = Instant::now();
        assert!(memory
            .execute_configured(&directory, Some(&config), "memory_info", &json!({}))
            .is_err());
        assert!(start.elapsed() < Duration::from_secs(5));
        let start = Instant::now();
        assert!(memory
            .execute_configured(&directory, Some(&config), "memory_info", &json!({}))
            .is_err());
        assert!(start.elapsed() < Duration::from_millis(100));
        assert_eq!(memory.status(&directory, Some(&config))["status"], "error");
        assert!(!directory.exists());
    }

    #[test]
    fn descriptor_rejects_non_loopback_and_non_origin_urls() {
        for url in [
            "https://127.0.0.1:42",
            "http://example.test:42",
            "http://localhost:42",
            "http://127.0.0.1:42/memmcp",
            "http://user@127.0.0.1:42",
            "http://127.0.0.1:42?query=1",
            "http://127.0.0.1:42#fragment",
            "http://127.0.0.1:0",
        ] {
            assert!(
                origin(&Descriptor {
                    version: 1,
                    url: url.into(),
                    index_path: PathBuf::new(),
                    token: "secret".into()
                })
                .is_err(),
                "{url}"
            );
        }
        for url in ["http://127.0.0.1:42", "http://[::1]:42"] {
            assert!(origin(&Descriptor {
                version: 1,
                url: url.into(),
                index_path: PathBuf::new(),
                token: "secret".into()
            })
            .is_ok());
        }
    }

    #[test]
    fn runtime_staging_is_content_addressed_complete_and_independent_of_the_install_directory() {
        let profile = std::env::temp_dir().join(format!(
            "runtime-staging-{}-{}",
            std::process::id(),
            crate::control::now_ms()
        ));
        let _cleanup = Cleanup(profile.clone());
        let source = profile.join("installed");
        fs::create_dir_all(source.join("web").join("assets")).unwrap();
        let executable = source.join(if cfg!(windows) {
            "shennong.exe"
        } else {
            "shennong"
        });
        fs::write(&executable, b"executable-v1").unwrap();
        fs::write(source.join("runtime.dll"), b"runtime-library").unwrap();
        fs::write(source.join("web").join("assets").join("app.js"), b"web-v1").unwrap();
        fs::write(source.join("unrelated.txt"), b"not part of bundle").unwrap();
        #[cfg(unix)]
        let source_mode = {
            use std::os::unix::fs::PermissionsExt;
            let (root, files) = bundle_files(&executable).unwrap();
            let hash_before_chmod = bundle_hash(&root, &files).unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o750)).unwrap();
            assert_eq!(bundle_hash(&root, &files).unwrap(), hash_before_chmod);
            fs::metadata(&executable).unwrap().permissions().mode() & 0o777
        };
        let directory = directory(&profile.join("memory")).unwrap();
        let first = stage(&executable, &directory).unwrap();
        assert!(first.starts_with(directory.join(".shennong-runtime")));
        let runtime = first.parent().unwrap();
        assert_eq!(
            fs::read(runtime.join("runtime.dll")).unwrap(),
            b"runtime-library"
        );
        assert_eq!(
            fs::read(runtime.join("web").join("assets").join("app.js")).unwrap(),
            b"web-v1"
        );
        assert!(!runtime.join("unrelated.txt").exists());
        assert_eq!(stage(&executable, &directory).unwrap(), first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&first).unwrap().permissions().mode() & 0o777,
                source_mode
            );
        }
        fs::write(source.join("web").join("assets").join("app.js"), b"web-v2").unwrap();
        let second = stage(&executable, &directory).unwrap();
        assert_ne!(first, second);
        fs::remove_dir_all(&source).unwrap();
        assert_eq!(fs::read(first).unwrap(), b"executable-v1");
        assert_eq!(
            fs::read(
                second
                    .parent()
                    .unwrap()
                    .join("web")
                    .join("assets")
                    .join("app.js")
            )
            .unwrap(),
            b"web-v2"
        );
    }

    #[test]
    fn runtime_staging_supports_embedded_web_without_creating_an_empty_web_directory() {
        let profile = std::env::temp_dir().join(format!(
            "embedded-staging-{}-{}", std::process::id(), crate::control::now_ms()
        ));
        let _cleanup = Cleanup(profile.clone());
        let source = profile.join("installed");
        fs::create_dir_all(&source).unwrap();
        let executable = source.join(if cfg!(windows) { "shennong_rs.exe" } else { "shennong_rs" });
        fs::write(&executable, b"rust-service").unwrap();
        let memory = directory(&profile.join("memory")).unwrap();
        let staged = stage(&executable, &memory).unwrap();
        assert_eq!(fs::read(&staged).unwrap(), b"rust-service");
        assert!(!staged.parent().unwrap().join("web").exists());

        let packaged = source.join(if cfg!(windows) { "shennong.exe" } else { "shennong" });
        fs::write(&packaged, b"rust-service").unwrap();
        assert!(stage(&packaged, &memory).is_err());
        fs::write(source.join("embedded-web.txt"), b"embedded UI").unwrap();
        let staged = stage(&packaged, &memory).unwrap();
        assert!(staged.parent().unwrap().join("embedded-web.txt").is_file());
        assert!(!staged.parent().unwrap().join("web").exists());
    }

    #[cfg(shennong_bundled)]
    #[test]
    fn managed_service_serves_its_web_ui() {
        let profile = std::env::temp_dir().join(format!(
            "managed-ui-{}-{}", std::process::id(), crate::control::now_ms()
        ));
        let _cleanup = Cleanup(profile.clone());
        let memory = directory(&profile.join("memory")).unwrap();
        let service = Service::connect(&memory).unwrap();
        let mut url = url::Url::parse(service.url()).unwrap();
        url.set_path("/ui/");
        let response = ureq::get(url.as_str())
            .set("Authorization", &format!("Bearer {}", service.token))
            .call().unwrap();
        assert!(response.into_string().unwrap().contains("<html"));
    }
}
