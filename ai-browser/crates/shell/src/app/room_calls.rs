//! Room calls from the toolbar: the room/token box, name box and join icon before ⚙ (`app.js`).
//!
//! A call is a page like any other (`native://room?…`, see `crate::room`), shown where the
//! user is: an existing call switches room, the focused canvas cell gets the call on top of
//! its page, a web page or new tab turns into the call, and anything else (Settings, files…)
//! keeps its tab while the call opens next to it. Leave puts back what was there.

use serde_json::{json, Value};

use super::AppState;
use crate::host;
use crate::tabs::TabId;

impl AppState {
    /// `shell_ui.shortcut room_join {room, token, name}` from the toolbar; the name is kept
    /// in settings for the next call.
    pub(super) fn wv_room_join(&mut self, args: &Value) -> Result<Option<Value>, String> {
        let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
        let url = crate::room::room_url(&text("room"), &text("token"))?;
        if let Some(name) = args.get("name").filter(|n| n.is_string()) {
            let before = self.settings.room_name.clone();
            self.settings.apply("room_name", name).map_err(|e| e.to_string())?;
            if self.settings.room_name != before {
                self.save_settings();
                self.emit("state.settings", self.wv_settings_state_get());
            }
        }
        let tab = self.room_join_target(&url);
        Ok(Some(json!({ "tab_id": tab.0, "url": url })))
    }

    fn room_join_target(&mut self, url: &str) -> TabId {
        let existing = self.tabs.tabs().iter().find(|t| crate::room::is_room_url(&t.url)).map(|t| t.id);
        if let Some(tab) = existing {
            self.wv_page_navigate(tab, url, false);
            self.wv_tab_activate(tab);
            return tab;
        }
        if let Some(canvas) = self.canvas_shown {
            if let Some(cell) = self.canvas_of(canvas).map(|cv| cv.focus) {
                self.wv_canvas_popup_open(canvas, cell, url);
                if let Some(page) = self.canvas_of(canvas).and_then(|cv| cv.cells.get(cell).copied().flatten()) {
                    return page;
                }
            }
        }
        if let Some(tab) = self.active.filter(|t| self.tabs.get(*t).is_some_and(|t| crate::room::can_host(&t.url))) {
            self.wv_page_navigate(tab, url, false);
            return tab;
        }
        self.wv_tab_open(url, self.active, true)
    }

    /// `{room_call: "left"}` from the call page: put back what the call replaced.
    pub(super) fn room_probe(&mut self, tab: TabId, raw: &str) -> bool {
        if raw.len() > 256 {
            return false;
        }
        let Ok(value) = serde_json::from_str::<Value>(raw) else { return false };
        if value.get("room_call").and_then(Value::as_str) != Some("left") {
            return false;
        }
        let trusted = self.tabs.get(tab).is_some_and(|t| crate::room::is_room_url(&t.url))
            && self.live.get(&tab).and_then(|l| l.webview.url().ok())
                .is_some_and(|u| host::is_internal_page(&u, crate::room::PAGE));
        if !trusted {
            return true;
        }
        match self.room_return.get(&tab).cloned() {
            Some(previous) => self.wv_page_navigate(tab, &previous, false),
            None => self.wv_tab_close(tab),
        }
        true
    }
}
