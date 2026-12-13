use ai_platform_contract::identity::DocumentKey;
use serde_json::{json, Value};

use super::{AppMessage, AppState, TabId};
use crate::layout::Overlay;

const SCRIPT: &str = include_str!("../../ui/annotations.js");
const IMAGE_SCRIPT: &str = include_str!("../../ui/annotation-image.js");
const MAX_NOTES: usize = 200;
const MAX_REPLY: usize = 2_000_000;
const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGE: usize = 384_000;
const MAX_NOTE_BYTES: usize = 128_000;

#[derive(Default)]
pub(super) struct View {
    #[cfg(windows)]
    world: Option<u64>,
    visible: bool,
    busy: bool,
    request: bool,
    initialized: bool,
    ribbon_needs_sync: bool,
    control_args: Option<Value>,
    pending_route: Option<String>,
}

pub(super) struct Editor {
    tab: TabId,
    document: DocumentKey,
    url: String,
    note: Value,
    existing: bool,
    session: String,
    resized_width: Option<f64>,
    scroll_x: f64,
    scroll_y: f64,
    original_y: f64,
    original_dy: f64,
    moved_position: Option<(f64, f64, f64)>,
    caret_only: bool,
    caret: Option<usize>,
    zoom: f64,
    expanded_width: i32,
    note_offset_y: i32,
    #[cfg(windows)]
    move_anchor: Option<(i64, i32, i32, f64, f64)>,
    pub(super) finish: Option<Finish>,
}

#[derive(Clone, Copy)]
pub(super) enum Finish {
    Hide(u64),
    Export(u64),
    Remember(u64),
    Tool(u64, Control),
    Fit,
    AskAi,
    Route,
}

impl Finish {
    pub(super) fn request(self) -> Option<u64> {
        match self {
            Self::Hide(req) | Self::Export(req) | Self::Remember(req) | Self::Tool(req, _) => Some(req),
            Self::Fit | Self::AskAi | Self::Route => None,
        }
    }
}

#[derive(Clone, Copy)]
pub enum Control {
    Select,
    Text,
    Pen,
    Erase,
    Highlight,
    Underline,
    Color,
    Weight,
    Image,
    Opacity,
    Clear,
}

impl Control {
    fn name(self) -> &'static str {
        match self {
            Self::Select => "select",
            Self::Text => "text",
            Self::Pen => "ink",
            Self::Erase => "erase",
            Self::Highlight => "highlight",
            Self::Underline => "underline",
            Self::Color => "color",
            Self::Weight => "weight",
            Self::Image => "image",
            Self::Opacity => "opacity",
            Self::Clear => "clear",
        }
    }
}

#[derive(Clone, Copy)]
pub enum Action {
    Toggle(u64),
    Control(u64, Control, bool),
    FinishHide(u64, u64),
    Poll,
    Measure(u64),
    Fit(u64),
    Restore,
    Refresh,
    CheckPdf(u64),
    Route(u64),
    Resume,
}

impl Action {
    fn is_background(self) -> bool {
        matches!(self, Self::Poll | Self::Refresh | Self::Resume)
    }
}

pub enum Event {
    #[cfg(windows)]
    Frame(Result<String, String>),
    #[cfg(windows)]
    World(Result<String, String>),
    Done(Result<String, String>),
}

