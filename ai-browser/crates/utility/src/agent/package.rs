//! Read-only, package-relative access to a skill's supporting files.

use std::fs;
use std::io::Read;
use std::path::{Component, Path};

use serde_json::{json, Value};

use super::store::Store;

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 200;

pub fn resource(store: &Store, args: &Value) -> Result<Value, String> {
    let skill = store
        .skill(args["skill_id"].as_str().ok_or("skill_id is required")?)
        .filter(|s| s.mode != "off")
        .ok_or("no enabled skill with that id")?;
    let root = skill
        .directory
        .ok_or("this built-in skill has no package files")?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let relative = args["path"].as_str().unwrap_or("").replace('\\', "/");
    let relative = Path::new(&relative);
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
        || relative.to_string_lossy().contains(':')
    {
        return Err("use a package-relative path without . or .. components".into());
    }

    let target = root
        .join(relative)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !target.starts_with(&root) {
        return Err("the resource is outside this skill package".into());
    }
    match args["operation"].as_str().unwrap_or("list") {
        "list" => {
            let mut entries = Vec::new();
            for entry in fs::read_dir(&target).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let Ok(resolved) = entry.path().canonicalize() else {
                    continue;
                };
                if !resolved.starts_with(&root) {
                    continue;
                }
                let metadata = resolved.metadata().map_err(|e| e.to_string())?;
                entries.push(json!({
                    "path": relative.join(entry.file_name()), "directory": metadata.is_dir(),
                    "bytes": metadata.len(),
                }));
                if entries.len() > MAX_ENTRIES {
                    break;
                }
            }
            let truncated = entries.len() > MAX_ENTRIES;
            entries.truncate(MAX_ENTRIES);
            entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
            Ok(
                json!({ "skill_id": skill.id, "path": relative, "absolute_path": target, "entries": entries, "truncated": truncated }),
            )
        }
        "read" => {
            let file = fs::File::open(&target).map_err(|e| e.to_string())?;
            let metadata = file.metadata().map_err(|e| e.to_string())?;
            if !metadata.is_file() {
                return Err("the resource is not a file".into());
            }
            if metadata.len() > MAX_FILE_BYTES {
                return Err(
                    "resource exceeds the 8 MiB read limit; open it with a file tool instead"
                        .into(),
                );
            }
            let mut bytes = Vec::new();
            file.take(MAX_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() as u64 > MAX_FILE_BYTES {
                return Err("resource exceeds the 8 MiB read limit".into());
            }
            let Ok(text) = String::from_utf8(bytes) else {
                return Ok(
                    json!({ "skill_id": skill.id, "path": relative, "absolute_path": target,
                    "binary": true, "bytes": metadata.len(), "hint": "Use an existing file tool to open this asset; it is not UTF-8 text." }),
                );
            };
            let offset = args["offset"].as_u64().unwrap_or(0) as usize;
            let length = (args["length"].as_u64().unwrap_or(16_000) as usize).clamp(1, 65_536);
            let total = text.chars().count();
            let text: String = text.chars().skip(offset).take(length).collect();
            let returned = text.chars().count();
            let next = offset.saturating_add(returned);
            Ok(
                json!({ "skill_id": skill.id, "path": relative, "absolute_path": target,
                "text": text, "offset": offset, "returned": returned, "total_chars": total,
                "next_offset": (next < total).then_some(next) }),
            )
        }
        _ => Err("operation must be list or read".into()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn lists_nested_resources_reads_unicode_and_rejects_escaping_paths() {
        let dir = std::env::temp_dir().join(format!(
            "skill-package-{}-{}",
            std::process::id(),
            crate::control::now_ms()
        ));
        let store = Store::new(&dir);
        store
            .save_skill(
                "review",
                "Review",
                "Review documents",
                &[],
                "auto",
                "Read the checklist.",
            )
            .unwrap();
        let package = dir.join("skills").join("review");
        fs::create_dir(package.join("references")).unwrap();
        fs::write(
            package.join("references").join("check list.md"),
            "A\u{1f4d6}\u{4e2d}Z",
        )
        .unwrap();
        fs::write(package.join("asset.bin"), [0xff, 0x00]).unwrap();
        fs::write(dir.join("outside.txt"), "not a skill resource").unwrap();
        let list = resource(&store, &json!({"skill_id":"review"})).unwrap();
        assert!(list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == "references" && e["directory"] == true));
        let read = resource(&store, &json!({"skill_id":"review","operation":"read","path":"references\\check list.md","offset":1,"length":2})).unwrap();
        assert_eq!(read["text"], "\u{1f4d6}\u{4e2d}");
        assert_eq!(read["next_offset"], 3);
        assert!(Path::new(read["absolute_path"].as_str().unwrap()).is_file());
        assert_eq!(
            resource(
                &store,
                &json!({"skill_id":"review","operation":"read","path":"asset.bin"})
            )
            .unwrap()["binary"],
            true
        );
        for path in [
            "..\\..\\outside.txt",
            "../../outside.txt",
            "C:\\outside.txt",
            "\\\\server\\file",
            "/outside.txt",
        ] {
            assert!(
                resource(
                    &store,
                    &json!({"skill_id":"review","operation":"read","path":path})
                )
                .is_err(),
                "{path}"
            );
        }
        let mut config = store.config();
        config.skill_modes.insert("review".into(), "off".into());
        store.save_config(&config).unwrap();
        assert!(resource(&store, &json!({"skill_id":"review"})).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn package_links_cannot_escape_the_package() {
        let dir = std::env::temp_dir().join(format!(
            "skill-link-{}-{}",
            std::process::id(),
            crate::control::now_ms()
        ));
        let store = Store::new(&dir);
        store
            .save_skill("review", "Review", "Review", &[], "auto", "Instructions.")
            .unwrap();
        let outside = dir.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "outside").unwrap();
        let link = dir.join("skills").join("review").join("linked");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside, &link);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link);
        if linked.is_ok() {
            assert!(resource(
                &store,
                &json!({"skill_id":"review","operation":"read","path":"linked/secret.txt"})
            )
            .unwrap_err()
            .contains("outside"));
            assert!(
                !resource(&store, &json!({"skill_id":"review"})).unwrap()["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["path"] == "linked")
            );
            #[cfg(windows)]
            fs::remove_dir(link).unwrap();
            #[cfg(unix)]
            fs::remove_file(link).unwrap();
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
