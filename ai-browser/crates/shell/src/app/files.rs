use super::*;

pub(super) fn asset_url(path: Option<&str>) -> String {
    let mut url = url::Url::parse("asset://shell/pages/files.html").expect("static Files URL");
    if let Some(path) = path {
        url.query_pairs_mut().append_pair("path", path);
    }
    url.into()
}

fn target_cell(
    canvas: &mut tabs::Canvas,
    source: Option<TabId>,
    explicit: Option<usize>,
    required: bool,
) -> Result<Option<usize>, String> {
    if let Some(cell) = explicit {
        return if cell < canvas.capacity() {
            Ok(Some(cell))
        } else {
            Err("cell is outside the canvas".into())
        };
    }
    let target = match source.filter(|source| canvas.contains(*source)) {
        Some(source) => canvas.popup_target(source),
        None => canvas.first_empty(),
    };
    if target.is_none() && required {
        return Err("No other canvas cell is available; use Open in new tab.".into());
    }
    Ok(target)
}

fn clipboard_files() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        crate::sys::shell_clipboard_files()
    }
    #[cfg(not(windows))]
    {
        Err("The native file clipboard is currently supported on Windows".into())
    }
}

fn paste_files(
    files: &crate::files::FileService,
    sources: &[String],
    args: &Value,
    owner: isize,
) -> Result<Value, String> {
    let destination = args["path"].as_str().ok_or("path is required")?;
    let (sources, destination) = files.copy_plan(sources, destination)?;
    #[cfg(windows)]
    {
        let aborted = crate::sys::shell_copy_files(&sources, &destination, owner)?;
        Ok(json!({"path": destination, "aborted": aborted}))
    }
    #[cfg(not(windows))]
    {
        let _ = (sources, destination, owner);
        Err("Native file paste is currently supported on Windows".into())
    }
}

impl AppState {
    pub(super) fn wv_downloads_open(&mut self) {
        let entry = json!({"path":self.download_dir(), "kind":"directory"});
        if let Err(error) = self.wv_files_open(&json!({}), Some(&entry)) {
            self.emit("shell.toast", json!({"text":error}));
        }
    }

    fn files_owner(&self) -> isize {
        #[cfg(windows)]
        {
            use tao::platform::windows::WindowExtWindows;
            self.window
                .as_ref()
                .map_or(0, |window| window.hwnd() as isize)
        }
        #[cfg(not(windows))]
        {
            0
        }
    }

    pub(super) fn wv_files_reconnect(&mut self) {
        let tabs: Vec<_> = self
            .live
            .keys()
            .copied()
            .filter(|id| {
                self.tabs
                    .get(*id)
                    .is_some_and(|tab| crate::files::page_path(&tab.url).is_some())
            })
            .collect();
        for id in tabs {
            self.live.remove(&id);
            self.wv_webview_create(id);
        }
        self.apply_layout();
    }

    pub(super) fn files_surface_live(&self, tab: TabId) -> bool {
        self.live
            .get(&tab)
            .and_then(|live| live.webview.url().ok())
            .is_some_and(|url| host::is_internal_page(&url, "files.html"))
    }

    pub(super) fn wv_files_call(
        &mut self,
        operation: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        if operation == "open" && args.get("path").is_none() {
            return self.wv_files_open(args, None).map(Some);
        }
        if operation == "clipboard" {
            return clipboard_files().map(|paths| Some(json!({"available": !paths.is_empty()})));
        }
        if self.file_jobs >= 16 {
            return Err("The file explorer is busy; retry shortly.".into());
        }
        let sources = if operation == "paste" {
            clipboard_files()?
        } else {
            Vec::new()
        };
        let owner = self.files_owner();
        let id = self.api.current;
        self.wv_api_defer(id);
        if operation == "paste" {
            // Native copy progress owns cancellation, including time spent in conflict dialogs.
            if let Some(pending) = self.api.pending.get_mut(&id) {
                pending.deadline = None;
            }
        }
        let files = self.files.clone();
        let args = args.clone();
        let operation = operation.to_string();
        let proxy = self.proxy();
        self.file_jobs += 1;
        std::thread::spawn(move || {
            let result = match operation.as_str() {
                "open" | "properties" | "copy" | "reveal" => files.execute("stat", &args),
                "paste" => paste_files(&files, &sources, &args, owner),
                _ => files.execute(&operation, &args),
            };
            let _ = proxy.send_event(AppMessage::FilesReady(id, operation, args, result));
        });
        Ok(None)
    }

