use std::path::{Path, PathBuf};

mod build_pane;

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let ui = manifest.join("ui");
    let pane_src = manifest.join("..").join("..").join("ui");
    let pane_out = ui.join("sidebar");

    println!("cargo:rerun-if-changed=ui");
    println!("cargo:rerun-if-changed=assets");
    println!("cargo:rerun-if-env-changed=AI_BROWSER_SKIP_UI_BUILD");
    for p in ["src", "sidebar.html", "package.json", "package-lock.json", "vite.config.ts", "tsconfig.json"] {
        println!("cargo:rerun-if-changed={}", pane_src.join(p).display());
    }

    if matches!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("windows")) {
        embed_resource::compile(manifest.join("assets").join("browser.rc"), embed_resource::NONE)
            .manifest_required()
            .expect("cannot embed the browser application icon");
    }

    build_pane::build(&pane_src, &pane_out, std::env::var_os("AI_BROWSER_SKIP_UI_BUILD").is_some())
        .unwrap_or_else(|error| panic!("{error}"));

    // Embed every shell asset so river_browser.exe is a single self-contained file.
    let mut files = Vec::new();
    collect(&ui, &ui, &mut files);
    files.sort();
    let mut table = String::from("pub static ASSETS: &[(&str, &[u8])] = &[\n");
    for rel in &files {
        let abs = ui.join(rel).canonicalize().unwrap();
        let abs = abs.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/");
        table.push_str(&format!("    ({rel:?}, include_bytes!({abs:?})),\n"));
    }
    table.push_str("];\n");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("assets.rs");
    std::fs::write(out, table).unwrap();
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect(root, &p, out);
        } else if let Ok(rel) = p.strip_prefix(root) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}
