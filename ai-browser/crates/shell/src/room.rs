//! Room calls: a call is KanKan's call page, `<room server>/square?room=<id>[&token=<t>][&name=<n>]`,
//! which joins the room as soon as it opens. River only builds and recognizes that link.

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

use crate::tabs::NEWTAB_URL;

/// 5–6 lowercase letters or digits, like KanKan's generated room ids.
fn valid_room(room: &str) -> bool {
    (5..=6).contains(&room.len()) && room.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Optional, at most 4 lowercase letters or digits.
fn valid_token(token: &str) -> bool {
    token.len() <= 4 && token.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// The link that joins a room; an empty token or name is left out.
pub fn call_url(server: &str, room: &str, token: &str, name: &str) -> Result<String, String> {
    if !valid_room(room) {
        return Err("Room id must be 5–6 lowercase letters or digits.".into());
    }
    if !valid_token(token) {
        return Err("Token must be at most 4 letters or digits.".into());
    }
    let mut url = format!("{}?room={room}", form_url(server));
    if !token.is_empty() {
        url.push_str(&format!("&token={token}"));
    }
    if !name.is_empty() {
        url.push_str(&format!("&name={}", utf8_percent_encode(name, NON_ALPHANUMERIC)));
    }
    Ok(url)
}

/// The call page without a room: a form that joins nothing by itself.
pub fn form_url(server: &str) -> String {
    format!("{server}/square")
}

fn query<'a>(server: &str, url: &'a str) -> Option<&'a str> {
    url.strip_prefix(server)?.strip_prefix("/square")?.trim_start_matches('/').strip_prefix('?')
}

/// Whether opening `url` joins a call on this room server.
pub fn is_call_url(server: &str, url: &str) -> bool {
    query(server, url).is_some_and(|q| q.split('&').any(|p| p.strip_prefix("room=").is_some_and(|v| !v.is_empty())))
}

/// A call link without the user's name, so it can be shown and shared; `None` for other pages.
pub fn without_name(server: &str, url: &str) -> Option<String> {
    if !is_call_url(server, url) {
        return None;
    }
    let kept: Vec<&str> = query(server, url)?.split('&').filter(|p| !p.starts_with("name=")).collect();
    Some(format!("{}?{}", form_url(server), kept.join("&")))
}

/// Whether a tab showing `url` takes the call itself. Web pages (a call too) and the new-tab
/// page do; other internal pages (settings, files, …) keep their tab.
pub fn can_host(url: &str) -> bool {
    url == NEWTAB_URL || !url.starts_with("native://")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://e.com";

    #[test]
    fn call_links_carry_the_room_and_only_what_was_typed() {
        assert_eq!(call_url(SERVER, "abc123", "", "").unwrap(), "https://e.com/square?room=abc123");
        assert_eq!(
            call_url(SERVER, "abc12", "x9", "小 &=").unwrap(),
            "https://e.com/square?room=abc12&token=x9&name=%E5%B0%8F%20%26%3D"
        );
        for (room, token) in [("ab", ""), ("abc1234", ""), ("ABC123", ""), ("abc123", "toolong"), ("abc123", "A1")] {
            assert!(call_url(SERVER, room, token, "").is_err(), "{room}/{token}");
        }
    }

    #[test]
    fn only_links_that_join_on_this_server_are_calls() {
        assert!(is_call_url(SERVER, "https://e.com/square?room=abc123&token=x9&name=Bob"));
        for url in [
            "https://e.com/square", "https://e.com/square?room=", "https://e.com/squares?room=abc123",
            "https://e.com.evil.com/square?room=abc123", "https://other.com/square?room=abc123", "native://settings",
        ] {
            assert!(!is_call_url(SERVER, url), "{url}");
            assert_eq!(without_name(SERVER, url), None, "{url}");
        }
    }

    #[test]
    fn the_shown_link_drops_only_the_name() {
        assert_eq!(
            without_name(SERVER, "https://e.com/square?room=abc123&token=x9&name=Bob").unwrap(),
            "https://e.com/square?room=abc123&token=x9"
        );
    }

    #[test]
    fn web_pages_and_new_tabs_host_a_call_but_internal_pages_do_not() {
        for url in ["https://example.com/", "file:///C:/a.pdf", NEWTAB_URL, "https://e.com/square?room=abc123"] {
            assert!(can_host(url), "{url}");
        }
        for url in ["native://settings", "native://files?path=C%3A%5C", "native://canvas"] {
            assert!(!can_host(url), "{url}");
        }
    }
}