    pub(super) fn wv_files_done(
        &mut self,
        id: u64,
        operation: &str,
        args: &Value,
        result: Result<Value, String>,
    ) {
        self.file_jobs = self.file_jobs.saturating_sub(1);
        let Some(pending) = self.api.pending.get(&id) else {
            return;
        };
        if let Some(Surface::Files(tab)) = pending.caller.surface {
            if !self.files_surface_live(tab) {
                self.wv_reply_err(id, "Files tab was closed or navigated away");
                return;
            }
        }
        let previous = std::mem::replace(&mut self.api.current, id);
        let result = if operation == "open" {
            result.and_then(|entry| self.wv_files_open(args, Some(&entry)))
        } else if operation == "properties" {
            result.and_then(|entry| self.wv_files_properties(&entry))
        } else if operation == "reveal" {
            result.and_then(|entry| {
                #[cfg(windows)]
                {
                    let path = entry["path"].as_str().ok_or("file path is unavailable")?;
                    let opened = if entry["kind"] == "directory" {
                        crate::sys::shell_open_folder(path)
                    } else {
                        crate::sys::shell_reveal(path)
                    };
                    if !opened {
                        return Err("Could not open Windows Explorer".into());
                    }
                    Ok(json!({"path":path,"opened":true}))
                }
                #[cfg(not(windows))]
                {
                    let _ = entry;
                    Err("Windows Explorer is only supported on Windows".into())
                }
            })
        } else if operation == "copy" {
            result.and_then(|entry| {
                #[cfg(windows)]
                {
                    let path = entry["path"].as_str().ok_or("file path is unavailable")?;
                    crate::sys::shell_copy_to_clipboard(path)?;
                    Ok(json!({"path": path, "clipboard": true}))
                }
                #[cfg(not(windows))]
                {
                    let _ = entry;
                    Err("The native file clipboard is currently supported on Windows".into())
                }
            })
        } else {
            result
        };
        self.api.current = previous;
        match result {
            Ok(value) => self.wv_reply_ok(id, value),
            Err(error) => self.wv_reply_err(id, error),
        }
    }

    fn wv_files_properties(&self, entry: &Value) -> Result<Value, String> {
        #[cfg(windows)]
        {
            let path = entry["path"].as_str().ok_or("file path is unavailable")?;
            crate::sys::shell_properties(path, self.files_owner())?;
            Ok(json!({"path": path, "opened": true}))
        }
        #[cfg(not(windows))]
        {
            let _ = entry;
            Err("Native Properties is currently supported on Windows".into())
        }
    }

