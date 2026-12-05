use std::path::Path;
use std::process::Command;

const OUTPUTS: &[&str] = &[
    "sidebar.html",
    "sidebar.js",
    "mcp.js",
    "file-markdown.js",
    "style.css",
];

pub fn build(src: &Path, out: &Path, skip: bool) -> Result<(), String> {
    build_with(src, out, skip, |args| {
        let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
        let command = format!("npm {}", args.join(" "));
        let output = Command::new(npm)
            .args(args)
            .current_dir(src)
            .output()
            .map_err(|error| format!("Cannot run `{command}` in {}: {error}", src.display()))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "`{command}` failed in {} ({}):\n{}\n{}",
                src.display(),
                output.status,
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            ))
        }
    })
}

fn build_with(
    src: &Path,
    out: &Path,
    skip: bool,
    mut run: impl FnMut(&[&str]) -> Result<(), String>,
) -> Result<(), String> {
    let stamp = src.join("node_modules").join(".river-ui-build");
    let mut rebuilt = false;
    if !skip && src.join("package.json").is_file() {
        // Regenerate bundles previously accepted by the warning-only build path.
        let built = OUTPUTS
            .iter()
            .map(|name| out.join(name))
            .chain(std::iter::once(stamp.clone()))
            .map(|path| std::fs::metadata(path).and_then(|meta| meta.modified()))
            .collect::<Result<Vec<_>, _>>()
            .ok()
            .and_then(|times| times.into_iter().min());
        let inputs = [
            "src",
            "sidebar.html",
            "package.json",
            "package-lock.json",
            "vite.config.ts",
            "tsconfig.json",
        ];
        let current = built.is_some_and(|built| {
            inputs
                .iter()
                .all(|name| !input_changed(&src.join(name), built))
        });
        if !current {
            let installed = std::fs::metadata(src.join("node_modules").join(".package-lock.json"))
                .and_then(|meta| meta.modified());
            let dependencies_current = installed.is_ok_and(|installed| {
                ["package.json", "package-lock.json"]
                    .iter()
                    .all(|name| !input_changed(&src.join(name), installed))
            });
            if !dependencies_current {
                run(&["ci", "--no-audit", "--no-fund"])?;
            }
            run(&["run", "build"])?;
            rebuilt = true;
        }
    }
    let missing: Vec<_> = OUTPUTS
        .iter()
        .filter(|name| !out.join(name).is_file())
        .copied()
        .collect();
    if missing.is_empty() {
        if rebuilt {
            std::fs::write(&stamp, "1\n")
                .map_err(|error| format!("Cannot record the successful UI build: {error}"))?;
        }
        Ok(())
    } else {
        Err(format!("The bundled UI is incomplete in {}: missing {}. Run `npm ci` and `npm run build` in {} before building River.",
            out.display(), missing.join(", "), src.display()))
    }
}

fn input_changed(path: &Path, built: std::time::SystemTime) -> bool {
    let Ok(meta) = path.metadata() else {
        return true;
    };
    if meta.modified().map_or(true, |modified| modified > built) {
        return true;
    }
    if meta.is_dir() {
        let Ok(mut entries) = std::fs::read_dir(path) else {
            return true;
        };
        return entries
            .any(|entry| entry.map_or(true, |entry| input_changed(&entry.path(), built)));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("source");
        let out = dir.path().join("output");
        std::fs::create_dir_all(src.join("node_modules")).unwrap();
        std::fs::create_dir(&out).unwrap();
        std::fs::write(src.join("package.json"), "{}").unwrap();
        std::fs::write(src.join("package-lock.json"), "{}").unwrap();
        std::fs::write(src.join("node_modules").join(".package-lock.json"), "{}").unwrap();
        for name in OUTPUTS {
            std::fs::write(out.join(name), "prebuilt").unwrap();
        }
        (dir, src, out)
    }

    #[test]
    fn failed_build_rejects_existing_output_and_preserves_diagnostics() {
        let (_dir, src, out) = fixture();
        let error = build_with(&src, &out, false, |args| {
            assert_eq!(args, ["run", "build"]);
            Err("npm run build failed: fixture compiler diagnostic".into())
        })
        .unwrap_err();
        assert!(error.contains("fixture compiler diagnostic"));
        assert!(out.join("sidebar.html").is_file());
    }

    #[test]
    fn skipped_build_requires_file_viewer_bundle() {
        let (_dir, src, out) = fixture();
        std::fs::remove_file(out.join("file-markdown.js")).unwrap();
        let error = build(&src, &out, true).unwrap_err();
        assert!(error.contains("file-markdown.js"));
        assert!(error.contains("npm run build"));
    }

    #[test]
    fn complete_prebuilt_output_can_be_used_offline() {
        let (_dir, src, out) = fixture();
        build_with(&src, &out, true, |_| panic!("must not invoke npm")).unwrap();
    }

    #[test]
    fn successful_command_must_produce_required_assets() {
        let (_dir, src, out) = fixture();
        std::fs::remove_file(out.join("mcp.js")).unwrap();
        let error = build_with(&src, &out, false, |_| Ok(())).unwrap_err();
        assert!(error.contains("mcp.js"));
    }

    #[test]
    fn existing_node_modules_without_an_install_lock_are_restored() {
        let (_dir, src, out) = fixture();
        std::fs::remove_file(src.join("node_modules").join(".package-lock.json")).unwrap();
        let mut commands = Vec::new();
        build_with(&src, &out, false, |args| {
            commands.push(args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
            Ok(())
        })
        .unwrap();
        assert_eq!(
            commands,
            [vec!["ci", "--no-audit", "--no-fund"], vec!["run", "build"]]
        );
    }

    #[test]
    fn changed_dependency_lock_is_restored_before_building() {
        let (_dir, src, out) = fixture();
        std::fs::File::options()
            .write(true)
            .open(src.join("package-lock.json"))
            .unwrap()
            .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(2))
            .unwrap();
        let mut commands = Vec::new();
        build_with(&src, &out, false, |args| {
            commands.push(args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
            Ok(())
        })
        .unwrap();
        assert_eq!(
            commands,
            [vec!["ci", "--no-audit", "--no-fund"], vec!["run", "build"]]
        );
    }

    #[test]
    fn existing_bundles_are_rebuilt_once_under_the_strict_build_rules() {
        let (_dir, src, out) = fixture();
        std::fs::create_dir(src.join("src")).unwrap();
        for name in ["sidebar.html", "vite.config.ts", "tsconfig.json"] {
            std::fs::write(src.join(name), "source").unwrap();
        }
        for name in OUTPUTS {
            std::fs::File::options()
                .write(true)
                .open(out.join(name))
                .unwrap()
                .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(2))
                .unwrap();
        }
        let mut commands = Vec::new();
        build_with(&src, &out, false, |args| {
            commands.push(args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
            Ok(())
        })
        .unwrap();
        assert_eq!(commands, [vec!["run", "build"]]);
        assert!(src.join("node_modules").join(".river-ui-build").is_file());
        build_with(&src, &out, false, |_| {
            panic!("the current bundle should be reused")
        })
        .unwrap();
    }
}
