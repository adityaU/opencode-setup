//! History pages that end where a tool card ends.
//!
//! A turn's steps share one card, on the first message of the run. Clients read a session in
//! pages, and a page cut inside a run would start a second card for the same turn (Desktop's
//! small pages turned one long turn into a stack of them). So a page that stops mid-run is
//! continued to the run's first message, and its cursor moved there.

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use http_body_util::{BodyExt as _, Empty};
use hyper::header::{ACCEPT_ENCODING, AUTHORIZATION, COOKIE, HOST, HeaderName, HeaderValue};
use hyper::{HeaderMap, Request, Uri};
use hyper_util::rt::TokioIo;
use serde_json::{Map, Value};
use tokio::net::TcpStream;

use crate::config::ProxyConfig;
use crate::folds::{TurnState, starts_turn};
use crate::tool_cards::continues_card;
use crate::upstream;

/// Messages per extra page, and how many of them one answer may grow by.
const EXTRA_PAGE: usize = 100;
const MAX_EXTRA_PAGES: usize = 6;
/// For a fold, which may be of a turn far up.
const MAX_FOLD_PAGES: usize = 30;

const CAPABILITIES: HeaderName = HeaderName::from_static("x-opencode-capabilities");
const MEDIA_BY_HASH: HeaderValue = HeaderValue::from_static("experimental-media-uri");
const DIRECTORY: HeaderName = HeaderName::from_static("x-opencode-directory");

/// Upstream's cursor for the messages before `id`, newest first.
struct OlderCursor(Map<String, Value>);

impl OlderCursor {
    /// `None` for a page read oldest first, or a cursor in a form this doesn't know.
    fn parse(raw: &str) -> Option<Self> {
        let fields: Map<String, Value> = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(raw).ok()?).ok()?;
        let is = |key: &str, want: &str| fields.get(key).and_then(Value::as_str) == Some(want);
        (is("order", "desc") && is("direction", "next") && fields.get("id").is_some_and(Value::is_string))
            .then_some(Self(fields))
    }

    fn before(mut self, id: &str) -> Self {
        self.0.insert("id".to_owned(), Value::from(id));
        self
    }

    fn encode(&self) -> Option<String> {
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&self.0).ok()?))
    }
}

/// Where a page's older messages are read from: its own address, without its place in the list.
pub struct OlderPages(String);

impl OlderPages {
    /// `None` when the client asked for some message types only: no whole run is in there.
    pub fn of(uri: &Uri) -> Option<Self> {
        let mut base = format!("{}?", uri.path());
        for pair in uri.query().unwrap_or_default().split('&').filter(|pair| !pair.is_empty()) {
            match pair.split_once('=').map_or(pair, |(key, _)| key) {
                "type" => return None,
                "limit" | "order" | "cursor" => {}
                _ => {
                    base.push_str(pair);
                    base.push('&');
                }
            }
        }
        Some(Self(base))
    }

    fn url(&self, cursor: &OlderCursor) -> Option<String> {
        Some(format!("{}limit={EXTRA_PAGE}&cursor={}", self.0, cursor.encode()?))
    }
}

/// Asks upstream for files by their hash instead of written out in the answer, as the app's own
/// requests do. A plugin's don't, and one message's screenshots run to megabytes.
pub fn take_media_by_hash(headers: &mut HeaderMap) {
    headers.entry(CAPABILITIES).or_insert(MEDIA_BY_HASH);
}

/// Reads history from upstream with a client's own credentials.
pub struct HistoryReader {
    config: Arc<ProxyConfig>,
    headers: HeaderMap,
}

impl HistoryReader {
    /// Reads as the client behind `request` does.
    pub fn new(config: Arc<ProxyConfig>, request: &HeaderMap) -> Self {
        let headers = [AUTHORIZATION, COOKIE, CAPABILITIES, DIRECTORY]
            .into_iter()
            // Header values share their bytes, so these copies are cheap
            .filter_map(|name| request.get(&name).cloned().map(|value| (name, value)))
            .collect();
        Self { config, headers }
    }

    /// For a request that is allowed already, signed in or not: this machine's own may come without.
    pub async fn for_allowed(config: Arc<ProxyConfig>, request: &HeaderMap) -> Self {
        let mut reader = Self::for_stream(config, request);
        if !reader.headers.contains_key(AUTHORIZATION)
            && !reader.headers.contains_key(COOKIE)
            && let Some(sign_in) = upstream::authorization().await
        {
            reader.headers.insert(AUTHORIZATION, sign_in);
        }
        reader
    }

