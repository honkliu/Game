//! Local filesystem access shared by the native explorer and MCP.
//!
//! Local paths use the operating system's permissions. HTML and SVG are always
//! returned as text.

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, Metadata};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use url::Url;

const MAX_IMAGE: u64 = 32 * 1024 * 1024;

#[derive(Default)]
pub struct FileService;

impl FileService {
    pub fn roots(&self) -> Value {
        json!({"places": places()})
    }

    pub fn resolve(&self, path: &str) -> Result<PathBuf, String> {
        canonical(path)
    }

    pub fn copy_plan(
        &self,
        sources: &[String],
        destination: &str,
    ) -> Result<(Vec<String>, String), String> {
        if sources.is_empty() {
            return Err("The clipboard does not contain files or folders".into());
        }
        let destination = self.resolve(destination)?;
        if !destination.is_dir() {
            return Err("The paste destination must be a directory".into());
        }
        let mut paths = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for source in sources {
            let source = self.resolve(source)?;
            if source.is_dir() && destination.starts_with(&source) {
                return Err(
                    "A folder cannot be copied into itself or one of its subfolders".into(),
                );
            }
            let path = path_string(&source);
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
        Ok((paths, path_string(&destination)))
    }

    pub fn execute(&self, operation: &str, args: &Value) -> Result<Value, String> {
        match operation {
            "roots" => Ok(self.roots()),
            "list" => self.list(args),
            "stat" => entry(&self.resolve(required_path(args)?)?),
            "read" => self.read(args),
            "write" => self.write(args),
            "create" => self.create(args),
            _ => Err(format!("Unsupported filesystem operation: {operation}")),
        }
    }

    fn create(&self, args: &Value) -> Result<Value, String> {
        let parent = self.resolve(required_path(args)?)?;
        if !parent.is_dir() {
            return Err("The parent path must be a directory".into());
        }
        let name = string(args, "name")?.ok_or("name is required")?;
        if name.is_empty() || matches!(name, "." | "..") || name.contains(['/', '\\', '\0']) {
            return Err("name must be a single file or folder name".into());
        }
        #[cfg(windows)]
        if name.ends_with(['.', ' ']) || name.chars().any(|c| c < ' ' || "<>:\"|?*".contains(c)) {
            return Err("The name contains characters Windows does not allow".into());
        }
        let path = parent.join(name);
        validate_path(&path_string(&path))?;
        let result = match string(args, "kind")?.ok_or("kind is required")? {
            "file" => File::options()
                .write(true)
                .create_new(true)
                .open(&path)
                .map(|_| ()),
            "directory" => fs::create_dir(&path),
            _ => return Err("kind must be file or directory".into()),
        };
        result.map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "A file or folder with that name already exists".to_string()
            } else {
                error.to_string()
            }
        })?;
        entry(&path)
    }

    fn list(&self, args: &Value) -> Result<Value, String> {
        let path = self.resolve(required_path(args)?)?;
        let offset = number(args, "offset", 0)?;
        let limit = number(args, "limit", 200)?.clamp(1, 500);
        let sort = string(args, "sort")?.unwrap_or("name");
        if !matches!(sort, "name" | "size" | "modified" | "type") {
            return Err("sort must be name, size, modified, or type".into());
        }
        let descending = boolean(args, "descending", false)?;
        let hidden = boolean(args, "hidden", false)?;
        let query = string(args, "query")?.unwrap_or("").to_lowercase();
        let mut entries = Vec::new();
        for item in fs::read_dir(&path).map_err(|e| e.to_string())? {
            let Ok(item) = item else { continue };
            let name = item.file_name().to_string_lossy().into_owned();
            if !name.to_lowercase().contains(&query) {
                continue;
            }
            let Ok(resolved) = self.resolve(&path_string(&item.path())) else {
                continue;
            };
            let Ok(metadata) = fs::metadata(&resolved) else {
                continue;
            };
            if !hidden && is_hidden(&name, &metadata) {
                continue;
            }
            let mut value = metadata_entry(&resolved, &metadata);
            value["name"] = Value::String(name);
            entries.push(value);
        }
        entries.sort_by(|a, b| {
            let directory_order = (a["kind"] != "directory").cmp(&(b["kind"] != "directory"));
            let primary = match sort {
                "size" => a["size"].as_u64().cmp(&b["size"].as_u64()),
                "modified" => a["modified_ms"].as_u64().cmp(&b["modified_ms"].as_u64()),
                "type" => a["kind"]
                    .as_str()
                    .cmp(&b["kind"].as_str())
                    .then_with(|| a["extension"].as_str().cmp(&b["extension"].as_str())),
                _ => a["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .cmp(&b["name"].as_str().unwrap_or("").to_lowercase()),
            };
            directory_order
                .then_with(|| {
                    if descending {
                        primary.reverse()
                    } else {
                        primary
                    }
                })
                .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
                .then_with(|| a["path"].as_str().cmp(&b["path"].as_str()))
        });
        let total = entries.len() as u64;
        let page: Vec<_> = entries
            .into_iter()
            .skip(offset.min(total) as usize)
            .take(limit as usize)
            .collect();
        let end = offset.saturating_add(page.len() as u64);
        let next_offset = (end < total).then_some(end);
        let parent = path.parent().map(path_string);
        let mut breadcrumbs = Vec::new();
        for ancestor in path.ancestors() {
            breadcrumbs.push(json!({"name": path_name(ancestor), "path": path_string(ancestor)}));
        }
        breadcrumbs.reverse();
        Ok(
            json!({"path": path_string(&path), "parent": parent, "entries": page,
            "total": total, "offset": offset, "limit": limit, "next_offset": next_offset,
            "breadcrumbs": breadcrumbs}),
        )
    }

    fn read(&self, args: &Value) -> Result<Value, String> {
        let path = self.resolve(required_path(args)?)?;
        if !fs::metadata(&path).map_err(|e| e.to_string())?.is_file() {
            return Err("Only regular files can be read".into());
        }
        if !matches!(viewer(&path), Some("text" | "image")) {
            return Err("Reading this file type is unsupported".into());
        }
        let mut file = File::open(&path).map_err(|e| e.to_string())?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err("Only regular files can be read".into());
        }
        let size = metadata.len();
        let version = file_version(&metadata);
        if args
            .get("file_version")
            .is_some_and(|expected| expected.as_str() != Some(&version))
        {
            return Err("The file changed while loading; reload it before editing".into());
        }
        match viewer(&path) {
            Some("image") => {
                if size > MAX_IMAGE {
                    return Err("Image exceeds the 32 MiB limit".into());
                }
                let mut bytes = Vec::new();
                file.take(MAX_IMAGE + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|e| e.to_string())?;
                if bytes.len() as u64 > MAX_IMAGE {
                    return Err("Image exceeds the 32 MiB limit".into());
                }
                let mime = image_mime(&extension(&path)).ok_or("Unsupported image type")?;
                Ok(
                    json!({"path": path_string(&path), "kind": "image", "mime_type": mime,
                    "data_url": format!("data:{mime};base64,{}", base64(&bytes)), "size": bytes.len()}),
                )
            }
            Some("text") => {
                let offset = number(args, "offset", 0)?;
                let limit = number(args, "limit", 64 * 1024)?.clamp(1, 1024 * 1024) as usize;
                if offset > size {
                    return Err("offset exceeds file size".into());
                }
                file.seek(SeekFrom::Start(offset))
                    .map_err(|e| e.to_string())?;
                let mut bytes = Vec::new();
                (&mut file)
                    .take(limit as u64 + 4)
                    .read_to_end(&mut bytes)
                    .map_err(|e| e.to_string())?;
                if offset == 0
                    && (bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]))
                {
                    return Err("UTF-16 is unsupported; convert this file to UTF-8".into());
                }
                let bom = if offset == 0 && bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
                    3
                } else {
                    0
                };
                let content = &bytes[bom..];
                if content.contains(&0) {
                    return Err("Binary NUL bytes are not supported as text".into());
                }
                let text = match std::str::from_utf8(content) {
                    Ok(text) => text,
                    Err(error)
                        if error.error_len().is_none() && offset + (bytes.len() as u64) < size =>
                    {
                        std::str::from_utf8(&content[..error.valid_up_to()])
                            .map_err(|e| e.to_string())?
                    }
                    Err(_) => {
                        return Err(
                            "File must be UTF-8 and offset must be a UTF-8 character boundary"
                                .into(),
                        )
                    }
                };
                let mut end = limit.min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                if end == 0 && !content.is_empty() {
                    return Err("limit is too small for the next UTF-8 character".into());
                }
                let next = offset + bom as u64 + end as u64;
                let revision = if next >= size {
                    Some(file_revision(&mut file)?)
                } else {
                    None
                };
                if file_version(&file.metadata().map_err(|e| e.to_string())?) != version {
                    return Err("The file changed while loading; reload it before editing".into());
                }
                Ok(
                    json!({"path": path_string(&path), "kind": "text", "text": &text[..end],
                    "offset": offset, "next_offset": (next < size).then_some(next),
                    "truncated": next < size, "size": size, "encoding": "utf-8",
                    "file_version": version, "revision": revision}),
                )
            }
            _ => Err("Reading this file type is unsupported".into()),
        }
    }

    fn write(&self, args: &Value) -> Result<Value, String> {
        // Keep River's concurrent file jobs from passing the same revision check together.
        static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _writing = WRITES.lock().map_err(|_| "File saving is unavailable")?;
        let path = self.resolve(required_path(args)?)?;
        let revision = string(args, "revision")?
            .ok_or("revision is required; read the complete file first")?;
        let expected = string(args, "expected")?.ok_or("expected is required")?;
        let replacement = string(args, "replacement")?.ok_or("replacement is required")?;
        if replacement.contains('\0') {
            return Err("Text cannot contain NUL bytes".into());
        }
        let mut original = File::open(&path).map_err(|e| e.to_string())?;
        let metadata = original.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.permissions().readonly() {
            return Err("Only writable regular text files can be saved".into());
        }
        let mut bytes = Vec::new();
        original
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if format!("{:x}", Sha256::digest(&bytes)) != revision {
            return Err("The file changed on disk; your edits were not saved. Reload and merge the changes.".into());
        }
        let bom = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            3
        } else {
            0
        };
        let text =
            std::str::from_utf8(&bytes[bom..]).map_err(|_| "Only UTF-8 text files can be saved")?;
        if text.contains('\0') {
            return Err("Binary files cannot be saved as text".into());
        }
        let start = normalized_offset(text, number(args, "start", u64::MAX)?)?;
        let end = normalized_offset(text, number(args, "end", u64::MAX)?)?;
        if start > end || normalize_newlines(&text[start..end]) != expected {
            return Err("The selected source range does not match; the file was not saved".into());
        }
        let newline = text
            .find(['\r', '\n'])
            .map(|index| {
                if text[index..].starts_with("\r\n") {
                    "\r\n"
                } else if text[index..].starts_with('\r') {
                    "\r"
                } else {
                    "\n"
                }
            })
            .unwrap_or("\n");
        let replacement = normalize_newlines(replacement).replace('\n', newline);
        let parent = path.parent().ok_or("The file has no parent directory")?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        temporary
            .write_all(&bytes[..bom + start])
            .and_then(|_| temporary.write_all(replacement.as_bytes()))
            .and_then(|_| temporary.write_all(&bytes[bom + end..]))
            .map_err(|e| e.to_string())?;
        temporary
            .as_file()
            .set_permissions(metadata.permissions())
            .map_err(|e| e.to_string())?;
        temporary.as_file().sync_all().map_err(|e| e.to_string())?;
        let saved_revision = file_revision(temporary.as_file_mut())?;
        // Check again after preparing the replacement, not just before a potentially long write.
        if file_revision(&mut File::open(&path).map_err(|e| e.to_string())?)? != revision {
            return Err("The file changed on disk during save; your edits were not saved".into());
        }
        drop(original);
        let temporary = temporary.into_temp_path();
        #[cfg(windows)]
        crate::sys::replace_file(&path, &temporary)?;
        #[cfg(not(windows))]
        fs::rename(&temporary, &path).map_err(|e| e.to_string())?;
        let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
        Ok(
            json!({"path": path_string(&path), "saved": true, "revision": saved_revision,
            "file_version": file_version(&metadata), "size": metadata.len()}),
        )
    }
}

