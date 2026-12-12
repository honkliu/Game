use std::path::PathBuf;
use std::process::Command;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rustc-check-cfg=cfg(shennong_bundled)");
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
        "RIVER_MEMORY_BUNDLE",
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
        for entry in std::fs::read_dir(directory).into_iter().flatten().flatten() {
            let path = entry.path();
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
    let mode = std::env::var("RIVER_MEMORY_BUNDLE").unwrap_or_else(|_| "auto".into());
    if !matches!(mode.as_str(), "auto" | "required" | "off") {
        return Err("RIVER_MEMORY_BUNDLE must be auto, required, or off".into());
    }
    let result = if mode == "off" {
        Err("disabled by RIVER_MEMORY_BUNDLE=off".to_owned())
    } else {
        Command::new("node")
            .arg(workspace.join("tools/build-shennong.mjs"))
            .arg("--target")
            .arg(std::env::var("TARGET")?)
            .arg("--host")
            .arg(std::env::var("HOST")?)
            .arg("--profile")
            .arg(std::env::var("PROFILE")?)
            .arg("--destination")
            .arg(&bundle)
            .output()
            .map_err(|error| format!("could not run Node.js: {error}"))
            .and_then(|output| {
                if output.status.success() {
                    Ok(())
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    let detail = stderr
                        .lines()
                        .find(|line| line.contains("error:") || line.starts_with("Error:"))
                        .or_else(|| stderr.lines().find(|line| !line.trim().is_empty()))
                        .unwrap_or("unknown error");
                    Err(format!("Shennong build failed: {detail}"))
                }
            })
    };
    if let Err(error) = result {
        if mode == "required" {
            return Err(error.into());
        }
        println!("cargo:warning=Bundled River memory unavailable ({error}); building without it");
        if let Err(error) = empty_bundle(&bundle) {
            println!("cargo:warning=Could not clear the unused memory staging directory: {error}");
        }
        if std::env::var("PROFILE")? == "release" {
            if let Err(error) = empty_bundle(&workspace.join("target/shennong")) {
                println!(
                    "cargo:warning=Could not clear the unused memory packaging directory: {error}"
                );
            }
        }
        println!("cargo:rustc-env=RIVER_MEMORY_BUNDLED=0");
    } else {
        let _ = std::fs::remove_file(bundle.join("memory-unavailable.txt"));
        if std::env::var("PROFILE")? == "release" {
            let _ = std::fs::remove_file(workspace.join("target/shennong/memory-unavailable.txt"));
        }
        println!("cargo:rustc-cfg=shennong_bundled");
        println!("cargo:rustc-env=RIVER_MEMORY_BUNDLED=1");
    }
    Ok(())
}

fn empty_bundle(directory: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    if directory.file_name().is_none_or(|name| name != "shennong") {
        return Err("refusing to clear a non-Shennong staging directory".into());
    }
    if let Some(source) = std::env::var_os("SHENNONG_EXECUTABLE") {
        let source = PathBuf::from(source);
        let parent = source
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        if let (Ok(source), Ok(staged)) = (parent.canonicalize(), directory.canonicalize()) {
            if source.starts_with(staged) {
                std::fs::create_dir_all(directory)?;
                std::fs::write(
                    directory.join("memory-unavailable.txt"),
                    "River was built without bundled memory.\n",
                )?;
                return Ok(());
            }
        }
    }
    if directory.exists() {
        std::fs::remove_dir_all(directory)?;
    }
    std::fs::create_dir_all(directory)?;
    std::fs::write(
        directory.join("memory-unavailable.txt"),
        "River was built without bundled memory.\n",
    )?;
    Ok(())
}
