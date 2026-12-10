use std::path::PathBuf;
use std::process::Command;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let workspace = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?).join("../..");
    let source = workspace.join("../../MoonShot");
    for path in [
        "CMakeLists.txt",
        "cmake",
        "Service",
        "Extension/Memory",
        "IndexAccess",
        "Executor",
        "Tokenizer",
        "Utils",
        "Embeddings",
        "Configuration",
    ] {
        println!("cargo:rerun-if-changed={}", source.join(path).display());
    }
    for name in [
        "SHENNONG_EXECUTABLE",
        "VCPKG_ROOT",
        "CMAKE_TOOLCHAIN_FILE",
        "CMAKE",
        "CARGO_BUILD_TARGET",
        "CC",
        "CXX",
        "CMAKE_PREFIX_PATH",
    ] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    if let Some(executable) =
        std::env::var_os("SHENNONG_EXECUTABLE").filter(|path| !path.is_empty())
    {
        let executable = PathBuf::from(executable);
        println!("cargo:rerun-if-changed={}", executable.display());
        let directory = executable
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        println!("cargo:rerun-if-changed={}", directory.join("web").display());
        for entry in std::fs::read_dir(directory)? {
            let path = entry?.path();
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase();
            if name.ends_with(".dll")
                || name.ends_with(".dylib")
                || name.ends_with(".so")
                || name.contains(".so.")
            {
                println!("cargo:rerun-if-changed={}", path.display());
            }
        }
    }
    println!(
        "cargo:rerun-if-changed={}",
        workspace.join("tools/build-shennong.mjs").display()
    );
    let output = PathBuf::from(std::env::var("OUT_DIR")?);
    let profile = output
        .ancestors()
        .find(|path| path.file_name().is_some_and(|name| name == "build"))
        .and_then(|path| path.parent())
        .ok_or("Cargo profile output directory is missing")?;
    let bundle = profile.join("shennong");
    println!("cargo:rustc-env=SHENNONG_BUNDLE_DIR={}", bundle.display());
    let status = Command::new("node")
        .arg(workspace.join("tools/build-shennong.mjs"))
        .arg("--target")
        .arg(std::env::var("TARGET")?)
        .arg("--host")
        .arg(std::env::var("HOST")?)
        .arg("--profile")
        .arg(std::env::var("PROFILE")?)
        .arg("--destination")
        .arg(bundle)
        .status()
        .map_err(|error| {
            format!("Node.js is required to build the bundled Shennong service: {error}")
        })?;
    if !status.success() {
        return Err("Shennong service build failed".into());
    }
    Ok(())
}