fn file_version(metadata: &Metadata) -> String {
    format!(
        "{}:{}",
        metadata.len(),
        metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_nanos())
            .unwrap_or_default()
    )
}

fn file_revision(file: &mut File) -> Result<String, String> {
    file.rewind().map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let read = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

// Textarea ranges use UTF-16 offsets after the browser normalizes line endings.
fn normalized_offset(text: &str, target: u64) -> Result<usize, String> {
    let mut offset = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((index, character)) = chars.next() {
        if offset == target {
            return Ok(index);
        }
        if character == '\r' && chars.peek().is_some_and(|(_, next)| *next == '\n') {
            chars.next();
        }
        offset += character.len_utf16() as u64;
        if offset > target {
            return Err("Invalid text range: offset splits a Unicode character".into());
        }
    }
    if offset == target {
        Ok(text.len())
    } else {
        Err("Text range exceeds the complete document".into())
    }
}

pub fn entry(path: &Path) -> Result<Value, String> {
    let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
    Ok(metadata_entry(path, &metadata))
}

pub fn viewer(path: &Path) -> Option<&'static str> {
    let ext = extension(path);
    if image_mime(&ext).is_some() {
        return Some("image");
    }
    if ext == "pdf" {
        return Some("pdf");
    }
    if ext.is_empty()
        || matches!(
            ext.as_str(),
            "txt"
                | "md"
                | "markdown"
                | "json"
                | "jsonl"
                | "log"
                | "csv"
                | "tsv"
                | "xml"
                | "yaml"
                | "yml"
                | "toml"
                | "ini"
                | "cfg"
                | "conf"
                | "rs"
                | "js"
                | "mjs"
                | "cjs"
                | "ts"
                | "tsx"
                | "jsx"
                | "css"
                | "html"
                | "htm"
                | "svg"
                | "py"
                | "sh"
                | "ps1"
                | "bat"
                | "c"
                | "cpp"
                | "h"
                | "hpp"
                | "go"
                | "java"
                | "sql"
                | "lock"
                | "gitignore"
        )
    {
        Some("text")
    } else {
        None
    }
}

