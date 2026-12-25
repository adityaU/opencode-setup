//! The HTML the model draws with the `html` MCP server, for the Web app: it doesn't draw MCP Apps,
//! so `web/html-frames.js` lays a frame over the chat for each. `/_inline-ui/html?session=&message=&call=`
//! has a call's HTML, `/_inline-ui/html/frame` the empty page it is shown in, and
//! `/_inline-ui/html/height` how tall it came out: the frame tells it, and the Tool UI plugin, which
//! keeps the room free in the chat, reads it. The page and the plugin have no other way to talk.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};

use crate::config::ProxyConfig;
use crate::outline::SessionId;
use crate::upstream::{self, UpstreamError};

const MAX_HEIGHTS: usize = 512;

/// The frame's page. What the model wrote goes in later, so nothing here is private.
pub const FRAME_PAGE: &str = concat!(
    "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<style id=\"oc-theme\"></style><style id=\"oc-base\">",
    include_str!("../../../opencode-html/mcp/view/base.css"),
    // Up and down drags are passed on to the chat; whatever scrolls by itself in here still does
    "html{overflow:hidden;touch-action:pan-x pinch-zoom}",
    "</style></head><body><script>",
    include_str!("../web/html-touch.js"),
    include_str!("../../../opencode-html/mcp/view/view.js"),
    "</script></body></html>",
);

/// The frame gets an origin of its own and the same few addresses as on Desktop, so what the model
/// wrote can't read the app or send anything out.
pub const FRAME_POLICY: &str = concat!(
    "sandbox allow-scripts; default-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; ",
    "script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; ",
    "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://fonts.googleapis.com; ",
    "font-src data: https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://fonts.gstatic.com; ",
    "img-src data: blob: https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; media-src data: blob:",
);

/// A message's or a call's id as it may go into an upstream path or be compared.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Id(Box<str>);

impl Id {
    fn parse(raw: &str) -> Option<Self> {
        let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':' | b'|');
        ((1..=200).contains(&raw.len()) && raw.bytes().all(plain)).then(|| Self(raw.into()))
    }
}

/// One tool call in a session.
#[derive(PartialEq, Eq, Hash)]
pub struct HtmlCall {
    session: SessionId,
    message: Id,
    call: Id,
}

impl HtmlCall {
    pub fn from_query(query: &str) -> Option<Self> {
        let (mut session, mut message, mut call) = (None, None, None);
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "session" => session = SessionId::parse(&value),
                // It becomes part of a path
                "message" => message = Id::parse(&value).filter(|id| id.0.starts_with("msg_") && !id.0.contains('.')),
                "call" => call = Id::parse(&value),
                _ => {}
            }
        }
        Some(Self { session: session?, message: message?, call: call? })
    }
}

/// A frame's height in CSS pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Height(u16);

impl Height {
    pub fn from_query(query: &str) -> Option<Self> {
        let (_, raw) = url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "h")?;
        raw.parse().ok().filter(|h| (1..=20_000).contains(h)).map(Self)
    }
}

/// How tall each call's HTML came out last.
#[derive(Default)]
pub struct Heights(Mutex<HashMap<HtmlCall, Height>>);

impl Heights {
    pub fn get(&self, call: &HtmlCall) -> Option<Height> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).get(call).copied()
    }

    pub fn set(&self, call: HtmlCall, height: Height) {
        let mut heights = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // The plugin reads one right after it is told, and keeps it itself
        if heights.len() >= MAX_HEIGHTS {
            heights.clear();
        }
        heights.insert(call, height);
    }
}

#[derive(Debug)]
pub enum HtmlError {
    Upstream(UpstreamError),
    Unreadable(serde_json::Error),
    /// The message has no such call, or the call showed no HTML.
    Missing,
}

impl fmt::Display for HtmlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Upstream(err) => err.fmt(f),
            Self::Unreadable(err) => write!(f, "unreadable message: {err}"),
            Self::Missing => f.write_str("this call showed no HTML"),
        }
    }
}

impl std::error::Error for HtmlError {}