    /// For an event stream, whose request doesn't say what its history requests do.
    pub fn for_stream(config: Arc<ProxyConfig>, request: &HeaderMap) -> Self {
        let mut reader = Self::new(config, request);
        reader
            .headers
            .entry(CAPABILITIES)
            .or_insert(MEDIA_BY_HASH);
        reader
    }

    async fn get(&self, path: &str) -> Option<Value> {
        let stream = TcpStream::connect(self.config.upstream_addr).await.ok()?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.ok()?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let mut req = Request::get(path)
            .header(HOST, &self.config.upstream_authority)
            .header(ACCEPT_ENCODING, "identity");
        for (name, value) in &self.headers {
            req = req.header(name, value);
        }
        let res = sender.send_request(req.body(Empty::<Bytes>::new()).ok()?).await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        serde_json::from_slice(&res.into_body().collect().await.ok()?.to_bytes()).ok()
    }

    /// The session's newest page, as the client's first page asks for it.
    pub async fn newest(&self, session: &str) -> Option<Value> {
        let path = format!("/api/session/{session}/message");
        let mut page = self.get(&format!("{path}?limit=120&order=desc")).await?;
        self.complete(&OlderPages(format!("{path}?")), &mut page).await;
        Some(page)
    }

    /// The session back to the start of the turn that `message` is in, or that the newest page starts in.
    pub async fn whole_turns(&self, session: &str, message: Option<&str>) -> Option<Value> {
        let path = format!("/api/session/{session}/message");
        let mut page = self.get(&format!("{path}?limit=120&order=desc")).await?;
        let pages = OlderPages(format!("{path}?"));
        let goes_on = |page: &Value, oldest: &Value| !starts_turn(oldest) || message.is_some_and(|id| !holds(page, id));
        self.grow(&pages, &mut page, MAX_FOLD_PAGES, goes_on, mid_turn).await;
        Some(page)
    }

    /// Where the session's last turn stands, as far as its messages don't tell.
    pub async fn last_turn(&self, session: &str) -> TurnState {
        let running = self.get("/api/session/active").await;
        let running = running.as_ref().and_then(|answer| answer.get("data")?.get(session)).is_some();
        if running { TurnState::Working } else { TurnState::Done }
    }

    /// Continues `page` back to the start of its oldest run. Returns true when it grew.
    pub async fn complete(&self, pages: &OlderPages, page: &mut Value) -> bool {
        self.grow(pages, page, MAX_EXTRA_PAGES, |_, oldest| continues_card(oldest), continues_card).await
    }

    /// Continues `page` back to the start of its oldest turn. Returns true when it grew.
    pub async fn complete_turn(&self, pages: &OlderPages, page: &mut Value) -> bool {
        self.grow(pages, page, MAX_EXTRA_PAGES, |_, oldest| mid_turn(oldest), mid_turn).await
    }

    /// Adds older messages while `goes_on` says so of the page and its oldest one, up to the first that
    /// `belongs` turns down.
    async fn grow(&self, pages: &OlderPages, page: &mut Value, most: usize, goes_on: impl Fn(&Value, &Value) -> bool, belongs: fn(&Value) -> bool) -> bool {
        let mut grew = false;
        for _ in 0..most {
            let Some(cursor) = open_end(page, &goes_on) else { break };
            let Some(url) = pages.url(&cursor) else { break };
            let Some(older) = self.get(&url).await else { break };
            if !append_older(page, older, cursor, belongs) {
                break;
            }
            grew = true;
        }
        grew
    }
}

fn mid_turn(message: &Value) -> bool {
    !starts_turn(message)
}

fn holds(page: &Value, id: &str) -> bool {
    let messages = page.get("data").and_then(Value::as_array).into_iter().flatten();
    messages.filter_map(|message| message.get("id")?.as_str()).any(|message| message == id)
}

/// The cursor past `page`'s oldest message, when the page has to go on there.
fn open_end(page: &Value, goes_on: impl Fn(&Value, &Value) -> bool) -> Option<OlderCursor> {
    let oldest = page.get("data")?.as_array()?.last()?;
    if !goes_on(page, oldest) {
        return None;
    }
    OlderCursor::parse(page.pointer("/cursor/next")?.as_str()?)
}