pub fn page_url(path: Option<&str>) -> String {
    match path {
        Some(path) => format!(
            "native://files?path={}",
            utf8_percent_encode(path, NON_ALPHANUMERIC)
        ),
        None => "native://files".into(),
    }
}

pub fn page_path(value: &str) -> Option<Option<String>> {
    let bytes = value.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if byte.is_ascii_control()
            || (*byte == b'%'
                && !(bytes.get(index + 1)?.is_ascii_hexdigit()
                    && bytes.get(index + 2)?.is_ascii_hexdigit()))
        {
            return None;
        }
    }
    let url = Url::parse(value).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let matches = match (url.scheme(), url.host_str(), url.path()) {
        ("native", Some("files"), "") => true,
        ("asset", Some("shell"), "/pages/files.html") => true,
        ("http" | "https", Some("asset.shell"), "/pages/files.html") => true,
        _ => false,
    };
    if !matches {
        return None;
    }
    // URL parsing normalizes dot segments; do not let an unrelated route alias this page.
    let original_route = value.split(['?', '#']).next()?;
    let expected = match url.scheme() {
        "native" => "native://files",
        "asset" => "asset://shell/pages/files.html",
        "http" => "http://asset.shell/pages/files.html",
        "https" => "https://asset.shell/pages/files.html",
        _ => return None,
    };
    if original_route != expected {
        return None;
    }
    percent_encoding::percent_decode_str(url.query().unwrap_or(""))
        .decode_utf8()
        .ok()?;
    let mut path = None;
    for (key, value) in url.query_pairs() {
        if key == "path" {
            if path.is_some() || value.contains('\0') {
                return None;
            }
            path = Some(value.into_owned());
        }
    }
    Some(path)
}