impl From<UpstreamError> for HtmlError {
    fn from(err: UpstreamError) -> Self {
        Self::Upstream(err)
    }
}

impl From<serde_json::Error> for HtmlError {
    fn from(err: serde_json::Error) -> Self {
        Self::Unreadable(err)
    }
}

// ── The message, as far as it is read ──

#[derive(Deserialize)]
struct Answer<'a> {
    #[serde(borrow)]
    data: Message<'a>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow, default)]
    content: Vec<Part<'a>>,
}

#[derive(Deserialize)]
struct Part<'a> {
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    state: Option<State<'a>>,
}

#[derive(Deserialize)]
struct State<'a> {
    #[serde(borrow)]
    metadata: Option<Metadata<'a>>,
}

#[derive(Deserialize)]
struct Metadata<'a> {
    #[serde(rename = "mcpApp", borrow)]
    app: Option<App<'a>>,
}

#[derive(Deserialize)]
struct App<'a> {
    #[serde(borrow)]
    meta: Option<Shown<'a>>,
}

/// What the `html` server's `show` answered for the frame.
#[derive(Deserialize, Serialize)]
struct Shown<'a> {
    #[serde(borrow)]
    html: Option<Cow<'a, str>>,
    height: Option<f64>,
}

fn shown(message: &[u8], call: &Id) -> Result<String, HtmlError> {
    let Answer { data } = serde_json::from_slice(message)?;
    let shown = data
        .content
        .into_iter()
        .filter(|part| part.id.as_deref() == Some(&*call.0))
        .find_map(|part| part.state?.metadata?.app?.meta)
        .filter(|shown| shown.html.is_some())
        .ok_or(HtmlError::Missing)?;
    Ok(serde_json::to_string(&shown)?)
}

/// The call's HTML and the height it asked for, as JSON.
pub async fn read(config: &ProxyConfig, call: &HtmlCall) -> Result<String, HtmlError> {
    let path = format!("/api/session/{}/message/{}", call.session.as_str(), call.message.0);
    shown(&upstream::get_json(config, &path).await?, &call.call)
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUERY: &str = "session=ses_d1&message=msg_2a&call=call_x1&t=00&h=312";

    #[test]
    fn a_call_needs_all_its_ids_and_no_path() {
        assert!(HtmlCall::from_query(QUERY).is_some());
        for bad in ["message=msg_2a", "call=call_x1", "session=ses_d1"] {
            assert!(HtmlCall::from_query(&QUERY.replace(bad, "")).is_none(), "{bad}");
        }
        assert!(HtmlCall::from_query(&QUERY.replace("msg_2a", "msg_..%2F..%2Fconfig")).is_none());
    }

    #[test]
    fn heights_are_kept_per_call() {
        let heights = Heights::default();
        let (Some(call), Some(height)) = (HtmlCall::from_query(QUERY), Height::from_query(QUERY)) else {
            return assert!(HtmlCall::from_query(QUERY).is_some() && Height::from_query(QUERY).is_some());
        };
        assert_eq!(heights.get(&call), None);
        heights.set(call, height);
        assert_eq!(HtmlCall::from_query(QUERY).and_then(|call| heights.get(&call)), Some(Height(312)));
        assert_eq!(Height::from_query("h=0"), None);
        assert_eq!(Height::from_query("h=99999"), None);
    }

    #[test]
    fn finds_the_calls_html() -> Result<(), HtmlError> {
        let message = br#"{"data":{"id":"msg_2a","content":[{"type":"text","text":"hi"},
            {"type":"tool","id":"call_x0","state":{"status":"completed","metadata":{"exit":0}}},
            {"type":"tool","id":"call_x1","state":{"metadata":{"mcpApp":{"server":"html","meta":{"html":"<b>\"a\"</b>","height":null}}}}}]}}"#;
        assert_eq!(shown(message, &Id("call_x1".into()))?, r#"{"html":"<b>\"a\"</b>","height":null}"#);
        assert!(matches!(shown(message, &Id("call_x0".into())), Err(HtmlError::Missing)));
        Ok(())
    }
}
