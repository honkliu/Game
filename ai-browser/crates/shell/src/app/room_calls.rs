//! Room calls from the toolbar: the room/token box, name box and join icon before ⚙ (`app.js`).
//!
//! A call is KanKan's call page (see `crate::room`), opened where the user is: an existing call
//! switches room, the focused canvas cell gets the call on top of its page, a web page or new
//! tab turns into the call, and anything else (Settings, files…) keeps its tab while the call
//! opens in a new one.

use serde_json::{json, Value};

use super::AppState;
use crate::tabs::TabId;

impl AppState {
    /// `shell_ui.shortcut room_join {room, token, name}` from the toolbar; the name is kept
    /// in settings for the next call.
    pub(super) fn wv_room_join(&mut self, args: &Value) -> Result<Option<Value>, String> {
        let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
        let (room, token) = (text("room"), text("token"));
        crate::room::call_url(&self.settings.room_server, &room, &token, "")?;
        if let Some(name) = args.get("name").filter(|n| n.is_string()) {
            let before = self.settings.room_name.clone();
            self.settings.apply("room_name", name).map_err(|e| e.to_string())?;
            if self.settings.room_name != before {
                self.save_settings();
                self.emit("state.settings", self.wv_settings_state_get());
            }
        }
        let url = crate::room::call_url(&self.settings.room_server, &room, &token, &self.settings.room_name)?;
        let tab = self.room_join_target(&url);
        Ok(Some(json!({ "tab_id": tab.0, "url": url })))
    }

    fn room_join_target(&mut self, url: &str) -> TabId {
        let server = &self.settings.room_server;
        let existing = self.tabs.tabs().iter().find(|t| crate::room::is_call_url(server, &t.url)).map(|t| t.id);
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
}