fn canonical(path: &str) -> Result<PathBuf, String> {
    validate_path(path)?;
    let path = fs::canonicalize(path).map_err(|e| e.to_string())?;
    validate_path(&path_string(&path))?;
    Ok(path)
}

fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.contains('\0') {
        return Err("Empty paths and NUL bytes are forbidden".into());
    }
    #[cfg(windows)]
    {
        let normalized = path.replace('/', "\\");
        let lower = normalized.to_ascii_lowercase();
        if lower.starts_with("\\\\?\\")
            || lower.starts_with("\\\\.\\")
            || lower.starts_with("\\??\\")
            || lower.starts_with("\\\\??\\")
            || lower.starts_with("\\device\\")
        {
            return Err("Windows device paths are forbidden".into());
        }
        for (index, component) in normalized.split('\\').enumerate() {
            if component.contains(':')
                && !(index == 0
                    && component.len() == 2
                    && component.as_bytes()[0].is_ascii_alphabetic()
                    && component.ends_with(':'))
            {
                return Err("NTFS alternate data streams are forbidden".into());
            }
            let name = component
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end_matches(' ')
                .to_ascii_uppercase();
            let reserved = matches!(
                name.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            ) || ["COM", "LPT"].iter().any(|prefix| {
                name.strip_prefix(prefix).is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
            if reserved {
                return Err("Windows device names are forbidden".into());
            }
        }
    }
    Ok(())
}

fn path_string(path: &Path) -> String {
    let value = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(unc) = value.strip_prefix("\\\\?\\UNC\\") {
            return format!("\\\\{unc}");
        }
        if let Some(local) = value.strip_prefix("\\\\?\\") {
            return local.into();
        }
    }
    value
}

fn path_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_string(path))
}

fn places() -> Vec<Value> {
    let mut result = Vec::new();
    let home =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    if let Some(home) = home {
        for (name, path) in [
            ("Home", home.clone()),
            ("Desktop", home.join("Desktop")),
            ("Documents", home.join("Documents")),
            ("Downloads", home.join("Downloads")),
            ("Pictures", home.join("Pictures")),
        ] {
            if path.is_dir() {
                result.push(json!({"name": name, "path": path_string(&path)}));
            }
        }
    }
    #[cfg(windows)]
    for drive in b'A'..=b'Z' {
        let path = format!("{}:\\", drive as char);
        if Path::new(&path).is_dir() {
            result.push(json!({"name": path, "path": path}));
        }
    }
    result
}

