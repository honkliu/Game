use std::io::Write;
use std::path::{Path, PathBuf};

use ai_platform_contract::identity::DocumentKey;
use serde_json::{json, Value};

use super::{AppMessage, AppState, TabId};

#[cfg(windows)]
#[path = "pdf_screen.rs"]
mod screen;

const CSS_PIXELS_PER_INCH: f64 = 96.0;
const MAX_PAGE_PIXELS: f64 = 200.0 * CSS_PIXELS_PER_INCH;
#[cfg(target_os = "macos")]
const WEBKIT_MAX_PAGE_POINTS: f64 = 200.0 * 72.0;
const MAX_PARTS: usize = 32;
const MAX_PDF_BYTES: usize = 64 * 1024 * 1024;
const MEASURE: &str = r#"JSON.stringify({
    width: window.innerWidth,
    height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0)
})"#;

pub enum Event {
    Measured(String),
    MeasureFailed(String),
    #[cfg(windows)]
    ScreenMedia(Result<String, String>),
    #[cfg(windows)]
    RootNormalized(Result<String, String>),
    #[cfg(windows)]
    Inspected(Result<(Vec<u8>, usize), String>),
    #[cfg(windows)]
    Captured(Result<String, String>),
    Rendered(Result<Vec<u8>, String>),
    Written(Result<Vec<PathBuf>, String>),
    Timeout,
}

pub(super) struct Job {
    id: u64,
    tab: TabId,
    document: DocumentKey,
    url: String,
    title: String,
    directory: PathBuf,
    memory: Option<(Value, tempfile::TempDir)>,
    width: f64,
    height: f64,
    writing: bool,
    annotated: bool,
    #[cfg(windows)]
    media_changed: bool,
    #[cfg(windows)]
    print_height: f64,
    #[cfg(windows)]
    screen: Option<screen::Capture>,
    #[cfg(windows)]
    root_normalized: bool,
    #[cfg(target_os = "macos")]
    parts: Vec<Vec<u8>>,
}

impl Job {
    pub(super) fn matches_annotation(&self, id: u64, tab: TabId, document: DocumentKey) -> bool {
        self.id == id && self.tab == tab && self.document == document && self.annotated
    }
}

impl AppState {
    pub(super) fn wv_export_pdf(&mut self, id: u64) -> Result<Option<Value>, String> {
        let tab = self.wv_page_target(&json!({}))?;
        self.export_pdf_tab(id, tab)
    }

