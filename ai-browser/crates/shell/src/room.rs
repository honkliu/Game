//! Room calls in a tab: `native://room?room=<id>&token=<t>` shows the call for that room
//! (`pages/room.html`). Everyone who joins the same room id (and token) sees and hears
//! everyone else; the room server only introduces the participants.

use crate::tabs::NEWTAB_URL;

const PREFIX: &str = "native://room?";
pub const PAGE: &str = "room.html";

/// 5–6 lowercase letters or digits, like KanKan's generated room ids.
pub fn valid_room(room: &str) -> bool {
    (5..=6).contains(&room.len()) && room.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Optional, at most 4 lowercase letters or digits.
pub fn valid_token(token: &str) -> bool {
    token.len() <= 4 && token.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

pub fn room_url(room: &str, token: &str) -> Result<String, String> {
    if !valid_room(room) {
        return Err("Room id must be 5–6 lowercase letters or digits.".into());
    }
    if !valid_token(token) {
        return Err("Token must be at most 4 letters or digits.".into());
    }
    Ok(if token.is_empty() { format!("{PREFIX}room={room}") } else { format!("{PREFIX}room={room}&token={token}") })
}

/// The room id and token of a room URL; `None` for anything else.
pub fn parse(url: &str) -> Option<(String, String)> {
    let query = url.strip_prefix(PREFIX)?;
    let (mut room, mut token) = (None, None);
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("room", v)) if room.is_none() => room = Some(v),
            Some(("token", v)) if token.is_none() => token = Some(v),
            _ => return None,
        }
    }
    let (room, token) = (room?, token.unwrap_or(""));
    (valid_room(room) && valid_token(token)).then(|| (room.to_string(), token.to_string()))
}

pub fn is_room_url(url: &str) -> bool {
    parse(url).is_some()
}

/// The bundled call page for a room URL, told which room server to use and the user's name
/// (left out when empty, so the page makes one up).
pub fn asset_url(url: &str, server: &str, name: &str) -> Option<String> {
    let (room, token) = parse(url)?;
    let encode = |s| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC);
    let name = if name.is_empty() { String::new() } else { format!("&name={}", encode(name)) };
    Some(format!("asset://shell/pages/{PAGE}#server={}&room={room}&token={token}{name}", encode(server)))
}

/// The `native://room` URL a loaded call page stands for; `None` for anything else.
pub fn page_room_url(page_url: &str) -> Option<String> {
    if !crate::host::is_internal_page(page_url, PAGE) {
        return None;
    }
    let (_, fragment) = page_url.split_once('#')?;
    let (mut room, mut token) = ("", "");
    for pair in fragment.split('&') {
        match pair.split_once('=') {
            Some(("room", v)) => room = v,
            Some(("token", v)) => token = v,
            _ => {}
        }
    }
    room_url(room, token).ok()
}

/// Whether a tab showing `url` takes the call itself. Web pages, the new-tab page and an
/// existing call do; other internal pages (settings, files, …) keep their tab.
pub fn can_host(url: &str) -> bool {
    url == NEWTAB_URL || is_room_url(url) || !url.starts_with("native://")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_urls_round_trip_and_reject_anything_malformed() {
        assert_eq!(room_url("abc123", "").unwrap(), "native://room?room=abc123");
        assert_eq!(room_url("abc12", "x9").unwrap(), "native://room?room=abc12&token=x9");
        assert_eq!(parse("native://room?room=abc123&token=x9"), Some(("abc123".into(), "x9".into())));
        assert_eq!(parse("native://room?room=abc123"), Some(("abc123".into(), String::new())));
        for bad in [
            "native://room", "native://room?", "native://room?room=ABC123", "native://room?room=abcd",
            "native://room?room=abc1234", "native://room?room=abc123&token=abcde", "native://room?room=abc123&x=1",
            "native://room?room=abc123&room=def456", "native://room?room=abc%31", "https://room?room=abc123",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert!(room_url("ab", "").is_err());
        assert!(room_url("abc123", "toolong").is_err());
        assert!(room_url("abc123", "A1").is_err());
    }

    #[test]
    fn the_call_page_gets_the_room_and_an_encoded_server() {
        assert_eq!(
            asset_url("native://room?room=abc123&token=x9", "http://localhost:5001", "").unwrap(),
            "asset://shell/pages/room.html#server=http%3A%2F%2Flocalhost%3A5001&room=abc123&token=x9"
        );
        assert_eq!(
            asset_url("native://room?room=abc123", "https://e.com", "小 &=").unwrap(),
            "asset://shell/pages/room.html#server=https%3A%2F%2Fe%2Ecom&room=abc123&token=&name=%E5%B0%8F%20%26%3D"
        );
        assert_eq!(asset_url("native://settings", "http://localhost:5001", ""), None);
        for loaded in [
            "asset://shell/pages/room.html#server=x&room=abc123&token=x9",
            "https://asset.shell/pages/room.html#server=x&room=abc123&token=x9&name=Bob",
        ] {
            assert_eq!(page_room_url(loaded).as_deref(), Some("native://room?room=abc123&token=x9"));
        }
        assert_eq!(page_room_url("https://asset.shell/pages/room.html#room=BAD"), None);
        assert_eq!(page_room_url("https://example.com/room.html#room=abc123"), None);
    }

    #[test]
    fn web_pages_and_new_tabs_host_a_call_but_internal_pages_do_not() {
        for url in ["https://example.com/", "file:///C:/a.pdf", NEWTAB_URL, "native://room?room=abc123"] {
            assert!(can_host(url), "{url}");
        }
        for url in ["native://settings", "native://files?path=C%3A%5C", "native://canvas"] {
            assert!(!can_host(url), "{url}");
        }
    }
}