fn metadata_entry(path: &Path, metadata: &Metadata) -> Value {
    let kind = if metadata.is_dir() {
        "directory"
    } else if metadata.is_file() {
        "file"
    } else {
        "other"
    };
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| u64::try_from(duration.as_millis()).ok());
    json!({"name": path_name(path), "path": path_string(path), "kind": kind,
        "size": metadata.len(), "modified_ms": modified, "extension": extension(path),
        "viewer": if metadata.is_file() { viewer(path) } else { None }})
}

fn extension(path: &Path) -> String {
    path.extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn is_hidden(name: &str, metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 2 != 0 {
            return true;
        }
    }
    #[cfg(not(windows))]
    let _ = metadata;
    name.starts_with('.')
}

fn required_path(args: &Value) -> Result<&str, String> {
    string(args, "path")?
        .filter(|path| !path.is_empty())
        .ok_or_else(|| "path is required".into())
}

fn string<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .map(Some)
            .ok_or_else(|| format!("{key} must be a string")),
    }
}

fn number(args: &Value, key: &str, default: u64) -> Result<u64, String> {
    match args.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_u64()
            .ok_or_else(|| format!("{key} must be a nonnegative integer")),
    }
}

fn boolean(args: &Value, key: &str, default: bool) -> Result<bool, String> {
    match args.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| format!("{key} must be a boolean")),
    }
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[(a >> 2) as usize] as char);
        output.push(ALPHABET[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[(((b & 15) << 2) | (c >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, FileService) {
        // Keep test artifacts under the repository rather than the system temp directory.
        let root = tempfile::Builder::new()
            .prefix(".files-test-")
            .tempdir_in(".")
            .unwrap();
        (root, FileService)
    }

    #[test]
    fn saves_exact_utf16_range_preserving_bom_crlf_and_surrounding_bytes() {
        let (root, service) = fixture();
        let path = root.path().join("source.txt");
        fs::write(&path, "\u{feff}same\r\n\u{1f600}same\r\nkeep\r\n").unwrap();
        let read = service.execute("read", &json!({"path":path})).unwrap();
        let args = json!({"path":path,"revision":read["revision"],"start":7,"end":11,
            "expected":"same","replacement":"\u{6539}\u{8fdb}\nnext"});
        let saved = service.execute("write", &args).unwrap();
        assert_eq!(saved["saved"], true);
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "\u{feff}same\r\n\u{1f600}\u{6539}\u{8fdb}\r\nnext\r\nkeep\r\n"
        );
        let current = service.execute("read", &json!({"path":path})).unwrap();
        assert_eq!(saved["revision"], current["revision"]);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        assert!(service
            .execute("write", &args)
            .unwrap_err()
            .contains("changed on disk"));
    }

    #[test]
    fn save_rejects_stale_files_wrong_ranges_partial_reads_and_split_surrogates() {
        let (root, service) = fixture();
        let path = root.path().join("source.txt");
        let original = "\u{1f600}same\r\nother";
        fs::write(&path, original).unwrap();
        let read = service.execute("read", &json!({"path":path})).unwrap();
        let args = json!({"path":path,"revision":read["revision"],"start":2,"end":6,"expected":"same","replacement":"better"});
        for (start, end, expected) in [(1, 6, "same"), (2, 99, "same"), (6, 2, ""), (2, 6, "wrong")]
        {
            let mut invalid = args.clone();
            invalid["start"] = json!(start);
            invalid["end"] = json!(end);
            invalid["expected"] = json!(expected);
            assert!(service.execute("write", &invalid).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }
        let partial = service
            .execute("read", &json!({"path":path,"limit":4}))
            .unwrap();
        assert!(partial["revision"].is_null());
        let mut invalid = args.clone();
        invalid["revision"] = partial["revision"].clone();
        assert!(service.execute("write", &invalid).is_err());
        fs::write(&path, original.replace("other", "newer")).unwrap();
        assert!(service
            .execute("write", &args)
            .unwrap_err()
            .contains("changed on disk"));
        assert!(service
            .execute(
                "read",
                &json!({"path":path,"offset":4,"file_version":"old"})
            )
            .is_err());
        assert_eq!(
            fs::read_to_string(path).unwrap(),
            original.replace("other", "newer")
        );
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn creates_empty_files_and_directories_without_overwriting() {
        let (root, service) = fixture();
        for (name, kind) in [("Notes # +.txt", "file"), ("New folder", "directory")] {
            let args = json!({"path": root.path(), "name": name, "kind": kind});
            let item = service.execute("create", &args).unwrap();
            let path = root.path().join(name);
            assert_eq!(item["name"], name);
            assert_eq!(item["kind"], kind);
            assert_eq!(item["path"], path_string(&fs::canonicalize(&path).unwrap()));
            if kind == "file" {
                assert!(fs::read(&path).unwrap().is_empty());
                fs::write(&path, "keep existing content").unwrap();
            } else {
                fs::write(path.join("keep.txt"), "keep child").unwrap();
            }
            assert!(service.execute("create", &args).is_err());
            let other_kind = if kind == "file" { "directory" } else { "file" };
            let mut other = args.clone();
            other["kind"] = json!(other_kind);
            assert!(service.execute("create", &other).is_err());
            assert_eq!(
                fs::read_to_string(if kind == "file" {
                    path
                } else {
                    path.join("keep.txt")
                })
                .unwrap(),
                if kind == "file" {
                    "keep existing content"
                } else {
                    "keep child"
                }
            );
        }
    }

    #[test]
    fn copy_plans_validate_all_sources_and_allow_same_parent_duplicates() {
        let (root, service) = fixture();
        let source = root.path().join("folder");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("file.txt"), "source").unwrap();
        let paths = vec![path_string(&source), path_string(&source)];
        let (sources, destination) = service
            .copy_plan(&paths, root.path().to_str().unwrap())
            .unwrap();
        assert_eq!(
            sources,
            vec![path_string(&fs::canonicalize(&source).unwrap())]
        );
        assert_eq!(
            destination,
            path_string(&fs::canonicalize(root.path()).unwrap())
        );
        assert!(service.copy_plan(&[], &destination).is_err());
        assert!(service
            .copy_plan(&[path_string(&root.path().join("missing"))], &destination)
            .is_err());
        assert!(service
            .copy_plan(&paths, source.join("file.txt").to_str().unwrap())
            .is_err());
        assert!(service.copy_plan(&paths, source.to_str().unwrap()).is_err());
        fs::create_dir(source.join("nested")).unwrap();
        assert!(service
            .copy_plan(&paths, source.join("nested").to_str().unwrap())
            .is_err());
        assert_eq!(
            fs::read_to_string(source.join("file.txt")).unwrap(),
            "source"
        );
    }

    #[test]
    fn creation_rejects_non_component_names_and_invalid_parents() {
        let (root, service) = fixture();
        for name in [
            "",
            ".",
            "..",
            "..\\escape.txt",
            "child/file.txt",
            "child\\file.txt",
            "bad\0name",
        ] {
            assert!(
                service
                    .execute(
                        "create",
                        &json!({"path": root.path(), "name": name, "kind": "file"})
                    )
                    .is_err(),
                "{name:?}"
            );
        }
        #[cfg(windows)]
        for name in [
            "CON.txt",
            "NUL",
            "com1",
            "trailing.",
            "trailing ",
            "data:stream",
            "question?",
            "bad\nname",
        ] {
            assert!(
                service
                    .execute(
                        "create",
                        &json!({"path": root.path(), "name": name, "kind": "directory"})
                    )
                    .is_err(),
                "{name:?}"
            );
        }
        for args in [
            json!({"path":root.path(),"name":"item"}),
            json!({"path":root.path(),"kind":"file"}),
            json!({"path":root.path(),"name":"item","kind":"symlink"}),
            json!({"path":root.path().join("missing"),"name":"item","kind":"file"}),
        ] {
            assert!(service.execute("create", &args).is_err());
        }
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
        fs::write(root.path().join("parent.txt"), "not a directory").unwrap();
        assert!(service
            .execute(
                "create",
                &json!({"path": root.path().join("parent.txt"), "name":"item", "kind":"file"})
            )
            .is_err());
    }

    #[test]
    fn existing_paths_are_readable_without_folder_setup() {
        let (root, service) = fixture();
        let file = root.path().join("note.txt");
        fs::write(&file, "hello").unwrap();
        assert_eq!(
            service.execute("read", &json!({"path": file})).unwrap()["text"],
            "hello"
        );
        assert!(service
            .resolve(root.path().join("..").to_str().unwrap())
            .is_ok());
        let sibling = tempfile::Builder::new()
            .prefix(&format!(
                "{}-sibling",
                root.path().file_name().unwrap().to_string_lossy()
            ))
            .tempdir_in(".")
            .unwrap();
        let other_file = sibling.path().join("other.txt");
        fs::write(&other_file, "another folder").unwrap();
        assert_eq!(
            service
                .execute("read", &json!({"path": other_file}))
                .unwrap()["text"],
            "another folder"
        );
        assert!(service
            .execute("list", &json!({"path": sibling.path()}))
            .is_ok());
        assert_eq!(
            FileService.execute("read", &json!({"path": file})).unwrap()["text"],
            "hello"
        );
        assert!(service
            .resolve(root.path().join("missing").to_str().unwrap())
            .is_err());
    }

    #[test]
    fn listing_paginates_filters_and_keeps_directories_first() {
        let (root, service) = fixture();
        fs::create_dir(root.path().join("a-dir")).unwrap();
        fs::write(root.path().join("Alpha.txt"), "a").unwrap();
        fs::write(root.path().join("beta.txt"), "bbbb").unwrap();
        fs::write(root.path().join(".hidden"), "h").unwrap();
        let args = json!({"path": root.path(), "sort": "size", "descending": true, "limit": 2});
        let page = service.execute("list", &args).unwrap();
        assert_eq!(page["total"], 3);
        assert_eq!(page["entries"][0]["kind"], "directory");
        assert_eq!(page["entries"][1]["name"], "beta.txt");
        assert_eq!(page["next_offset"], 2);
        let canonical_root = fs::canonicalize(root.path()).unwrap();
        assert_eq!(
            page["parent"],
            path_string(canonical_root.parent().unwrap())
        );
        assert_eq!(
            page["breadcrumbs"].as_array().unwrap().last().unwrap()["path"],
            path_string(&canonical_root)
        );
        let mut next = args.clone();
        next["offset"] = json!(2);
        assert_eq!(
            service.execute("list", &next).unwrap()["entries"][0]["name"],
            "Alpha.txt"
        );
        let filtered = service
            .execute(
                "list",
                &json!({"path": root.path(), "query": "ALP", "hidden": true}),
            )
            .unwrap();
        assert_eq!(filtered["total"], 1);
        assert_eq!(
            service
                .execute("list", &json!({"path": root.path(), "hidden": true}))
                .unwrap()["total"],
            4
        );
        assert_eq!(
            service
                .execute(
                    "list",
                    &json!({"path": root.path(), "offset": u64::MAX, "limit": 9999})
                )
                .unwrap()["limit"],
            500
        );
        assert!(service
            .execute("list", &json!({"path": root.path(), "sort": "bad"}))
            .is_err());
    }

    #[test]
    fn text_is_literal_bounded_and_continuable_at_utf8_boundaries() {
        let (root, service) = fixture();
        let path = root.path().join("page.html");
        fs::write(&path, "<b>é🙂</b>").unwrap();
        let first = service
            .execute("read", &json!({"path": path, "limit": 4}))
            .unwrap();
        assert_eq!(first["kind"], "text");
        assert_eq!(first["text"], "<b>");
        assert_eq!(first["next_offset"], 3);
        let second = service
            .execute("read", &json!({"path": path, "offset": 3, "limit": 6}))
            .unwrap();
        assert_eq!(second["text"], "é🙂");
        assert_eq!(second["next_offset"], 9);
        assert!(service
            .execute("read", &json!({"path": path, "offset": 4}))
            .is_err());
        assert!(service
            .execute("read", &json!({"path": path, "offset": 3, "limit": 1}))
            .is_err());
        assert!(service
            .execute("read", &json!({"path": path, "offset": 999}))
            .is_err());
        fs::write(&path, b"\xef\xbb\xbfhello").unwrap();
        let bom = service
            .execute("read", &json!({"path": path, "limit": 2}))
            .unwrap();
        assert_eq!(bom["text"], "he");
        assert_eq!(bom["next_offset"], 5);
        fs::write(&path, [0xff, 0xfe, 0x41, 0]).unwrap();
        assert!(service
            .execute("read", &json!({"path": path}))
            .unwrap_err()
            .contains("UTF-16"));
        fs::write(&path, b"hello\0world").unwrap();
        assert!(service.execute("read", &json!({"path": path})).is_err());
        fs::write(&path, [0xff]).unwrap();
        assert!(service.execute("read", &json!({"path": path})).is_err());
        fs::write(&path, vec![b'x'; 1024 * 1024 + 8]).unwrap();
        let capped = service
            .execute("read", &json!({"path": path, "limit": u64::MAX}))
            .unwrap();
        assert_eq!(capped["text"].as_str().unwrap().len(), 1024 * 1024);
        assert_eq!(capped["next_offset"], 1024 * 1024);
        let tail = service
            .execute(
                "read",
                &json!({"path": path, "offset": capped["next_offset"]}),
            )
            .unwrap();
        assert_eq!(tail["text"], "xxxxxxxx");
        assert_eq!(tail["truncated"], false);
        assert!(tail["next_offset"].is_null());
    }

    #[test]
    fn classification_images_and_unsupported_binary() {
        let (root, service) = fixture();
        assert_eq!(viewer(Path::new("x.SVG")), Some("text"));
        assert_eq!(viewer(Path::new(".gitignore")), Some("text"));
        assert_eq!(viewer(Path::new("README")), Some("text"));
        assert_eq!(viewer(Path::new("x.pdf")), Some("pdf"));
        for (bytes, encoded) in [
            (b"".as_slice(), ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (&[0, 255, 254], "AP/+"),
        ] {
            assert_eq!(base64(bytes), encoded);
        }
        let image = root.path().join("test.PNG");
        fs::write(&image, [0, 255, 254]).unwrap();
        let result = service.execute("read", &json!({"path": image})).unwrap();
        assert_eq!(result["mime_type"], "image/png");
        assert_eq!(result["data_url"], "data:image/png;base64,AP/+");
        File::options()
            .write(true)
            .open(&image)
            .unwrap()
            .set_len(MAX_IMAGE + 1)
            .unwrap();
        assert!(service.execute("read", &json!({"path": image})).is_err());
        let binary = root.path().join("binary.exe");
        fs::write(&binary, [1, 2, 3]).unwrap();
        assert!(service.execute("read", &json!({"path": binary})).is_err());
        let pdf = root.path().join("test.pdf");
        fs::write(&pdf, "%PDF").unwrap();
        assert!(service.execute("read", &json!({"path": pdf})).is_err());
    }

    #[test]
    fn symlinks_to_other_folders_are_browsable() {
        let (root, service) = fixture();
        let outside = tempfile::Builder::new()
            .prefix(".files-outside-")
            .tempdir_in(".")
            .unwrap();
        let link = root.path().join("escape");
        #[cfg(unix)]
        let result = std::os::unix::fs::symlink(outside.path().canonicalize().unwrap(), &link);
        #[cfg(windows)]
        let result =
            std::os::windows::fs::symlink_dir(outside.path().canonicalize().unwrap(), &link);
        // Windows symlinks require Developer Mode or an elevated test process.
        if let Err(error) = result {
            if cfg!(windows) && error.kind() == std::io::ErrorKind::PermissionDenied {
                eprintln!("Symlink test unavailable: {error}");
                return;
            }
            panic!("Could not create test symlink: {error}");
        }
        fs::write(outside.path().join("linked.txt"), "linked document").unwrap();
        assert!(service.resolve(link.to_str().unwrap()).is_ok());
        assert_eq!(
            service
                .execute("list", &json!({"path": root.path()}))
                .unwrap()["total"],
            1
        );
        assert_eq!(
            service
                .execute("read", &json!({"path": link.join("linked.txt")}))
                .unwrap()["text"],
            "linked document"
        );
    }

    #[test]
    fn page_urls_match_only_exact_routes_and_roundtrip_paths() {
        assert_eq!(page_path("native://files"), Some(None));
        let path = "C:\\a b\\<file>&é.txt";
        assert_eq!(page_path(&page_url(Some(path))), Some(Some(path.into())));
        for route in [
            "asset://shell/pages/files.html",
            "http://asset.shell/pages/files.html",
            "https://asset.shell/pages/files.html",
        ] {
            assert_eq!(page_path(route), Some(None));
        }
        for route in [
            "native://files/",
            "native://files.evil",
            "native://files#x",
            "not a url",
            "https://asset.shell:8080/pages/files.html",
            "https://evil@asset.shell/pages/files.html",
            "asset://shell/pages/other/../files.html",
            "native://files?path=a&path=b",
            "native://files?path=%00",
            "native://files?path=%ZZ",
            "native://files?path=%",
            "native://files?path=%FF",
            "native://files?path=a\nb",
        ] {
            assert_eq!(page_path(route), None, "{route}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_device_and_ads_paths_are_rejected() {
        for path in [
            "NUL",
            "nul.txt",
            "C:\\temp\\CON",
            "C:\\temp\\COM1.txt",
            "C:\\temp\\LPT¹",
            "\\\\.\\PhysicalDrive0",
            "\\\\?\\C:\\temp",
            "\\??\\C:\\temp",
            "C:\\file.txt:secret",
            "C:\\file::$DATA",
        ] {
            assert!(validate_path(path).is_err(), "{path}");
        }
        assert!(validate_path("C:\\normal\\file.txt").is_ok());
        assert!(validate_path("a\0b").is_err());
    }
}