    pub(super) fn export_pdf_tab(&mut self, id: u64, tab: TabId) -> Result<Option<Value>, String> {
        if self.pdf_export.is_some() {
            return Err("A PDF export is already running".into());
        }
        if self.finish_annotation_first(tab, super::annotations::Finish::Export(id))? {
            return Ok(None);
        }
        let page = self.tabs.get(tab).ok_or("There is no active page")?;
        if page.loading {
            return Err("Wait for the page to load before exporting".into());
        }
        if !url::Url::parse(&page.url).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            return Err("PDF export is only available for web pages".into());
        }
        let document = self
            .ai
            .identity
            .current(tab.0)
            .ok_or("Wait for the page to load before exporting")?;
        #[cfg(windows)]
        if self.live.get(&tab).is_some_and(|live| live.native_pdf.is_some()) {
            return Err("This page is already a PDF".into());
        }
        let job = Job {
            id, tab, document, url: page.url.clone(), title: page.display_title(),
            directory: PathBuf::from(self.download_dir()), memory: None,
            width: 0.0, height: 0.0, writing: false, annotated: false,
            #[cfg(windows)]
            media_changed: false,
            #[cfg(windows)]
            print_height: 0.0,
            #[cfg(windows)]
            screen: None,
            #[cfg(windows)]
            root_normalized: false,
            #[cfg(target_os = "macos")]
            parts: Vec::new(),
        };
        self.start_pdf_export(job)?;
        self.wv_api_defer(id);
        Ok(None)
    }

    fn start_pdf_export(&mut self, mut job: Job) -> Result<(), String> {
        let id = job.id;
        job.annotated = self.prepare_annotations_for_pdf(id, job.tab, job.document)?;
        if !job.annotated {
            let proxy = self.proxy();
            self.live.get(&job.tab).ok_or("The page is not loaded")?.webview
                .evaluate_script_with_callback(MEASURE, move |raw| {
                    let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Measured(raw)));
                })
                .map_err(|error| error.to_string())?;
        }
        self.pdf_export = Some(job);
        let proxy = self.proxy();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(90));
            let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Timeout));
        });
        Ok(())
    }

    pub(super) fn remember_with_pdf(&mut self, id: u64, tab: TabId, document: DocumentKey,
        params: Value, original: bool)
    {
        let result = (|| {
            let config = ai_utility::agent::store::Store::new(&self.data_dir).load_config()?;
            if config.memory_mcp.is_some() {
                return Err("PDF attachments are unavailable for external memory services".into());
            }
            if self.pdf_export.is_some() {
                return Err("A PDF capture is already running".into());
            }
            let page = self.tabs.get(tab).ok_or("The page is no longer open")?;
            let stage = tempfile::Builder::new().prefix("remember-pdf-").rand_bytes(24)
                .tempdir_in(&self.data_dir).map_err(|error| error.to_string())?;
            let mut active = Job {
                id, tab, document, url: page.url.clone(), title: page.display_title(),
                directory: stage.path().to_owned(), memory: Some((params.clone(), stage)),
                width: 0.0, height: 0.0, writing: false, annotated: false,
                #[cfg(windows)]
                media_changed: false,
                #[cfg(windows)]
                print_height: 0.0,
                #[cfg(windows)]
                screen: None,
                #[cfg(windows)]
                root_normalized: false,
                #[cfg(target_os = "macos")]
                parts: Vec::new(),
            };
            if !original {
                return self.start_pdf_export(active);
            }
            let source = params["url"].as_str().ok_or("Missing PDF source")?.to_owned();
            let webview = &self.live.get(&tab).ok_or("The page is not loaded")?.webview;
            let cookies = crate::pdf::browser_cookies_for_url(webview, &source).map_err(|error| error.to_string())?;
            let path = active.directory.join("part-01.pdf");
            let proxy = self.proxy();
            std::thread::Builder::new().name("remember-original-pdf".into()).spawn(move || {
                let result = crate::pdf::fetch_authenticated(&source, &cookies, &Default::default())
                    .and_then(|bytes| std::fs::write(&path, bytes).map_err(|error| error.to_string()))
                    .map(|()| vec![path]);
                let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Written(result)));
            }).map_err(|error| error.to_string())?;
            active.writing = true;
            self.pdf_export = Some(active);
            Ok(())
        })();
        if let Err(error) = result {
            self.remember_pdf_ready(id, params, None, Some(error));
        }
    }

    pub(super) fn wv_pdf_export_event(&mut self, id: u64, event: Event) {
        let Some(mut job) = self.pdf_export.take() else {
            return;
        };
        if job.id != id {
            self.pdf_export = Some(job);
            return;
        }
        let result = match event {
            Event::Written(result) => return self.pdf_export_finished(job, result),
            Event::Timeout if job.writing => {
                self.pdf_export = Some(job);
                return;
            }
            Event::Timeout => Err("PDF export timed out".into()),
            Event::MeasureFailed(error) => Err(error),
            _ if !self.pdf_export_current(&job) => Err("The page changed during PDF export".into()),
            Event::Measured(raw) => self.pdf_export_measured(&mut job, &raw),
            #[cfg(windows)]
            Event::ScreenMedia(result) => result.and_then(|_| self.pdf_export_render(&job)),
            #[cfg(windows)]
            Event::RootNormalized(result) => {
                if result.is_ok_and(|raw| serde_json::from_str::<Value>(&raw)
                    .is_ok_and(|reply| reply["result"]["value"] == true))
                {
                    self.pdf_export_render(&job).or_else(|_| self.pdf_export_start_screen(&mut job))
                } else {
                    self.pdf_export_start_screen(&mut job)
                }
            }
            #[cfg(windows)]
            Event::Inspected(result) => result.and_then(|(bytes, pages)| {
                // Printing at the paper width can make a responsive page taller.
                // Retry ordinary reflow before falling back to a screen-layout capture.
                let retry_limit = (job.height * 3.0).min(MAX_PAGE_PIXELS);
                if pages > 1 {
                    if job.print_height < retry_limit {
                        job.print_height = (job.print_height * 1.25)
                            .max(job.print_height + 256.0)
                            .min(retry_limit);
                        self.pdf_export_render(&job)
                    } else if !job.root_normalized {
                        self.pdf_export_normalize_root(&mut job)
                            .or_else(|_| self.pdf_export_start_screen(&mut job))
                    } else {
                        self.pdf_export_start_screen(&mut job)
                    }
                } else {
                    self.pdf_export_save(&mut job, vec![bytes])
                }
            }),
            #[cfg(windows)]
            Event::Captured(result) => result.and_then(|raw| {
                let capture = job.screen.as_mut().ok_or("No PDF screenshot capture is active")?;
                if capture.push(raw)? {
                    self.pdf_export_write(&mut job, Vec::new())
                } else {
                    self.pdf_export_capture_screen(&job)
                }
            }),
            #[cfg(windows)]
            Event::Rendered(Err(_)) if job.root_normalized => self.pdf_export_start_screen(&mut job),
            Event::Rendered(result) => {
                result.and_then(|bytes| self.pdf_export_rendered(&mut job, bytes))
            }
        };
        match result {
            Ok(()) => self.pdf_export = Some(job),
            Err(message) => {
                self.pdf_export_restore_media(&mut job);
                self.pdf_export_finished(job, Err(message));
            }
        }
    }

    fn pdf_export_current(&self, job: &Job) -> bool {
        self.ai.identity.current(job.tab.0) == Some(job.document)
            && self.tabs.get(job.tab).is_some_and(|tab| tab.url == job.url)
    }

    fn pdf_export_measured(&self, job: &mut Job, raw: &str) -> Result<(), String> {
        let decoded: String =
            serde_json::from_str(raw).map_err(|_| "Could not measure the web page")?;
        let size: Value =
            serde_json::from_str(&decoded).map_err(|_| "Could not measure the web page")?;
        let positive = |key: &str| {
            size[key]
                .as_f64()
                .filter(|value| value.is_finite() && *value > 0.0)
        };
        job.width = positive("width")
            .filter(|width| *width <= MAX_PAGE_PIXELS)
            .ok_or("The page is too wide to export")?;
        #[cfg(windows)]
        let max_height = MAX_PAGE_PIXELS;
        #[cfg(target_os = "macos")]
        let max_height = WEBKIT_MAX_PAGE_POINTS;
        job.height = positive("height")
            .filter(|height| *height <= max_height * MAX_PARTS as f64)
            .ok_or("The page is too tall to export in one operation")?;
        #[cfg(windows)]
        {
            job.print_height = (job.height + 2.0).min(MAX_PAGE_PIXELS);
            let proxy = self.proxy();
            let id = job.id;
            let webview = &self
                .live
                .get(&job.tab)
                .ok_or("The page is no longer open")?
                .webview;
            super::devtools::call(
                webview,
                "Emulation.setEmulatedMedia",
                &json!({"media":"screen"}),
                move |result| {
                    let _ = proxy.send_event(AppMessage::PdfExport(id, Event::ScreenMedia(result)));
                },
            )?;
            job.media_changed = true;
            Ok(())
        }
        #[cfg(target_os = "macos")]
        self.pdf_export_render(job)
    }

    fn pdf_export_restore_media(&self, job: &mut Job) {
        #[cfg(windows)]
        if std::mem::take(&mut job.root_normalized) {
            if let Some(live) = self.live.get(&job.tab) {
                let key = json!(format!("__riverPdfRootHeight_{}", job.id));
                let expression = format!(r#"(() => {{
                    const saved = globalThis[{key}];
                    delete globalThis[{key}];
                    if (saved?.root !== document.documentElement) return;
                    const style = saved.root.style;
                    if (style.getPropertyValue('height') !== '100%' ||
                        style.getPropertyPriority('height') !== 'important') return;
                    if (saved.height) style.setProperty('height', saved.height, saved.priority);
                    else style.removeProperty('height');
                }})()"#);
                let _ = super::devtools::call(&live.webview, "Runtime.evaluate",
                    &json!({"expression":expression}), |_| {});
            }
        }
        #[cfg(windows)]
        if std::mem::take(&mut job.media_changed) {
            if let Some(live) = self.live.get(&job.tab) {
                let _ = super::devtools::call(
                    &live.webview,
                    "Emulation.setEmulatedMedia",
                    &json!({"media":""}),
                    |_| {},
                );
            }
        }
        #[cfg(not(windows))]
        let _ = job;
    }

    fn pdf_export_render(&self, job: &Job) -> Result<(), String> {
        let webview = &self
            .live
            .get(&job.tab)
            .ok_or("The page is no longer open")?
            .webview;
        let proxy = self.proxy();
        let id = job.id;
        render(webview, job, move |result| {
            let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Rendered(result)));
        })
    }

    fn pdf_export_rendered(&self, job: &mut Job, bytes: Vec<u8>) -> Result<(), String> {
        #[cfg(windows)]
        if job.height <= MAX_PAGE_PIXELS {
            let proxy = self.proxy();
            let id = job.id;
            std::thread::Builder::new().name("pdf-inspect".into()).spawn(move || {
                let result = lopdf::Document::load_mem(&bytes)
                    .map_err(|_| "The browser returned an invalid PDF".to_string())
                    .map(|pdf| (bytes, pdf.get_pages().len()));
                let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Inspected(result)));
            }).map_err(|error| error.to_string())?;
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        let bytes = {
            job.parts.push(bytes);
            if job.parts.len() as f64 * WEBKIT_MAX_PAGE_POINTS < job.height {
                return self.pdf_export_render(job);
            }
            std::mem::take(&mut job.parts)
        };
        #[cfg(windows)]
        let bytes = vec![bytes];
        self.pdf_export_save(job, bytes)
    }

    fn pdf_export_save(&self, job: &mut Job, bytes: Vec<Vec<u8>>) -> Result<(), String> {
        self.pdf_export_restore_media(job);
        self.pdf_export_write(job, bytes)
    }

    #[cfg(windows)]
    fn pdf_export_normalize_root(&self, job: &mut Job) -> Result<(), String> {
        let webview = &self.live.get(&job.tab).ok_or("The page is no longer open")?.webview;
        let key = json!(format!("__riverPdfRootHeight_{}", job.id));
        // A viewport-relative root can outgrow every paper height, but only at the paper width.
        let expression = format!(r#"(() => {{
            if (location.href !== {url} || !document.documentElement) return false;
            const root = document.documentElement, style = root.style;
            globalThis[{key}] = {{ root, height:style.getPropertyValue('height'),
                priority:style.getPropertyPriority('height') }};
            style.setProperty('height', '100%', 'important');
            return true;
        }})()"#, url = json!(job.url));
        job.root_normalized = true;
        job.print_height = (job.height + 2.0).min(MAX_PAGE_PIXELS);
        let proxy = self.proxy();
        let id = job.id;
        super::devtools::call(webview, "Runtime.evaluate", &json!({"expression":expression}), move |result| {
            let _ = proxy.send_event(AppMessage::PdfExport(id, Event::RootNormalized(result)));
        })
    }

    #[cfg(windows)]
    fn pdf_export_start_screen(&self, job: &mut Job) -> Result<(), String> {
        self.pdf_export_restore_media(job);
        job.screen = Some(screen::Capture::new(job.width, job.height));
        self.pdf_export_capture_screen(job)
    }

    #[cfg(windows)]
    fn pdf_export_capture_screen(&self, job: &Job) -> Result<(), String> {
        let webview = &self.live.get(&job.tab).ok_or("The page is no longer open")?.webview;
        let capture = job.screen.as_ref().ok_or("No PDF screenshot capture is active")?;
        let proxy = self.proxy();
        let id = job.id;
        super::devtools::call(webview, "Page.captureScreenshot", &capture.params(), move |result| {
            let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Captured(result)));
        })
    }

    fn pdf_export_write(&self, job: &mut Job, bytes: Vec<Vec<u8>>) -> Result<(), String> {
        let directory = job.directory.clone();
        let title = job.title.clone();
        let memory = job.memory.is_some();
        #[cfg(windows)]
        let screen = job.screen.take();
        let proxy = self.proxy();
        let id = job.id;
        std::thread::Builder::new()
            .name("pdf-export".into())
            .spawn(move || {
                #[cfg(windows)]
                let bytes = match screen {
                    Some(capture) => capture.into_pdf().map(|pdf| vec![pdf]),
                    None => Ok(bytes),
                };
                #[cfg(not(windows))]
                let bytes = Ok(bytes);
                let result = bytes.and_then(|bytes| save_export(&directory, &title, bytes, memory));
                let _ = proxy.send_event(AppMessage::PdfExport(id, Event::Written(result)));
            })
            .map_err(|error| error.to_string())?;
        job.writing = true;
        Ok(())
    }

    fn pdf_export_finished(&mut self, job: Job, result: Result<Vec<PathBuf>, String>) {
        if job.annotated {
            self.restore_annotations_after_pdf(job.tab, job.document);
        }
        if let Some((params, stage)) = job.memory {
            match result {
                Ok(paths) => self.remember_pdf_ready(job.id, params, Some((stage, paths.len())), None),
                Err(error) => self.remember_pdf_ready(job.id, params, None, Some(error)),
            }
            return;
        }
        let paths = match result {
            Ok(paths) => paths,
            Err(error) => return self.wv_reply_err(job.id, error),
        };
        let mut files = Vec::new();
        for path in paths {
            let file = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            files.push(file.clone());
            self.next_download_id = self.next_download_id.max(
                self.downloads
                    .iter()
                    .map(|download| download.id)
                    .max()
                    .unwrap_or(0),
            ) + 1;
            let size = path.metadata().ok().map(|info| info.len());
            self.downloads.push(super::Download {
                id: self.next_download_id,
                url: job.url.clone(),
                file,
                path: path.display().to_string(),
                state: super::DownloadState::Completed,
                total_bytes: size,
                received_bytes: size,
            });
        }
        super::trim_downloads(&mut self.downloads);
        self.emit("state.downloads", json!({"downloads":self.downloads}));
        self.mark_dirty();
        self.wv_reply_ok(job.id, json!({"files":files}));
    }
}