    fn wv_files_open(&mut self, args: &Value, entry: Option<&Value>) -> Result<Value, String> {
        let url = match entry {
            None => crate::files::page_url(None),
            Some(entry) => {
                let path = entry["path"].as_str().ok_or("file path is unavailable")?;
                if entry["kind"] == "directory"
                    || matches!(entry["viewer"].as_str(), Some("text" | "image"))
                {
                    crate::files::page_url(Some(path))
                } else if entry["viewer"] == "pdf" {
                    url::Url::from_file_path(path)
                        .map_err(|_| "Could not convert file path to URL")?
                        .into()
                } else {
                    crate::files::page_url(Some(path))
                }
            }
        };
        let caller = self.wv_api_caller();
        let source = match caller.surface {
            Some(Surface::Files(tab)) => Some(tab),
            _ => args["tab_id"].as_u64().map(TabId).or(self.active),
        };
        if let Some(source) = source {
            if self.tabs.get(source).is_none() {
                return Err("source tab not found".into());
            }
        }
        let destination = args["destination"].as_str().unwrap_or("auto");
        let explicit_canvas = args["canvas_id"].as_u64().map(TabId);
        if destination == "current" {
            if explicit_canvas.is_some() || args.get("cell").is_some() {
                return Err("current destination cannot specify a canvas or cell".into());
            }
            let tab = source.ok_or("No current tab or cell")?;
            self.wv_page_navigate(tab, &url, false);
            return Ok(json!({"tab_id":tab.0,"url":url}));
        }
        if destination == "tab" && (explicit_canvas.is_some() || args.get("cell").is_some()) {
            return Err("tab destination cannot specify a canvas or cell".into());
        }
        let canvas = if destination == "tab" {
            None
        } else {
            explicit_canvas
                .or_else(|| source.and_then(|tab| self.tabs.get(tab)?.member_of))
                .or(self.canvas_shown)
        };
        let target = if let Some(canvas) = canvas {
            let explicit = args["cell"]
                .as_u64()
                .map(usize::try_from)
                .transpose()
                .map_err(|_| "invalid canvas cell")?;
            let cv = self
                .tabs
                .get_mut(canvas)
                .and_then(|tab| tab.canvas.as_mut())
                .ok_or("canvas not found")?;
            target_cell(
                cv,
                source,
                explicit,
                destination == "cell" || explicit_canvas.is_some(),
            )?
            .map(|cell| (canvas, cell))
        } else {
            if destination == "cell" || args.get("cell").is_some() {
                return Err("Open a canvas first to open a file in a cell.".into());
            }
            None
        };
        let (tab, canvas, cell) = if let Some((canvas, cell)) = target {
            self.wv_canvas_popup_open(canvas, cell, &url);
            let tab = self
                .canvas_of(canvas)
                .and_then(|cv| cv.cells[cell])
                .ok_or("Could not open canvas cell")?;
            if self.canvas_shown != Some(canvas) {
                self.show_canvas(canvas, Some(tab));
            }
            (tab, Some(canvas.0), Some(cell))
        } else {
            (self.wv_tab_open(&url, source, true), None, None)
        };
        self.wv_api_record_open(caller.id, tab);
        Ok(json!({"tab_id":tab.0,"canvas_id":canvas,"cell":cell,"url":url}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_asset_url_preserves_special_path_characters() {
        let path = r"C:\Docs\a # & + 日本語.txt";
        let url = asset_url(Some(path));
        assert_eq!(crate::files::page_path(&url), Some(Some(path.to_string())));
        assert!(host::is_internal_page(&url, "files.html"));
    }

    #[test]
    fn file_open_prefers_empty_cells_then_layers_without_replacing_explorer() {
        let mut canvas = tabs::Canvas::new(3, 1);
        canvas.cover(0, TabId(1));
        canvas.cover(1, TabId(2));
        assert_eq!(
            target_cell(&mut canvas, Some(TabId(1)), None, false).unwrap(),
            Some(2)
        );
        canvas.cover(2, TabId(3));
        let cell = target_cell(&mut canvas, Some(TabId(1)), None, false)
            .unwrap()
            .unwrap();
        assert_ne!(cell, 0);
        canvas.cover(cell, TabId(4));
        assert_eq!(canvas.cells[0], Some(TabId(1)));
        assert_eq!(canvas.uncover(cell), Some(TabId(4)));
        assert!(canvas.cells[cell].is_some());
    }

    #[test]
    fn automatic_open_falls_back_to_tab_but_explicit_cell_is_checked() {
        let mut canvas = tabs::Canvas::new(1, 1);
        canvas.cover(0, TabId(1));
        assert_eq!(
            target_cell(&mut canvas, Some(TabId(1)), None, false).unwrap(),
            None
        );
        assert!(target_cell(&mut canvas, Some(TabId(1)), None, true).is_err());
        assert!(target_cell(&mut canvas, None, Some(1), true).is_err());
        assert_eq!(
            target_cell(&mut canvas, None, Some(0), true).unwrap(),
            Some(0)
        );
    }
}