fn web_url(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str() != Some("asset.shell")
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn note_id(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn valid_note(note: &Value) -> bool {
    let number = |name: &str, low: f64, high: f64| {
        note[name]
            .as_f64()
            .is_some_and(|n| (low..=high).contains(&n))
    };
    note_id(&note["id"]).is_some()
        && number(
            "x",
            0.0,
            if note["absoluteX"] == true {
                700_000.0
            } else {
                1.3
            },
        )
        && number("y", 0.0, 700_000.0)
        && number("dy", -700_000.0, 700_000.0)
        && note["text"].as_str().is_some_and(|s| s.encode_utf16().count() <= 16_000)
        && note["quote"].as_str().is_some_and(|s| s.len() <= 4096)
        && note["hint"].as_str().is_some_and(|s| s.len() <= 1024)
        && matches!(
            note["mark"].as_str(),
            Some("none" | "highlight" | "underline")
        )
        && (note["w"].is_null() || number("w", 16.0, 3_000.0))
        && (note["h"].is_null() || number("h", 16.0, 3_000.0))
        && match note["kind"].as_str().unwrap_or("text") {
            "text" => note.to_string().len() <= MAX_NOTE_BYTES,
            "image" => {
                note["image"].as_str().is_some_and(|image| {
                    image.len() <= MAX_IMAGE
                        && image
                            .strip_prefix("data:image/png;base64,")
                            .is_some_and(|data| {
                                data.starts_with("iVBORw0KGgo")
                                    && data.len() % 4 == 0
                                    && data
                                        .bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
                            })
                }) && number("aspect", 0.02, 50.0)
                    && note.to_string().len() <= MAX_IMAGE + MAX_NOTE_BYTES
            }
            "ink" => {
                note.to_string().len() <= 32_000
                    && matches!(
                        note["color"].as_str(),
                        Some("#172033" | "#285bd4" | "#c52b36")
                    )
                    && number("weight", 1.0, 16.0)
                    && note["points"].as_array().is_some_and(|points| {
                        (2..=1024).contains(&points.len())
                            && points.iter().all(|point| {
                                point.as_array().is_some_and(|pair| {
                                    pair.len() == 2
                                        && pair
                                            .iter()
                                            .all(|coord| coord.as_u64().is_some_and(|n| n <= 1000))
                                })
                            })
                    })
            }
            _ => false,
        }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_limit_matches_the_editor_utf16_limit() {
        let mut note = json!({"id":"00000000000000000000000000000000", "kind":"text",
            "x":0, "y":0, "dy":0, "text":"中".repeat(16_000), "quote":"", "hint":"", "mark":"none"});
        assert!(valid_note(&note));
        note["text"] = json!("😀".repeat(8_000));
        assert!(valid_note(&note));
        note["text"] = json!("😀".repeat(8_001));
        assert!(!valid_note(&note));
    }
}

impl AppState {
    pub(super) fn annotation_route_probe(&mut self, tab: TabId, raw: &str) -> bool {
        if raw.len() > 8_192 { return false; }
        let Ok(value) = serde_json::from_str::<Value>(raw) else { return false };
        if value["ai"] != "route" { return false; }
        let Some(url) = value["url"].as_str() else { return true };
        let Some(page) = self.tabs.get(tab) else { return true };
        let (Ok(old), Ok(new)) = (url::Url::parse(&page.url), url::Url::parse(url)) else { return true };
        if !matches!(new.scheme(), "http" | "https") || old.origin() != new.origin() ||
            self.live.get(&tab).and_then(|live| live.webview.url().ok()).as_deref() != Some(url) {
            return true;
        }
        if page.url == url && self.live.get(&tab).is_none_or(|live| live.annotations.pending_route.is_none()) {
            return true;
        }
        if let Some(live) = self.live.get_mut(&tab) { live.annotations.pending_route = Some(url.to_owned()); }
        self.annotation_route_drain(tab);
        true
    }

    fn annotation_route_drain(&mut self, tab: TabId) {
        let Some(live) = self.live.get(&tab) else { return };
        if live.annotations.pending_route.is_none() || live.annotations.busy { return; }
        if self.annotation_editor.as_ref().is_some_and(|editor| editor.tab == tab) {
            if self.annotation_editor.as_ref().is_some_and(|editor| editor.finish.is_none()) {
                let _ = self.finish_annotation_first(tab, Finish::Route);
            }
            return;
        }
        if live.annotations.visible {
            if let Ok(document) = self.annotation_target(tab) {
                if let Err(error) = self.annotation_start(tab, document, Action::Route(0)) {
                    self.note(format!("Annotation route: {error}"));
                }
            }
        } else {
            self.annotation_route_complete(tab, false);
        }
    }

    fn annotation_route_complete(&mut self, tab: TabId, resume: bool) {
        let Some(url) = self.live.get_mut(&tab).and_then(|live| live.annotations.pending_route.take()) else { return };
        if self.live.get(&tab).and_then(|live| live.webview.url().ok()).as_deref() != Some(url.as_str()) { return; }
        self.on_navigation(tab, &url);
        if let Some(page) = self.tabs.get_mut(tab) { page.loading = false; }
        self.emit_tabs();
        if resume {
            if let Ok(document) = self.annotation_target(tab) {
                if let Err(error) = self.annotation_start(tab, document, Action::Resume) {
                    self.note(format!("Annotation route: {error}"));
                }
            }
        }
    }

    pub(super) fn annotation_navigation(&mut self, tab: TabId) {
        if self
            .annotation_editor
            .as_ref()
            .is_some_and(|editor| editor.tab == tab)
        {
            self.wv_ui_overlay_close();
        }

        if let Some(live) = self.live.get_mut(&tab) {
            live.annotations = View::default();
        }
        if self.active == Some(tab) { self.apply_layout(); }
    }

    pub(super) fn annotation_activated(&mut self, tab: TabId) {
        if let Some(live) = self.live.get_mut(&tab) {
            live.annotations.ribbon_needs_sync = true;
        }
        if self
            .annotation_editor
            .as_ref()
            .is_some_and(|editor| editor.tab != tab)
        {
            self.wv_ui_overlay_close();
        }
    }

    pub(super) fn annotation_editor_payload(&self) -> Option<Value> {
        self.annotation_editor.as_ref().map(|editor| {
            json!({
                "text":editor.note["text"],"existing":editor.existing,
                "kind":editor.note["kind"],"image":editor.note["image"],"session":editor.session,
                "caretOnly":editor.caret_only,"caret":editor.caret,"pageZoom":editor.zoom
            })
        })
    }

    pub(super) fn annotations_visible(&self, tab: TabId) -> bool {
        self.live
            .get(&tab)
            .is_some_and(|live| live.annotations.visible)
    }

    fn annotation_target(&self, tab: TabId) -> Result<DocumentKey, String> {
        let page = self.tabs.get(tab).ok_or("The page is not open")?;
        if !web_url(&page.url) {
            return Err("Open a web page to use annotation paper".into());
        }
        let live = self.live.get(&tab).ok_or("The page is not loaded")?;
        #[cfg(windows)]
        if live.native_pdf.is_some() {
            return Err("Annotation paper is available on web pages, not PDF viewer tabs".into());
        }
        #[cfg(target_os = "macos")]
        if live
            .webview
            .url()
            .is_ok_and(|url| crate::pdf::is_viewer_url(&url))
        {
            return Err("Annotation paper is available on web pages, not PDF viewer tabs".into());
        }
        let _ = live;
        self.ai
            .identity
            .current(tab.0)
            .ok_or_else(|| "The page is not ready".into())
    }

    pub(super) fn wv_annotations_toggle(&mut self, req: u64) -> Result<Option<Value>, String> {
        let tab = self.wv_page_target(&json!({}))?;
        let document = self.annotation_target(tab)?;
        if self.pdf_export.is_some() {
            return Err("Wait for the PDF export to finish".into());
        }
        if self.finish_annotation_first(tab, Finish::Hide(req))? {
            return Ok(None);
        }
        self.annotation_start(tab, document, Action::Toggle(req))?;
        self.wv_api_defer(req);
        Ok(None)
    }

    pub(super) fn finish_annotation_first(
        &mut self,
        tab: TabId,
        finish: Finish,
    ) -> Result<bool, String> {
        let Some(editor) = &mut self.annotation_editor else {
            return Ok(false);
        };
        if editor.tab != tab
            || editor.finish.is_some()
            || editor.note["kind"] == "image"
                && !matches!(finish, Finish::Hide(_) | Finish::Fit | Finish::AskAi | Finish::Route | Finish::Tool(_, Control::Select | Control::Clear))
        {
            return Err("Finish editing the current annotation first".into());
        }
        editor.finish = Some(finish);
        if let Some(req) = finish.request() {
            self.wv_api_defer(req);
        }
        self.emit_raw("overlay", "annotation.finish", json!({}));
        Ok(true)
    }

    pub(super) fn wv_annotation_control(
        &mut self,
        req: u64,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        let tab = self.wv_page_target(&json!({}))?;
        if self.active != Some(tab) || !self.annotations_visible(tab) || self.pdf_export.is_some() {
            return Err("Open annotation paper before using its tools".into());
        }

        let command = match args["tool"].as_str() {
            Some("select") => Control::Select,
            Some("text") => Control::Text,
            Some("ink") => Control::Pen,
            Some("erase") => Control::Erase,
            Some("highlight") => Control::Highlight,
            Some("underline") => Control::Underline,
            Some("color")
                if matches!(
                    args["value"].as_str(),
                    Some("#172033" | "#285bd4" | "#c52b36")
                ) =>
            {
                Control::Color
            }
            Some("weight") if matches!(args["value"].as_u64(), Some(2 | 4 | 8)) => Control::Weight,
            Some("opacity") if args["value"].as_u64().is_some_and(|n| n <= 100) => Control::Opacity,
            Some("clear")
                if args["tab_id"].as_u64() == Some(tab.0)
                    && self.tabs.get(tab).is_some_and(|page| args["url"].as_str() == Some(&page.url)) =>
            {
                Control::Clear
            }
            Some("image") => {
                let check = json!({"id":"00000000000000000000000000000000","kind":"image","x":0,"y":0,
                    "dy":0,"text":"","quote":"","hint":"","mark":"none","image":args["image"],"aspect":args["aspect"]});
                if !valid_note(&check) {
                    return Err("Invalid annotation image".into());
                }
                Control::Image
            }
            _ => return Err("Unknown annotation tool".into()),
        };
        let document = self.annotation_target(tab)?;
        if self
            .live
            .get(&tab)
            .is_some_and(|live| live.annotations.busy && live.annotations.request)
        {
            return Err("Annotation paper is updating; try again".into());
        }
        let finishing = self.finish_annotation_first(tab, Finish::Tool(req, command))?;
        if let Some(live) = self.live.get_mut(&tab) {
            live.annotations.control_args = Some(args.clone());
        }
        if finishing {
            return Ok(None);
        }
        self.annotation_start(tab, document, Action::Control(req, command, false))?;
        self.wv_api_defer(req);
        Ok(None)
    }

    pub(super) fn wv_annotation_ruler(&self, args: &Value) -> Result<Option<Value>, String> {
        let tab = self.wv_page_target(&json!({}))?;
        if self.active != Some(tab) || !self.annotations_visible(tab) || self.pdf_export.is_some()
            || args["tab_id"].as_u64() != Some(tab.0)
        {
            return Err("Annotation ruler is not available".into());
        }
        let kind = args["kind"].as_str().filter(|s| matches!(*s, "split" | "edge"))
            .ok_or("Invalid ruler marker")?;
        let position = &args["position"];
        if !(kind == "edge" && position.is_null()) && !position.as_f64().is_some_and(|x| x.is_finite() && (0.0..=700000.0).contains(&x)) {
            return Err("Invalid ruler position".into());
        }
        let commit = args["commit"].as_bool().unwrap_or(false);
        let scroll = args["scroll"].as_f64().filter(|x| x.is_finite() && x.abs() <= 32.0).unwrap_or(0.0);
        self.annotation_notify(tab, &format!("globalThis.__riverPaperRuler?.({},{position},{commit},{scroll}); ''", json!(kind)));
        Ok(None)
    }

    pub(super) fn prepare_annotations_for_pdf(
        &mut self,
        id: u64,
        tab: TabId,
        document: DocumentKey,
    ) -> Result<bool, String> {
        if self.annotation_editor.as_ref().is_some_and(|editor| editor.tab == tab)
        {
            return Err("Save or close the annotation before exporting".into());
        }
        let url = &self.tabs.get(tab).ok_or("The page is not open")?.url;
        if !self.annotations_visible(tab)
            && self.store.page_note_usage(url).map_err(|e| e.to_string())?.is_empty()
        {
            return Ok(false);
        }
        self.annotation_start(tab, document, Action::Measure(id))?;
        Ok(true)
    }

    pub(super) fn restore_annotations_after_pdf(&mut self, tab: TabId, document: DocumentKey) {
        if self.ai.identity.current(tab.0) == Some(document) {
            let _ = self.annotation_start(tab, document, Action::Restore);
        }
    }

    pub(super) fn annotation_fit_width(&mut self, tab: TabId, request: u64) -> Result<(), String> {
        let document = self.annotation_target(tab)?;
        self.annotation_start(tab, document, Action::Fit(request))
    }

    pub(super) fn annotation_unfit(&self, tab: TabId) {
        self.annotation_notify(tab, "globalThis.__riverPaperUnfit?.(); ''");
    }

    pub(super) fn annotation_tick(&mut self) {
        if self.pdf_export.is_some() {
            return;
        }
        let visible_tabs: Vec<_> = self
            .live
            .iter()
            .filter_map(|(&tab, live)| {
                (live.annotations.visible && self.active != Some(tab)).then_some(tab)
            })
            .collect();
        for tab in visible_tabs {
            if let Ok(document) = self.annotation_target(tab) {
                let _ = self.annotation_start(tab, document, Action::Poll);
            }
        }
    }

    pub(super) fn annotation_input_tick(&mut self) {
        let Some(tab) = self.active else { return };
        if self.pdf_export.is_none() && self.annotations_visible(tab) {
            if let Ok(document) = self.annotation_target(tab) {
                let _ = self.annotation_start(tab, document, Action::Poll);
            }
        }
    }

    fn annotation_start(
        &mut self,
        tab: TabId,
        document: DocumentKey,
        action: Action,
    ) -> Result<(), String> {
        let live = self.live.get_mut(&tab).ok_or("The page is not loaded")?;
        if live.annotations.busy && (live.annotations.request || matches!(action, Action::Poll)) {
            return Err("Annotation paper is updating; try again".into());
        }
        live.annotations.busy = true;
        live.annotations.request = !action.is_background();
        let started = self.annotation_launch(tab, document, action);
        if started.is_err() {
            if let Some(live) = self.live.get_mut(&tab) {
                live.annotations.busy = false;
            }
        }
        started
    }

    fn annotation_launch(
        &self,
        tab: TabId,
        document: DocumentKey,
        action: Action,
    ) -> Result<(), String> {
        #[cfg(windows)]
        if self.live[&tab].annotations.world.is_none() {
            let proxy = self.proxy();
            return super::devtools::call(
                &self.live[&tab].webview,
                "Page.getFrameTree",
                &json!({}),
                move |result| {
                    let _ = proxy.send_event(AppMessage::Annotation(
                        tab,
                        document,
                        action,
                        Event::Frame(result),
                    ));
                },
            );
        }
        self.annotation_eval(tab, document, action)
    }

    fn annotation_eval(
        &self,
        tab: TabId,
        document: DocumentKey,
        action: Action,
    ) -> Result<(), String> {
        let live = self.live.get(&tab).ok_or("The page is not loaded")?;
        let url = &self.tabs.get(tab).ok_or("The page is not open")?.url;
        let operation = match action {
            Action::Toggle(_) if live.annotations.visible => "hide",
            Action::Toggle(_) => "show",
            Action::Control(_, _, false) => "control",
            Action::Control(_, _, true) => "refresh-control",
            Action::FinishHide(_, _) => "finish-hide",
            Action::Route(0) => "hide",
            Action::Route(_) => "finish-hide",
            Action::Resume => "show",
            Action::Poll => "poll",
            Action::Measure(_) => "measure",
            Action::Fit(_) => "fit",
            Action::Restore => "restore",
            Action::Refresh => "refresh",
            Action::CheckPdf(_) => "check-pdf",
        };
        let input = match operation {
            "show" | "measure" | "refresh" | "refresh-control" => self
                .store
                .page_notes(url)
                .map_err(|error| error.to_string())?,
            _ => Vec::new(),
        };
        let ack = match action {
            Action::FinishHide(_, revision) => revision,
            Action::Route(revision) => revision,
            _ => 0,
        };
        let paper = if matches!(operation, "show" | "measure") {
            self.store.page_paper(url).map_err(|e| e.to_string())?
        } else {
            None
        };
        let control = match action {
            Action::Control(_, command, _) => {
                json!([command.name(), live.annotations.control_args])
            }
            _ => Value::Null,
        };
        let args = json!([
            operation,
            url,
            input,
            ack,
            self.active == Some(tab),
            control,
            self.annotation_editor
                .as_ref()
                .is_none_or(|editor| editor.tab != tab),
            paper,
            self.tabs.get(tab).map_or(1.0, |tab| tab.zoom)
        ]);
        let init = if live.annotations.initialized {
            ""
        } else {
            SCRIPT
        };
        let image = if init.is_empty() { "" } else { IMAGE_SCRIPT };
        let expression =
            format!("{image}\n{init}\nJSON.stringify(globalThis.__riverPaper(...{args}))");
        let proxy = self.proxy();
        let reply = move |result| {
            let _ = proxy.send_event(AppMessage::Annotation(
                tab,
                document,
                action,
                Event::Done(result),
            ));
        };
        #[cfg(windows)]
        {
            let context = live
                .annotations
                .world
                .ok_or("Annotation context is unavailable")?;
            super::devtools::call(
                &live.webview,
                "Runtime.evaluate",
                &json!({
                    "expression": expression, "contextId": context, "returnByValue": true,
                }),
                move |result| {
                    reply(result.and_then(|raw| {
                        let result: Value =
                            serde_json::from_str(&raw).map_err(|error| error.to_string())?;
                        result["result"]["value"]
                            .as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| "Could not render annotation paper".into())
                    }));
                },
            )
        }
        #[cfg(target_os = "macos")]
        {
            crate::platform::macos::capture(&live.webview, &expression, reply);
            Ok(())
        }
    }

    pub(super) fn annotation_event(
        &mut self,
        tab: TabId,
        document: DocumentKey,
        action: Action,
        event: Event,
    ) {
        if self.ai.identity.current(tab.0) != Some(document) || !self.live.contains_key(&tab) {
            self.annotation_failure(
                action,
                "The page changed while opening annotation paper".into(),
            );
            return;
        }
        let result = match event {
            #[cfg(windows)]
            Event::Frame(raw) => raw.and_then(|raw| {
                let frame: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
                let frame_id = frame["frameTree"]["frame"]["id"]
                    .as_str()
                    .ok_or("Missing page frame")?;
                let proxy = self.proxy();
                super::devtools::call(
                    &self.live[&tab].webview,
                    "Page.createIsolatedWorld",
                    &json!({"frameId":frame_id,"worldName":"river.annotations"}),
                    move |result| {
                        let _ = proxy.send_event(AppMessage::Annotation(
                            tab,
                            document,
                            action,
                            Event::World(result),
                        ));
                    },
                )
            }),
            #[cfg(windows)]
            Event::World(raw) => raw.and_then(|raw| {
                let result: Value =
                    serde_json::from_str(&raw).map_err(|error| error.to_string())?;
                let world = result["executionContextId"]
                    .as_u64()
                    .ok_or("Could not isolate annotation paper")?;
                if let Some(live) = self.live.get_mut(&tab) {
                    live.annotations.world = Some(world);
                }
                self.annotation_eval(tab, document, action)
            }),
            Event::Done(raw) => {
                if let Some(live) = self.live.get_mut(&tab) {
                    if !action.is_background() || !live.annotations.request {
                        live.annotations.busy = false;
                        live.annotations.request = false;
                    }
                }
                raw.and_then(|raw| self.annotation_done(tab, document, action, &raw))
            }
        };
        if let Err(error) = result {
            if let Some(live) = self.live.get_mut(&tab) {
                if !action.is_background() || !live.annotations.request {
                    live.annotations.busy = false;
                    live.annotations.request = false;
                }
                if matches!(action, Action::Route(_) | Action::Resume) {
                    live.annotations.pending_route = None;
                }
            }
            self.annotation_failure(action, error);
        }
        self.annotation_route_drain(tab);
    }

    fn annotation_failure(&mut self, action: Action, error: String) {
        match action {
            Action::Toggle(req) | Action::FinishHide(req, _) | Action::Control(req, _, _) => {
                self.wv_reply_err(req, error)
            }
            Action::Measure(req) | Action::CheckPdf(req) => {
                self.wv_pdf_export_event(req, super::pdf_export::Event::MeasureFailed(error))
            }
            Action::Fit(_) => self.emit("shell.toast", json!({"text":error})),
            _ => self.note(format!("Annotation paper: {error}")),
        }
    }

    fn annotation_done(
        &mut self,
        tab: TabId,
        document: DocumentKey,
        action: Action,
        raw: &str,
    ) -> Result<(), String> {
        if raw.len() > MAX_REPLY {
            return Err("Annotation changes are too large".into());
        }
        let result: Value = serde_json::from_str(raw).map_err(|error| error.to_string())?;
        if let Some(error) = result["error"].as_str() {
            return Err(error.into());
        }
        if let Some(live) = self.live.get_mut(&tab) {
            live.annotations.initialized = true;
        }
        let url = self
            .tabs
            .get(tab)
            .ok_or("The page is not open")?
            .url
            .clone();
        if let Some(paper) = result["paper"].as_array() {
            let cover = paper
                .first()
                .and_then(Value::as_f64)
                .filter(|n| (0.0..=1.0).contains(n));
            let opacity = paper.get(1).and_then(Value::as_u64).filter(|n| *n <= 100);
            let (cover, opacity) = cover
                .zip(opacity)
                .ok_or("Invalid annotation paper settings")?;
            let auto = paper.get(2).and_then(Value::as_bool).unwrap_or(false);
            let right_edge = match paper.get(3) {
                None | Some(Value::Null) => None,
                Some(value) => Some(value.as_f64().filter(|n| (1.0..=700_000.0).contains(n))
                    .ok_or("Invalid annotation paper right edge")?),
            };
            if let Err(error) = self.store.save_page_paper(&url, cover, opacity, auto, right_edge) {
                self.annotation_save_failed(tab);
                return Err(error.to_string());
            }
        }
        if let Some(changes) = result["changes"].as_array().filter(|c| !c.is_empty()) {
            if changes.len() > MAX_NOTES * 2 {
                return Err("Too many annotation changes".into());
            }
            let changes = changes
                .iter()
                .map(|change| {
                    let id = note_id(&change["id"])
                        .ok_or("Invalid annotation ID")?
                        .to_owned();
                    if change["removed"] == true {
                        Ok((id, None))
                    } else {
                        if !valid_note(change) {
                            return Err("Invalid annotation data");
                        }
                        Ok((id, Some(change.to_string())))
                    }
                })
                .collect::<Result<Vec<_>, _>>()?;
            if let Err(error) = self.save_annotation_changes(&url, &changes) {
                self.annotation_save_failed(tab);
                return Err(error);
            }
        }
        let revision = result["revision"].as_u64().unwrap_or(0);
        if revision != 0 {
            self.annotation_ack(tab, revision);
        }
        match action {
            Action::Toggle(req) | Action::FinishHide(req, _) if result["hiding"] == true => {
                if let Err(error) =
                    self.annotation_start(tab, document, Action::FinishHide(req, revision))
                {
                    self.annotation_failure(Action::FinishHide(req, revision), error);
                }
            }
            Action::Route(_) if result["hiding"] == true => {
                self.annotation_start(tab, document, Action::Route(revision))?;
            }
            Action::Route(_) => self.annotation_route_complete(tab, true),
            Action::Resume => {
                if let Some(live) = self.live.get_mut(&tab) { live.annotations.visible = result["visible"] == true; }
                if self.active == Some(tab) { self.apply_layout(); self.annotation_emit_mode(tab, &result); }
                self.emit_tabs();
            }
            Action::Toggle(req) | Action::FinishHide(req, _) => {
                if let Some(live) = self.live.get_mut(&tab) {
                    live.annotations.visible = result["visible"] == true;
                }
                if self.active == Some(tab) { self.apply_layout(); }
                if self.active == Some(tab) && result["visible"] == true {
                    self.ai_hide_toolbar();
                }
                self.emit_tabs();
                if let Some(live) = self.live.get(&tab) {
                    let _ = live.webview.focus();
                }
                if result["visible"] == true {
                    self.annotation_emit_mode(tab, &result);
                }
                self.wv_reply_ok(req, json!({"visible":result["visible"]}));
            }
            Action::Control(req, _, _) => {
                self.annotation_emit_mode(tab, &result);
                if valid_note(&result["edit"]["note"]) && self.active == Some(tab) {
                    self.annotation_edit(tab, document, result["edit"].clone());
                } else if let Some(live) = self.live.get(&tab) {
                    let _ = live.webview.focus();
                }
                self.wv_reply_ok(
                    req,
                    json!({"mode":result["mode"],"status":result["status"]}),
                );
            }
            Action::Measure(req) | Action::CheckPdf(req)
                if result["pending"] == true || result["more"] == true =>
            {
                let proxy = self.proxy();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                    let _ = proxy.send_event(AppMessage::AnnotationPdfReady(tab, document, req));
                });
            }
            Action::Measure(req) | Action::CheckPdf(req) => {
                self.wv_pdf_export_event(
                    req,
                    super::pdf_export::Event::Measured(
                        json!(json!({
                            "width":result["width"],"height":result["height"]
                        })
                        .to_string())
                        .to_string(),
                    ),
                );
            }
            Action::Fit(request) => {
                if self.active == Some(tab) && self.zoom_request == request && self.annotations_visible(tab) {
                    self.measure_fit_width(tab, 1.0, 0)?;
                } else {
                    self.annotation_unfit(tab);
                }
            }
            Action::Poll if self.active == Some(tab) => {
                self.annotation_emit_mode(tab, &result);
                if valid_note(&result["edit"]["note"]) {
                    self.annotation_edit(tab, document, result["edit"].clone());
                }
                if result["clickedOutside"] == true
                    && self
                        .annotation_editor
                        .as_ref()
                        .is_some_and(|editor| editor.tab == tab && editor.note["kind"] != "image")
                {
                    self.emit_raw("overlay", "annotation.finish", json!({}));
                }
            }

            _ => {}
        }
        Ok(())
    }

    fn annotation_emit_mode(&mut self, tab: TabId, result: &Value) {
        let changed = self.live.get_mut(&tab).is_some_and(|live| {
            let changed = live.annotations.ribbon_needs_sync || result["ui_changed"] == true;
            live.annotations.ribbon_needs_sync = false;
            changed
        });
        if self.active == Some(tab) && changed {
            self.emit_raw(
                "shell",
                "annotation.mode",
                json!({
                    "tab_id":tab.0,"mode":result["mode"],"status":result["status"],
                    "color":result["color"],"weight":result["weight"],
                    "opacity":result["opacity"], "ruler":result["ruler"]
                }),
            );
        }
    }

    fn annotation_ack(&self, tab: TabId, revision: u64) {
        self.annotation_notify(tab, &format!("globalThis.__riverPaperAck({revision}); ''"));
    }

    fn annotation_save_failed(&self, tab: TabId) {
        self.annotation_notify(tab, "globalThis.__riverPaperSaveFailed(); ''");
    }

    fn annotation_notify(&self, tab: TabId, script: &str) {
        let Some(live) = self.live.get(&tab) else {
            return;
        };
        #[cfg(windows)]
        if let Some(context) = live.annotations.world {
            let _ = super::devtools::call(
                &live.webview,
                "Runtime.evaluate",
                &json!({"expression":script,"contextId":context}),
                |_| {},
            );
        }
        #[cfg(target_os = "macos")]
        crate::platform::macos::capture(&live.webview, script, |_| {});
    }

    pub(super) fn annotation_pdf_ready(&mut self, tab: TabId, document: DocumentKey, req: u64) {
        if self
            .pdf_export
            .as_ref()
            .is_some_and(|job| job.matches_annotation(req, tab, document))
            && self.ai.identity.current(tab.0) == Some(document)
        {
            if let Err(error) = self.annotation_start(tab, document, Action::CheckPdf(req)) {
                self.annotation_failure(Action::CheckPdf(req), error);
            }
        }
    }

    fn save_annotation_changes(
        &mut self,
        url: &str,
        changes: &[(String, Option<String>)],
    ) -> Result<(), String> {
        let mut usage = self
            .store
            .page_note_usage(url)
            .map_err(|error| error.to_string())?;
        for (id, value) in changes {
            if let Some(value) = value {
                usage.insert(id.clone(), value.len());
            } else {
                usage.remove(id);
            }
        }
        if usage.len() > MAX_NOTES || usage.values().sum::<usize>() > MAX_PAGE_BYTES {
            return Err(
                "This page's annotation storage is full; remove a note or image first".into(),
            );
        }
        self.store
            .save_page_notes(url, changes)
            .map_err(|error| error.to_string())
    }

    fn annotation_edit(&mut self, tab: TabId, document: DocumentKey, edit: Value) {
        if self.annotation_editor.is_some()
            || !matches!(self.overlay_rect, Overlay::Closed) && !self.ai.toolbar_open
        {
            return;
        }
        let area = self.tab_geom(tab).0;
        let zoom = self.tabs.get(tab).map_or(1.0, |tab| tab.zoom);
        let note = edit["note"].clone();
        let image = note["kind"] == "image";
        let caret_only = !image && edit["existing"] != true && note["text"] == "";
        let min_width = if image { 190 } else { (24.0 * zoom).round().max(16.0) as i32 };
        let max_width = if image { 1000 } else { (3000.0 * zoom).round().max(f64::from(min_width)) as i32 };
        let min_height = if image { 154 } else { (54.0 * zoom).round().clamp(16.0, 650.0) as i32 };
        let expanded_width = ((edit["width"].as_f64().unwrap_or(230.0) * zoom) as i32)
            .clamp(min_width, max_width)
            .min(area.w);
        let expanded_height = ((edit["height"].as_f64().unwrap_or(110.0) * zoom) as i32)
            .clamp(min_height, 650)
            .min(area.h);
        let width = if caret_only { ((6.0 * zoom).round().max(4.0) as i32).min(area.w) } else { expanded_width };
        let height = if caret_only { ((22.0 * zoom).round().max(16.0) as i32).min(area.h) } else { expanded_height };
        if width < if caret_only { 4 } else { min_width } || height < if caret_only { 16 } else { min_height } {
            return;
        }
        let x = (edit["left"].as_f64().unwrap_or(0.0) * zoom) as i32;
        let y = (edit["top"].as_f64().unwrap_or(0.0) * zoom) as i32;
        let x = area.x + x.clamp(0, area.w - width);
        let y = area.y + y.clamp(0, area.h - height);
        let Some(url) = self.tabs.get(tab).map(|page| page.url.clone()) else {
            return;
        };
        let mut nonce = [0u8; 16];
        if getrandom::fill(&mut nonce).is_err() {
            return;
        }
        let scroll_x = edit["scrollX"].as_f64().unwrap_or(0.0).clamp(0.0, 700_000.0);
        let scroll_y = edit["scrollY"].as_f64().unwrap_or(0.0).clamp(0.0, 700_000.0);
        let note_top = edit["noteTop"].as_f64().unwrap_or(0.0);
        let original_y = (note_top + scroll_y).clamp(0.0, 700_000.0);
        let note_offset_y = ((note_top * zoom) as i32 - (y - area.y)).max(0);
        let original_dy = note["dy"].as_f64().unwrap_or(0.0);
        self.annotation_editor = Some(Editor {
            tab,
            document,
            url,
            note,
            existing: edit["existing"] == true,
            session: nonce.iter().map(|b| format!("{b:02x}")).collect(),
            resized_width: None,
            scroll_x,
            scroll_y,
            original_y,
            original_dy,
            moved_position: None,
            caret_only,
            caret: edit["caret"].as_u64().map(|value| value.min(16_000) as usize),
            zoom,
            expanded_width,
            note_offset_y,
            #[cfg(windows)]
            move_anchor: None,
            finish: None,
        });
        self.ai.toolbar_open = false;
        self.place_overlay(
            Overlay::Anchored {
                x,
                y,
                w: width,
                h: height,
            },
            "annotation",
            true,
        );
        if let Some(payload) = self.annotation_editor_payload() {
            self.emit_raw("overlay", "annotation.edit", payload);
        }
    }

    pub(super) fn wv_annotation_fit(&mut self, args: &Value) -> Result<Option<Value>, String> {
        let editor = self
            .annotation_editor
            .as_ref()
            .filter(|editor| editor.note["kind"].as_str().unwrap_or("text") == "text")
            .ok_or("The text editor is no longer open")?;
        if args["session"].as_str() != Some(editor.session.as_str()) {
            return Err("The note editor changed".into());
        }
        let requested_height = args["height"].as_i64();
        let requested_width = args["width"].as_i64();
        let move_x = args["moveX"].as_i64();
        let move_y = args["moveY"].as_i64();
        let expand = args["expand"] == true;
        if expand && !editor.caret_only {
            return Err("The text editor is already expanded".into());
        }
        if !expand && requested_height.is_none() && requested_width.is_none() && move_x.is_none() && move_y.is_none() {
            return Err("Missing editor size".into());
        }
        let Overlay::Anchored { x, y, w, h } = self.overlay_rect else {
            return Err("The note editor is no longer open".into());
        };
        let tab = editor.tab;
        let area = self.tab_geom(tab).0;
        let zoom = editor.zoom;
        let expanded_width = editor.expanded_width;
        let min_height = (54.0 * zoom).round().clamp(16.0, 650.0) as i32;
        let min_width = (24.0 * zoom).round().max(16.0) as i32;
        let max_width = (3000.0 * zoom).round().max(f64::from(min_width)) as i64;
        let inset_x = (11.0 * zoom).round() as i32;
        let inset_y = (19.0 * zoom).round() as i32;
        let text_top = (7.0 * zoom).round() as i32;
        let height = if expand { min_height.min(area.h) } else { requested_height.map_or(h, |requested| {
            (requested.clamp(i64::from(min_height), 650) as i32).min((area.y + area.h - y).max(0))
        }) };
        let width = if expand {
            let left = (x - inset_x).max(area.x);
            let available = (area.x + area.w - left).max(min_width.min(area.w));
            expanded_width.min(available)
        } else { requested_width.map_or(w, |requested| {
            (requested.clamp(i64::from(min_width), max_width) as i32).min((area.x + area.w - x).max(0))
        }) };
        let mut next_x = (i64::from(x) + if expand { -i64::from(inset_x) } else { move_x.unwrap_or(0).clamp(-3000, 3000) })
            .clamp(i64::from(area.x), i64::from((area.x + area.w - width).max(area.x))) as i32;
        let mut next_y = (i64::from(y) + if expand { -i64::from(inset_y) } else { move_y.unwrap_or(0).clamp(-3000, 3000) })
            .clamp(i64::from(area.y), i64::from((area.y + area.h - height).max(area.y))) as i32;
        #[cfg(windows)]
        if let (Some(sequence), Some(start_x), Some(start_y), Some(window)) = (
            args["moveSequence"].as_i64(),
            args["moveStartX"].as_f64(),
            args["moveStartY"].as_f64(),
            self.window.as_ref(),
        ) {
            use windows::Win32::Foundation::POINT;
            use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
            let scale = window.scale_factor();
            if let Ok(origin) = window.inner_position() {
                let anchor = editor.move_anchor.filter(|anchor| anchor.0 == sequence).unwrap_or((
                    sequence, x, y,
                    f64::from(origin.x) + (f64::from(x) + start_x) * scale,
                    f64::from(origin.y) + (f64::from(y) + start_y) * scale,
                ));
                let mut cursor = POINT::default();
                if unsafe { GetCursorPos(&mut cursor) }.is_ok() {
                    next_x = (f64::from(anchor.1) + (f64::from(cursor.x) - anchor.3) / scale).round()
                        .clamp(f64::from(area.x), f64::from((area.x + area.w - width).max(area.x))) as i32;
                    next_y = (f64::from(anchor.2) + (f64::from(cursor.y) - anchor.4) / scale).round()
                        .clamp(f64::from(area.y), f64::from((area.y + area.h - height).max(area.y))) as i32;
                    if let Some(editor) = &mut self.annotation_editor {
                        editor.move_anchor = Some(anchor);
                    }
                }
            }
        }
        if height > 0 && width > 0 && (height != h || width != w || next_x != x || next_y != y) {
            if width != w && (!expand || width != expanded_width) {
                if let Some(editor) = &mut self.annotation_editor {
                    editor.resized_width = Some((f64::from(width) / zoom).clamp(16.0, 3000.0));
                }
            }
            if expand || next_x != x || next_y != y {
                if let Some(editor) = &mut self.annotation_editor {
                    if expand {
                        editor.caret_only = false;
                        editor.note_offset_y = ((y - text_top).max(area.y) - next_y).max(0);
                    }
                    let doc_x = (editor.scroll_x + f64::from(next_x - area.x) / zoom).clamp(0.0, 700_000.0);
                    let doc_y = (editor.scroll_y + f64::from(next_y - area.y + editor.note_offset_y) / zoom).clamp(0.0, 700_000.0);
                    let dy = (editor.original_dy + doc_y - editor.original_y).clamp(-700_000.0, 700_000.0);
                    editor.moved_position = Some((doc_x, doc_y, dy));
                }
            }
            self.overlay_rect = Overlay::Anchored { x: next_x, y: next_y, w: width, h: height };
            if let Some(overlay) = self.overlay.as_ref() {
                let l = self.layout();
                let _ = overlay.set_bounds(crate::layout::rect(
                    l.overlay_x,
                    l.overlay_y,
                    l.overlay_w,
                    l.overlay_h,
                ));
            }
        }
        Ok(None)
    }

    pub(super) fn wv_annotation_selection(&mut self, args: &Value) -> Result<Option<Value>, String> {
        let editor = self.annotation_editor.as_ref().ok_or("The note editor is no longer open")?;
        if args["session"].as_str() != Some(editor.session.as_str()) {
            return Err("The note editor changed".into());
        }
        let tab = editor.tab;
        if self.active != Some(tab) || self.ai.identity.current(tab.0) != Some(editor.document) {
            return Err("The annotated page changed".into());
        }
        let text = args["text"].as_str().filter(|text| text.len() <= 64_000)
            .ok_or("Invalid selection")?;
        self.ai_on_selection(tab, crate::ai::session::Selection {
            text: text.to_owned(), rect: None, annotation: true,
        });
        Ok(None)
    }

    pub(super) fn wv_annotation_commit(&mut self, args: &Value) -> Result<Option<Value>, String> {
        let editor = self
            .annotation_editor
            .as_ref()
            .ok_or("The note editor is no longer open")?;
        if args["session"].as_str() != Some(editor.session.as_str()) {
            return Err("The note editor changed".into());
        }
        let draft = args["draft"] == true;
        if draft
            && (editor.note["kind"] == "image"
                || args["image"].is_string()
                || args["delete"] == true)
        {
            return Err("Only text can be autosaved".into());
        }
        let tab = editor.tab;
        let document = editor.document;
        let url = self
            .tabs
            .get(tab)
            .ok_or("The page is not open")?
            .url
            .clone();
        if self.ai.identity.current(tab.0) != Some(document) || url != editor.url {
            return Err("The annotated page changed".into());
        }
        let mut note = editor.note.clone();
        let id = note_id(&note["id"]).ok_or("Invalid note")?.to_owned();
        let change = if args["delete"] == true {
            (id, None)
        } else {
            if let Some(image) = args["image"].as_str() {
                let aspect = args["aspect"].as_f64().ok_or("Missing image dimensions")?;
                note["kind"] = json!("image");
                note["image"] = json!(image);
                note["aspect"] = json!(aspect);
                note["h"] = Value::Null;
            }
            if let Some(text) = args["text"].as_str() {
                note["text"] = json!(text.trim_end());
            }
            if let Some(width) = editor.resized_width {
                note["w"] = json!(width);
            }
            if let Some((x, y, dy)) = editor.moved_position {
                note["x"] = json!(x);
                note["absoluteX"] = json!(true);
                note["y"] = json!(y);
                note["dy"] = json!(dy);
            }
            if !valid_note(&note) {
                return Err("The note or image is too large, empty, or invalid".into());
            }
            let empty = note["kind"] != "image" && note["text"] == "" && note["mark"] == "none";
            (id, (!empty).then(|| note.to_string()))
        };
        let changed = note != editor.note || args["delete"] == true;
        if changed {
            if let Err(error) = self.save_annotation_changes(&url, &[change]) {
                if let Some(req) = self
                    .annotation_editor
                    .as_mut()
                    .and_then(|editor| editor.finish.take())
                {
                    if let Some(req) = req.request() {
                        self.wv_reply_err(req, error.clone());
                    } else {
                        self.emit("shell.toast", json!({"text":error}));
                    }
                }
                return Err(error);
            }
        }
        if draft {
            if changed {
                if let Some(editor) = &mut self.annotation_editor {
                    editor.note = note;
                }
            }
            return Ok(None);
        }
        let finish = self
            .annotation_editor
            .as_mut()
            .and_then(|editor| editor.finish.take());
        self.close_annotation_overlay(args["blur"] != true);
        if let Some(finish) = finish {
            let result = match finish {
                Finish::Hide(req) => self.annotation_start(tab, document, Action::Toggle(req)),
                Finish::Export(req) => self.export_pdf_tab(req, tab).map(|_| ()),
                Finish::Remember(req) => self.remember_page_tab(req, tab).map(|_| ()),
                Finish::Fit => self.wv_page_zoom_fit(tab),
                Finish::AskAi => {
                    let result = self.annotation_start(tab, document, Action::Refresh);
                    self.ai_open_ask();
                    result
                }
                Finish::Tool(req, command) => {
                    self.annotation_start(tab, document, Action::Control(req, command, true))
                }
                Finish::Route => { self.annotation_route_drain(tab); Ok(()) }
            };
            if let Err(error) = result {
                if let Some(req) = finish.request() {
                    self.wv_reply_err(req, error);
                } else {
                    self.emit("shell.toast", json!({"text":error}));
                }
            }
        } else {
            let _ = self.annotation_start(tab, document, Action::Refresh);
        }
        Ok(None)
    }
}