/// Moves `older`'s messages onto `page`, up to the first that doesn't belong to its oldest run. `cursor`
/// is the one `older` was read with. Returns false when there was nothing to move.
fn append_older(page: &mut Value, mut older: Value, cursor: OlderCursor, belongs: fn(&Value) -> bool) -> bool {
    let mut next = older.pointer_mut("/cursor/next").map(Value::take);
    let Some(Value::Array(mut messages)) = older.get_mut("data").map(Value::take) else {
        return false;
    };
    if messages.is_empty() {
        return false;
    }
    let start = messages.iter().position(|message| !belongs(message));
    if let Some(start) = start
        && start.saturating_add(1) < messages.len()
        && let Some(id) = messages.get(start).and_then(|m| m.get("id")).and_then(Value::as_str)
        && let Some(trimmed) = cursor.before(id).encode()
    {
        messages.truncate(start.saturating_add(1));
        next = Some(Value::String(trimmed));
    }
    let Some(data) = page.get_mut("data").and_then(Value::as_array_mut) else {
        return false;
    };
    data.append(&mut messages);
    if let Some(cursors) = page.get_mut("cursor").and_then(Value::as_object_mut) {
        match next {
            Some(next) => {
                cursors.insert("next".to_owned(), next);
            }
            None => {
                cursors.remove("next");
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cursor(id: &str) -> String {
        URL_SAFE_NO_PAD.encode(json!({ "id": id, "order": "desc", "direction": "next" }).to_string())
    }

    fn runs(_: &Value, oldest: &Value) -> bool {
        continues_card(oldest)
    }

    fn step(id: &str) -> Value {
        json!({ "id": id, "type": "assistant", "content": [
            { "type": "reasoning", "text": "" },
            { "type": "tool", "id": "c", "name": "read", "state": { "status": "completed" } }
        ] })
    }

    fn ids(page: &Value) -> Vec<&str> {
        page.get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| m.get("id").and_then(Value::as_str))
            .collect()
    }

    #[test]
    fn a_page_cut_mid_run_continues_to_the_runs_start() -> Result<(), String> {
        let mut page = json!({ "data": [step("m9"), step("m8")], "cursor": { "next": cursor("m8"), "previous": "p" } });
        // One whole page of the same run, then the page its prompt is on
        let open = open_end(&page, runs).ok_or("run is complete")?;
        assert!(append_older(&mut page, json!({ "data": [step("m7")], "cursor": { "next": cursor("m7") } }), open, continues_card));
        let open = open_end(&page, runs).ok_or("run is complete")?;
        let older = json!({
            "data": [step("m6"), { "id": "u", "type": "user" }, step("m4"), step("m3")],
            "cursor": { "next": cursor("m3") }
        });
        assert!(append_older(&mut page, older, open, continues_card));

        assert_eq!(ids(&page), ["m9", "m8", "m7", "m6", "u"]);
        // The next page starts right after what this one now holds
        let next = page.pointer("/cursor/next").and_then(Value::as_str).and_then(OlderCursor::parse).ok_or("no cursor")?;
        assert_eq!(next.0.get("id").and_then(Value::as_str), Some("u"));
        assert_eq!(page.pointer("/cursor/previous").and_then(Value::as_str), Some("p"));
        assert!(open_end(&page, runs).is_none());
        Ok(())
    }

    #[test]
    fn whole_pages_and_oldest_first_pages_stay_as_they_are() {
        let reply = json!({ "id": "m", "type": "assistant", "content": [
            { "type": "text", "text": "Done" }, { "type": "tool", "id": "c", "name": "read" }
        ] });
        for oldest in [reply, json!({ "id": "i", "type": "idle" }), json!({ "id": "c", "type": "compaction" })] {
            assert!(open_end(&json!({ "data": [step("m9"), oldest], "cursor": { "next": cursor("m") } }), runs).is_none());
        }
        let ascending = URL_SAFE_NO_PAD.encode(json!({ "id": "m1", "order": "asc", "direction": "next" }).to_string());
        assert!(open_end(&json!({ "data": [step("m1")], "cursor": { "next": ascending } }), runs).is_none());
        // The session's first message has nothing before it
        assert!(open_end(&json!({ "data": [step("m1")], "cursor": {} }), runs).is_none());
    }

    #[test]
    fn older_pages_keep_the_rest_of_the_query() {
        let of = |uri: &'static str| OlderPages::of(&Uri::from_static(uri)).map(|pages| pages.0);
        assert_eq!(of("/api/session/s/message?limit=20&order=desc&x=1").as_deref(), Some("/api/session/s/message?x=1&"));
        assert_eq!(of("/api/session/s/message").as_deref(), Some("/api/session/s/message?"));
        assert_eq!(of("/api/session/s/message?type=user&limit=200"), None);
    }
}
