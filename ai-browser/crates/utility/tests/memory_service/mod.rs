//! Own the test service's child handle; never terminate a discovered service.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

pub struct MemoryService(Child);

impl MemoryService {
    pub fn start(directory: &Path) -> Self {
        fs::create_dir_all(directory).unwrap();
        let directory = directory.canonicalize().unwrap();
        let executable = std::env::var_os("SHENNONG_EXECUTABLE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                std::path::PathBuf::from(env!("SHENNONG_BUNDLE_DIR")).join(if cfg!(windows) {
                    "shennong.exe"
                } else {
                    "shennong"
                })
            });
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).unwrap();
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut command = Command::new(executable);
        command
            .arg("--index")
            .arg(directory.join("memory.idx"))
            .args(["--listen", "127.0.0.1", "--port", "0", "--service-file"])
            .arg(directory.join("shennong-service.json"))
            .arg("--token")
            .arg(&token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut service = Self(command.spawn().expect("start test Shennong service"));
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Ok(bytes) = fs::read(directory.join("shennong-service.json")) {
                if let Ok(descriptor) = serde_json::from_slice::<Value>(&bytes) {
                    if descriptor["token"] == token {
                        if let Some(url) = descriptor["url"].as_str() {
                            if ureq::get(&format!("{url}/v1/health/ready"))
                                .set("Authorization", &format!("Bearer {token}"))
                                .timeout(Duration::from_secs(1))
                                .call()
                                .is_ok()
                            {
                                return service;
                            }
                        }
                    }
                }
            }
            assert!(
                service.0.try_wait().unwrap().is_none(),
                "test service exited before readiness"
            );
            assert!(
                Instant::now() < deadline,
                "test service did not become ready"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for MemoryService {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