#[cfg(windows)]
fn render(
    webview: &wry::WebView,
    job: &Job,
    reply: impl FnOnce(Result<Vec<u8>, String>) + 'static,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_16, ICoreWebView2_2,
    };
    use webview2_com::PrintToPdfStreamCompletedHandler;
    use windows::core::Interface;
    use wry::WebViewExtWindows;

    let core = webview.webview();
    let printer = core
        .cast::<ICoreWebView2_16>()
        .map_err(|error| error.to_string())?;
    let settings = (|| unsafe {
        let env = core
            .cast::<ICoreWebView2_2>()?
            .Environment()?
            .cast::<ICoreWebView2Environment6>()?;
        let settings = env.CreatePrintSettings()?;
        settings.SetPageWidth(job.width / CSS_PIXELS_PER_INCH)?;
        settings.SetPageHeight(job.print_height / CSS_PIXELS_PER_INCH)?;
        settings.SetScaleFactor(1.0)?;
        settings.SetMarginTop(0.0)?;
        settings.SetMarginRight(0.0)?;
        settings.SetMarginBottom(0.0)?;
        settings.SetMarginLeft(0.0)?;
        settings.SetShouldPrintHeaderAndFooter(false)?;
        settings.SetShouldPrintBackgrounds(true)?;
        Ok::<_, windows::core::Error>(settings)
    })()
    .map_err(|error| error.to_string())?;
    let handler = PrintToPdfStreamCompletedHandler::create(Box::new(move |result, stream| {
        reply(result.map_err(|error| error.to_string()).and_then(|_| {
            let stream = stream.ok_or("The browser returned no PDF")?;
            let mut pdf = Vec::new();
            let mut chunk = [0u8; 64 * 1024];
            loop {
                let mut count = 0;
                unsafe {
                    stream.Read(
                        chunk.as_mut_ptr().cast(),
                        chunk.len() as u32,
                        Some(&mut count),
                    )
                }
                .ok()
                .map_err(|error| error.to_string())?;
                if count == 0 {
                    break;
                }
                if pdf.len() + count as usize > MAX_PDF_BYTES {
                    return Err("The generated PDF is too large".into());
                }
                pdf.extend_from_slice(&chunk[..count as usize]);
            }
            Ok(pdf)
        }));
        Ok(())
    }));
    unsafe { printer.PrintToPdfStream(&settings, &handler) }.map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn render(
    webview: &wry::WebView,
    job: &Job,
    reply: impl FnOnce(Result<Vec<u8>, String>) + 'static,
) -> Result<(), String> {
    use std::cell::RefCell;

    use objc2::MainThreadMarker;
    use objc2_foundation::{NSData, NSError, NSPoint, NSRect, NSSize};
    use objc2_web_kit::WKPDFConfiguration;
    use wry::WebViewExtMacOS;

    let mtm = MainThreadMarker::new().ok_or("PDF capture must run on the main thread")?;
    // WebKit's capture rectangle uses page coordinates, not physical display pixels.
    let top = job.parts.len() as f64 * WEBKIT_MAX_PAGE_POINTS;
    let rect = NSRect::new(
        NSPoint::new(0.0, top),
        NSSize::new(job.width, (job.height - top).min(WEBKIT_MAX_PAGE_POINTS)),
    );
    let reply = RefCell::new(Some(reply));
    let handler = block2::RcBlock::new(move |data: *mut NSData, error: *mut NSError| {
        let Some(reply) = reply.borrow_mut().take() else {
            return;
        };
        let result = unsafe {
            match data.as_ref() {
                Some(data) if data.len() <= MAX_PDF_BYTES => Ok(data.to_vec()),
                Some(_) => Err("The generated PDF is too large".into()),
                None => Err(error
                    .as_ref()
                    .map(|error| error.localizedDescription().to_string())
                    .unwrap_or_else(|| "The browser returned no PDF".into())),
            }
        };
        reply(result);
    });
    unsafe {
        let config = WKPDFConfiguration::new(mtm);
        config.setRect(rect);
        webview
            .webview()
            .createPDFWithConfiguration_completionHandler(Some(&config), &handler);
    }
    Ok(())
}

fn save_export(
    directory: &Path,
    title: &str,
    documents: Vec<Vec<u8>>,
    memory: bool,
) -> Result<Vec<PathBuf>, String> {
    let mut parts = Vec::new();
    for bytes in documents {
        let pdf =
            lopdf::Document::load_mem(&bytes).map_err(|_| "The browser returned an invalid PDF")?;
        let pages: Vec<_> = pdf.get_pages().into_keys().collect();
        if pages.is_empty() || parts.len() + pages.len() > MAX_PARTS {
            return Err("The browser returned an unsupported number of PDF pages".into());
        }
        if pages.len() == 1 {
            parts.push(bytes);
        } else {
            for page in &pages {
                let mut part = pdf.clone();
                part.delete_pages(
                    &pages
                        .iter()
                        .copied()
                        .filter(|other| other != page)
                        .collect::<Vec<_>>(),
                );
                part.prune_objects();
                let mut output = Vec::new();
                part.save_to(&mut output)
                    .map_err(|error| error.to_string())?;
                parts.push(output);
            }
        }
    }
    std::fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let stem: String = title.chars().take(80).collect();
    let stem = if stem.trim().is_empty() {
        "Web page"
    } else {
        &stem
    };
    let total = parts.len();
    let mut staged = Vec::with_capacity(total);
    if memory && parts.iter().map(Vec::len).sum::<usize>() > MAX_PDF_BYTES {
        return Err("PDF snapshots exceed the 64 MiB limit".into());
    }
    for (index, bytes) in parts.into_iter().enumerate() {
        let name = if memory {
            format!("part-{:02}.pdf", index + 1)
        } else if total == 1 {
            format!("{stem}.pdf")
        } else {
            format!("{stem} - part {:02}.pdf", index + 1)
        };
        let name = crate::downloads::sanitize_file_name(&name);
        let mut file =
            tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        staged.push((file, name));
    }
    let mut paths = Vec::with_capacity(total);
    for (file, name) in staged {
        let path = directory.join(crate::downloads::unique_name(directory, &name));
        if let Err(error) = file.persist_noclobber(&path) {
            for prior in paths {
                let _ = std::fs::remove_file(prior);
            }
            return Err(format!("Could not save PDF: {}", error.error));
        }
        paths.push(path);
    }
    Ok(paths)
}
