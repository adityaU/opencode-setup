//! Read-only HTTP/SSE view rewriter that converts native `OpenCode` `tool` and `reasoning`
//! parts across ALL providers (Claude Agent, ChatGPT/OpenAI, Copilot, Anthropic, Gemini,
//! Antigravity ACP, and saved history) into live streaming ```` ```tool-cards ```` NDJSON blocks
//! rendered in-place by `opencode-tool-ui`'s `AddCodeBlock("tool-cards")` widget.
//!
//! Because this runs strictly on outbound HTTP/SSE responses, `OpenCode`'s database,
//! tool execution, permissions, approvals, compaction, and model switching stay untouched.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};

use crate::assistant_widgets;
use crate::folds::{self, Change, Folds, Line, TurnState};

const MAX_OUTPUT_CHARS: usize = 32_768;
const MAX_REASONING_CHARS: usize = 24_576;
const MAX_INPUT_STR_CHARS: usize = 24_576;
const MAX_TRACKED_MESSAGES: usize = 256;
/// A card past this many bytes takes no more steps: the next one starts a new card. The plugin that
/// draws them has 64 MB for a whole window, and reads a card's text again whenever it changes.
const MAX_CARD_BYTES: usize = 400_000;
/// A file written out in the text (a `data:` address) past this many bytes goes by its hash instead.
const MAX_INLINE_URI: usize = 2048;
const FENCE_OPEN: &str = "\n```tool-cards\n";
const FENCE_CLOSE: &str = "```\n\n";

/// Who reads a history page or event stream, decided once from the request headers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Client {
    /// The Rune Web app in a browser.
    Browser,
    /// The Rune Desktop app's own HTTP client.
    Desktop,
    /// CLI, TUI and script clients.
    #[default]
    Other,
}

impl Client {
    /// Rune clients share one reducer: converted history, card snapshots, folded notices.
    pub const fn rune(self) -> bool {
        matches!(self, Self::Browser | Self::Desktop)
    }

    /// Only the browser build lets Rune's own `ui` renderer win, so only it needs `opman-ui`.
    const fn routes_widgets(self) -> bool {
        matches!(self, Self::Browser)
    }
}

/// Returns true for `GET /api/session/<id>/message`, and for a single message,
/// `GET /api/session/<id>/message/msg_<id>` (what Tool UI's turn footer reads).
pub fn is_messages_path(path: &str) -> bool {
    let trimmed = path.strip_suffix('/').unwrap_or(path);
    let Some(rest) = trimmed.strip_prefix("/api/session/") else {
        return false;
    };
    let Some((id, tail)) = rest.split_once("/message") else {
        return false;
    };
    let segment = |s: &str| !s.is_empty() && !s.contains('/');
    let message_ok = match tail.strip_prefix('/') {
        None => tail.is_empty(),
        Some(message) => segment(message) && message.starts_with("msg_"),
    };
    segment(id) && message_ok
}

/// Returns true for `GET /api/event` (or legacy `/event`).
/// The session of a `…/session/<id>/message` path.
pub fn messages_session(path: &str) -> Option<&str> {
    path.split_once("/session/")?.1.split('/').next().filter(|id| !id.is_empty())
}

pub fn is_event_stream_path(path: &str) -> bool {
    matches!(path, "/api/event" | "/event")
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let mut out = String::new();
    for _ in 0..max_chars {
        if let Some(ch) = chars.next() {
            out.push(ch);
        } else {
            return out;
        }
    }
    let remaining = chars.count();
    if remaining > 0 {
        let _ = write!(out, "\n… [truncated {remaining} chars]");
    }
    out
}

fn compact_value(val: &Value, depth: u8) -> Value {
    match val {
        Value::Null | Value::Bool(_) | Value::Number(_) => val.clone(),
        Value::String(s) => Value::String(truncate_str(s, MAX_INPUT_STR_CHARS)),
        Value::Array(items) => {
            if depth >= 5 {
                return Value::String("[nested]".to_owned());
            }
            Value::Array(
                items
                    .iter()
                    .take(80)
                    .map(|item| compact_value(item, depth.saturating_add(1)))
                    .collect(),
            )
        }
        Value::Object(map) => {
            if depth >= 5 {
                return Value::String("[nested]".to_owned());
            }
            let mut out = Map::with_capacity(map.len().min(60));
            for (k, v) in map.iter().take(60) {
                out.insert(k.clone(), compact_value(v, depth.saturating_add(1)));
            }
            Value::Object(out)
        }
    }
}

fn encode_card_line(obj: &Value) -> String {
    let raw = serde_json::to_string(obj).unwrap_or_else(|_| "{}".to_owned());
    let mut safe = raw.replace("```", "\\u0060\\u0060\\u0060");
    safe.push('\n');
    safe
}

fn card_marker(id: &str) -> String {
    encode_card_line(&json!({"k": "block", "id": id}))
}

fn card_opening(message_id: &str, index: u64) -> String {
    let marker = card_marker(&format!("native:{message_id}:{index}"));
    format!("{FENCE_OPEN}{marker}")
}

/// Older assistant replies stored tool-card events without a block identity.
/// Add one per occurrence for Web without changing the stored transcript.
fn stamp_embedded_cards(value: &mut Value, owner: &str) -> bool {
    let Some(text) = value.as_str().filter(|text| text.contains("tool-cards")) else {
        return false;
    };
    let mut output = String::new();
    let mut copied = 0;
    let mut index = 0;
    assistant_widgets::visit_fences(text, |fence| {
        if fence.info != "tool-cards" {
            return;
        }
        let id = format!("{owner}:{index}");
        index += 1;
        let first = fence.body.trim_start().lines().next();
        let event = first.and_then(|line| serde_json::from_str::<Value>(line).ok());
        let kind = event
            .as_ref()
            .and_then(|event| event.get("k"))
            .and_then(Value::as_str);
        if matches!(kind, Some("r" | "tc" | "tp" | "tr"))
            && let Some(before) = text.get(copied..fence.body_start)
        {
            output.push_str(before);
            output.push_str(&card_marker(&id));
            copied = fence.body_start;
        }
    });
    if output.is_empty() {
        return false;
    }
    if let Some(after) = text.get(copied..) {
        output.push_str(after);
    }
    *value = Value::String(output);
    true
}

/// A file's address as the cards carry it. Screenshots written out in the text made cards of
/// several megabytes, enough to end the plugin that draws them, so those go by their content's hash:
/// `OpenCode` keeps each one under it (`/api/experimental/media/<hash>`).
fn card_file_uri(uri: &str) -> Cow<'_, str> {
    if uri.len() <= MAX_INLINE_URI {
        return Cow::Borrowed(uri);
    }
    uri.strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .and_then(|(_, body)| STANDARD.decode(body).ok())
        .map_or(Cow::Borrowed(uri), |bytes| Cow::Owned(format!("media:{:x}", Sha256::digest(&bytes))))
}

fn extract_content_and_files(content: Option<&Value>) -> (String, Vec<Value>) {
    let Some(val) = content else {
        return (String::new(), Vec::new());
    };
    if let Some(s) = val.as_str() {
        return (truncate_str(s, MAX_OUTPUT_CHARS), Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return (String::new(), Vec::new());
    };
    let mut texts: Vec<&str> = Vec::new();
    let mut files: Vec<Value> = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    texts.push(t);
                }
            }
            Some("file") => {
                if let Some(uri) = obj.get("uri").and_then(Value::as_str) {
                    let mut f = Map::new();
                    f.insert("uri".to_owned(), Value::String(card_file_uri(uri).into_owned()));
                    if let Some(mime) = obj.get("mime").and_then(Value::as_str) {
                        f.insert("mime".to_owned(), Value::String(mime.to_owned()));
                    }
                    if let Some(name) = obj.get("name").and_then(Value::as_str) {
                        f.insert("name".to_owned(), Value::String(name.to_owned()));
                    }
                    files.push(Value::Object(f));
                }
            }
            _ => {}
        }
    }
    (truncate_str(&texts.join("\n"), MAX_OUTPUT_CHARS), files)
}

fn pick_relevant_metadata(raw_meta: Option<&Value>) -> Option<Value> {
    let map = raw_meta.and_then(Value::as_object)?;
    if map.is_empty() {
        return None;
    }
    let mut out = Map::new();
    for (k, v) in map {
        match k.as_str() {
            "ansiOutput" | "diff" | "output" | "stdout" | "stderr" => {
                if let Some(s) = v.as_str() {
                    out.insert(k.clone(), Value::String(truncate_str(s, MAX_OUTPUT_CHARS)));
                }
            }
            "exit" | "exitCode" | "exit_code" | "shellID" | "shellId" | "name" | "matches"
            | "count" | "total" | "fromExecute" | "sourceCallID" | "repeatCount" => {
                out.insert(k.clone(), v.clone());
            }
            // `answers`: what the reader chose, per question
            "files" | "toolCalls" | "answers" => {
                out.insert(k.clone(), compact_value(v, 0));
            }
            // MCP App metadata (`opencode-html` + any generic `ui://` MCP App server)
            "mcpApp" => {
                if v.pointer("/meta/html").is_some_and(Value::is_string) {
                    out.insert("html".to_owned(), Value::Bool(true));
                }
                if let Some(obj) = v.as_object() {
                    let mut app = Map::new();
                    if let Some(server) = obj.get("server").and_then(Value::as_str) {
                        app.insert("server".to_owned(), Value::String(server.to_owned()));
                    }
                    if let Some(uri) = obj.get("resourceUri").and_then(Value::as_str) {
                        app.insert("resourceUri".to_owned(), Value::String(uri.to_owned()));
                    }
                    if !app.is_empty() {
                        out.insert("mcpApp".to_owned(), Value::Object(app));
                    }
                }
            }
            _ => {}
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

/// The `html` server's tools that draw. Desktop draws the model's HTML right in the chat when it gets the call
/// itself; Web can't, so there Tool UI marks the place for `web/html-frames.js`.
const HTML_TOOLS: [&str; 2] = ["html_show", "html_update"];

fn is_question_tool(name: &str) -> bool {
    ["question", "ask_question", "askuserquestion"].iter().any(|tool| name.eq_ignore_ascii_case(tool))
}

/// Whether the client draws this call itself, so it stays out of the cards. The Rune clients ask in
/// a form over the composer, whatever the timeline shows, so there a question is a card from the start.
fn stays_native(part: &Map<String, Value>, client: Client) -> bool {
    (!client.rune() && is_interactive_live_question(part))
        || (client == Client::Desktop && part
                .get("name")
                .or_else(|| part.get("tool"))
                .and_then(Value::as_str)
                .is_some_and(|name| HTML_TOOLS.contains(&name)))
}

fn is_interactive_live_question(part: &Map<String, Value>) -> bool {
    let name = part
        .get("name")
        .or_else(|| part.get("tool"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_question_tool(name) {
        return false;
    }
    let status = part
        .get("state")
        .and_then(Value::as_object)
        .and_then(|s| s.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    matches!(status, "running" | "streaming" | "pending")
}

fn parse_tool_input(raw: Option<&Value>) -> Value {
    let Some(val) = raw else {
        return Value::Object(Map::new());
    };
    if val.is_object() {
        return compact_value(val, 0);
    }
    if let Some(s) = val.as_str()
        && let Ok(parsed) = serde_json::from_str::<Value>(s)
        && parsed.is_object()
    {
        return compact_value(&parsed, 0);
    }
    Value::Object(Map::new())
}

fn extract_error_message(state: &Map<String, Value>) -> Option<String> {
    let err = state.get("error")?;
    if let Some(s) = err.as_str() {
        return Some(truncate_str(s, 4096));
    }
    err.as_object()
        .and_then(|o| o.get("message"))
        .and_then(Value::as_str)
        .map(|s| truncate_str(s, 4096))
}

fn append_reasoning_ndjson(
    part: &Map<String, Value>,
    msg_id: &str,
    reasoning_idx: &mut usize,
    buf: &mut String,
) {
    let text = part.get("text").and_then(Value::as_str).unwrap_or("");
    let time = part.get("time").and_then(Value::as_object);
    let t0 = time.and_then(|t| t.get("created")).and_then(Value::as_i64);
    let t1 = time
        .and_then(|t| t.get("completed"))
        .and_then(Value::as_i64);
    let st = if t1.is_some() || !text.is_empty() {
        "done"
    } else {
        "running"
    };
    let idx = *reasoning_idx;
    *reasoning_idx = reasoning_idx.saturating_add(1);
    let mut ev = Map::new();
    ev.insert("k".to_owned(), Value::String("r".to_owned()));
    ev.insert("id".to_owned(), Value::String(format!("{msg_id}:r:{idx}")));
    ev.insert("st".to_owned(), Value::String(st.to_owned()));
    if let Some(v) = t0 {
        ev.insert("t0".to_owned(), json!(v));
    }
    if let Some(v) = t1 {
        ev.insert("t1".to_owned(), json!(v));
    }
    if !text.is_empty() {
        ev.insert(
            "text".to_owned(),
            Value::String(truncate_str(text, MAX_REASONING_CHARS)),
        );
    }
    buf.push_str(&encode_card_line(&Value::Object(ev)));
}

fn append_tool_ndjson(part: &Map<String, Value>, msg_id: &str, client: Client, buf: &mut String) -> bool {
    if stays_native(part, client) {
        return false;
    }
    let id = part
        .get("id")
        .or_else(|| part.get("callID"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if id.is_empty() {
        return false;
    }
    let name = part
        .get("name")
        .or_else(|| part.get("tool"))
        .and_then(Value::as_str)
        .unwrap_or("tool");
    let state = part.get("state").and_then(Value::as_object);
    let status = state
        .and_then(|s| s.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let input = parse_tool_input(state.and_then(|s| s.get("input")));
    let time = part.get("time").and_then(Value::as_object);
    let state_time = state
        .and_then(|s| s.get("time"))
        .and_then(Value::as_object);
    let t0 = time
        .and_then(|t| t.get("ran").or_else(|| t.get("created")))
        .or_else(|| state_time.and_then(|t| t.get("start")))
        .and_then(Value::as_i64);
    let t1 = time
        .and_then(|t| t.get("completed"))
        .or_else(|| state_time.and_then(|t| t.get("end")))
        .and_then(Value::as_i64);
    let meta = pick_relevant_metadata(state.and_then(|s| s.get("metadata")));

    let mut tc = Map::new();
    tc.insert("k".to_owned(), Value::String("tc".to_owned()));
    tc.insert("id".to_owned(), Value::String(format!("{msg_id}:t:{id}")));
    tc.insert("name".to_owned(), Value::String(name.to_owned()));
    tc.insert("in".to_owned(), input);
    if let Some(v) = t0 {
        tc.insert("t0".to_owned(), json!(v));
    }
    if matches!(status, "running" | "streaming" | "pending") {
        if let Some(m) = meta {
            tc.insert("meta".to_owned(), m);
        }
        buf.push_str(&encode_card_line(&Value::Object(tc)));
        return true;
    }
    buf.push_str(&encode_card_line(&Value::Object(tc)));

    let is_error = status == "error";
    let (out_text, files) = extract_content_and_files(
        state.and_then(|s| s.get("content").or_else(|| s.get("output"))),
    );
    let err_msg = state.and_then(extract_error_message);
    let mut tr = Map::new();
    tr.insert("k".to_owned(), Value::String("tr".to_owned()));
    tr.insert("id".to_owned(), Value::String(format!("{msg_id}:t:{id}")));
    tr.insert(
        "st".to_owned(),
        Value::String(if is_error { "error" } else { "done" }.to_owned()),
    );
    tr.insert("out".to_owned(), Value::String(out_text));
    tr.insert("err".to_owned(), Value::Bool(is_error));
    if let Some(v) = t1 {
        tr.insert("t1".to_owned(), json!(v));
    }
    if let Some(m) = meta {
        tr.insert("meta".to_owned(), m);
    }
    if !files.is_empty() {
        tr.insert("files".to_owned(), Value::Array(files));
    }
    if let Some(em) = err_msg {
        tr.insert("errMsg".to_owned(), Value::String(em));
    }
    buf.push_str(&encode_card_line(&Value::Object(tr)));
    true
}

fn append_part_ndjson(
    part: &Map<String, Value>,
    msg_id: &str,
    client: Client,
    reasoning_idx: &mut usize,
    buf: &mut String,
) -> bool {
    match part.get("type").and_then(Value::as_str) {
        Some("reasoning") => {
            append_reasoning_ndjson(part, msg_id, reasoning_idx, buf);
            true
        }
        Some("tool") => append_tool_ndjson(part, msg_id, client, buf),
        _ => false,
    }
}

fn embedded_tool_ids(parts: &[Value]) -> HashSet<String> {
    let mut ids = HashSet::new();
    let texts = parts.iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|part| {
            part.get("text")
                .and_then(Value::as_str)
                .filter(|text| text.contains("tool-cards"))
        });
    for text in texts {
        assistant_widgets::visit_fences(text, |fence| {
            if fence.info == "tool-cards" {
                ids.extend(fence.body.lines().filter_map(|line| {
                    let event = serde_json::from_str::<Value>(line).ok()?;
                    let kind = event.get("k").and_then(Value::as_str)?;
                    if matches!(kind, "tc" | "tr") {
                        return event.get("id")?.as_str().map(str::to_owned);
                    }
                    None
                }));
            }
        });
    }
    ids
}

fn rewrite_message(msg: &mut Map<String, Value>, client: Client) -> bool {
    let native_v2 = msg.get("type").and_then(Value::as_str) == Some("assistant");
    let role = msg
        .get("role")
        .or_else(|| {
            msg.get("info")
                .and_then(Value::as_object)
                .and_then(|i| i.get("role"))
        })
        .and_then(Value::as_str)
        .unwrap_or("");
    if !(role == "assistant" || (client.rune() && native_v2)) {
        return false;
    }

    let msg_id = msg
        .get("id")
        .or_else(|| {
            msg.get("info")
                .and_then(Value::as_object)
                .and_then(|i| i.get("id"))
        })
        .and_then(Value::as_str)
        .unwrap_or("msg")
        .to_owned();

    let field_name = if msg.get("content").is_some_and(Value::is_array) {
        "content"
    } else if msg.get("parts").is_some_and(Value::is_array) {
        "parts"
    } else {
        return false;
    };

    let Some(parts) = msg.get(field_name).and_then(Value::as_array) else {
        return false;
    };

    let has_convertible = parts
        .iter()
        .filter_map(Value::as_object)
        .any(|part| match part.get("type").and_then(Value::as_str) {
            Some("tool") => !stays_native(part, client),
            Some("reasoning") => true,
            _ => false,
        });
    if !has_convertible {
        return false;
    }
    let embedded_ids = embedded_tool_ids(parts);
    let Some(Value::Array(parts)) = msg.remove(field_name) else {
        return false;
    };

    let mut next_parts: Vec<Value> = Vec::with_capacity(parts.len());
    let mut card_buf = String::new();
    let mut reasoning_idx = 0usize;
    let mut card_index = 0;

    let mut flush_cards = |buf: &mut String, out: &mut Vec<Value>| {
        if buf.is_empty() {
            return;
        }
        let mut full = card_opening(&msg_id, card_index);
        card_index += 1;
        full.push_str(buf);
        full.push_str(FENCE_CLOSE);
        buf.clear();
        let mut text_part = Map::new();
        text_part.insert("type".to_owned(), Value::String("text".to_owned()));
        text_part.insert("text".to_owned(), Value::String(full));
        out.push(Value::Object(text_part));
    };

    for p in parts {
        if let Some(obj) = p.as_object() {
            // Some ACP archives have both representations for the same provider call.
            let already_embedded = obj.get("type").and_then(Value::as_str) == Some("tool")
                && obj.get("executed").and_then(Value::as_bool) != Some(false)
                && obj
                    .get("id")
                    .or_else(|| obj.get("callID"))
                    .and_then(Value::as_str)
                    .is_some_and(|id| embedded_ids.contains(id));
            if already_embedded
                || append_part_ndjson(obj, &msg_id, client, &mut reasoning_idx, &mut card_buf)
            {
                if card_buf.len() > MAX_CARD_BYTES {
                    flush_cards(&mut card_buf, &mut next_parts);
                }
                continue;
            }
        }
        flush_cards(&mut card_buf, &mut next_parts);
        next_parts.push(p);
    }
    flush_cards(&mut card_buf, &mut next_parts);

    msg.insert(field_name.to_owned(), Value::Array(next_parts));
    true
}

/// A background shell finished. Its output belongs on the shell row that started it.
struct ShellResult<'a> {
    shell_id: &'a str,
    command: &'a str,
    output: &'a str,
    exit: Option<i64>,
    failed: bool,
    ended: Option<i64>,
}

impl<'a> ShellResult<'a> {
    /// Reads a stored `synthetic` message or a live inbox payload; both share these fields.
    fn from_payload(payload: &'a Value) -> Option<Self> {
        let meta = payload.get("metadata")?;
        if meta.get("source").and_then(Value::as_str) != Some("shell") {
            return None;
        }
        let shell_id = meta.get("shellID").and_then(Value::as_str)?;
        let text = payload.get("text").and_then(Value::as_str)?;
        let body = text.split_once('\n').map_or("", |(_, rest)| rest);
        let output = body
            .rsplit_once("</background-result>")
            .map_or(body, |(output, _)| output)
            .trim_end();
        let exit = meta.get("exit").and_then(Value::as_i64);
        let completed = meta.get("state").and_then(Value::as_str) == Some("completed");
        Some(Self {
            shell_id,
            command: payload.get("description").and_then(Value::as_str).unwrap_or_default(),
            output,
            exit,
            failed: !completed || exit.is_some_and(|code| code != 0),
            ended: message_created(payload),
        })
    }

    /// Settles `tool_id`'s row, or adds a row of its own when that call is out of view.
    fn card_lines(&self, tool_id: Option<&str>) -> String {
        let fallback;
        let id = if let Some(id) = tool_id {
            id
        } else {
            fallback = format!("bg:{}", self.shell_id);
            fallback.as_str()
        };
        let mut lines = String::new();
        if tool_id.is_none() {
            lines.push_str(&encode_card_line(&json!({
                "k": "tc",
                "id": id,
                "name": "shell",
                "in": { "command": self.command, "background": true },
            })));
        }
        let output = truncate_str(self.output, MAX_OUTPUT_CHARS);
        let mut meta = json!({ "shellID": self.shell_id, "output": &output });
        if let (Some(exit), Some(map)) = (self.exit, meta.as_object_mut()) {
            map.insert("exit".to_owned(), json!(exit));
        }
        let mut end = json!({
            "k": "tr",
            "id": id,
            "st": if self.failed { "error" } else { "done" },
            "out": output,
            "err": self.failed,
            "meta": meta,
        });
        if let (Some(ended), Some(map)) = (self.ended, end.as_object_mut()) {
            map.insert("t1".to_owned(), json!(ended));
        }
        lines.push_str(&encode_card_line(&end));
        lines
    }
}

/// History entries Rune draws outside the cards, folded into them for Rune clients.
enum Folded<'a> {
    Shell(ShellResult<'a>),
    /// The service changed the agent's instructions.
    Notice { id: &'a str, sources: Vec<&'a str>, text: &'a str },
}

impl<'a> Folded<'a> {
    fn from_message(message: &'a Value) -> Option<Self> {
        match message.get("type").and_then(Value::as_str)? {
            "synthetic" => ShellResult::from_payload(message).map(Self::Shell),
            "system" => {
                let meta = message.get("metadata")?;
                if meta.get("notice").and_then(Value::as_str) != Some("instructions") {
                    return None;
                }
                let sources = meta
                    .get("instructionSources")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                Some(Self::Notice {
                    id: message.get("id").and_then(Value::as_str)?,
                    sources,
                    text: message.get("text").and_then(Value::as_str).unwrap_or_default(),
                })
            }
            _ => None,
        }
    }

    fn shell_id(&self) -> Option<&'a str> {
        match self {
            Self::Shell(result) => Some(result.shell_id),
            Self::Notice { .. } => None,
        }
    }

    fn card_lines(&self, tool_id: Option<&str>) -> String {
        match self {
            Self::Shell(result) => result.card_lines(tool_id),
            Self::Notice { id, sources, text } => {
                let id = format!("notice:{id}");
                let mut lines = encode_card_line(&json!({
                    "k": "tc",
                    "id": &id,
                    "name": "notice",
                    "in": { "title": "Instructions updated", "sources": sources.join(", ") },
                }));
                lines.push_str(&encode_card_line(&json!({
                    "k": "tr",
                    "id": &id,
                    "st": "done",
                    "out": truncate_str(text, MAX_OUTPUT_CHARS),
                })));
                lines
            }
        }
    }
}

/// Appends NDJSON records inside a closed native card fence.
fn append_card_body(card: &mut String, body: &str) {
    if let Some(open) = card.strip_suffix(FENCE_CLOSE) {
        card.truncate(open.len());
    }
    card.push_str(body);
    card.push_str(FENCE_CLOSE);
}

/// `(shellID, tool row id)` for each background shell started in a card body.
fn shell_rows(body: &str) -> Vec<(String, String)> {
    body.lines()
        .filter(|line| line.contains("shellID"))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|event| {
            let shell = event.pointer("/meta/shellID").and_then(Value::as_str)?;
            let id = event.get("id").and_then(Value::as_str)?;
            Some((shell.to_owned(), id.to_owned()))
        })
        .collect()
}

/// The ones of [`shell_rows`] that haven't told how they ended.
fn running_shells(body: &str) -> HashMap<String, String> {
    let mut running: HashMap<String, String> = shell_rows(body).into_iter().collect();
    for event in body.lines().filter(|line| line.contains("shellID")).filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        if event.pointer("/meta/exit").is_some()
            && let Some(shell) = event.pointer("/meta/shellID").and_then(Value::as_str)
        {
            running.remove(shell);
        }
    }
    running
}

/// Whether a message of this type ends the turn before it, and its card with it.
fn is_turn_boundary(kind: Option<&str>) -> bool {
    matches!(kind, Some("user" | "idle" | "compaction" | "model-switched" | "agent-switched"))
}

/// Whether a stored message's first tool call or thought joins a card from an older message, by
/// the same rules as [`coalesce_history`]. Then a page that starts at it cuts that card in two.
pub fn continues_card(message: &Value) -> bool {
    let kind = message.get("type").and_then(Value::as_str);
    if kind != Some("assistant") {
        return !is_turn_boundary(kind);
    }
    let parts = message.get("content").and_then(Value::as_array).into_iter().flatten();
    for part in parts.filter_map(Value::as_object) {
        match part.get("type").and_then(Value::as_str) {
            Some("reasoning") => return true,
            Some("tool") => return true,
            Some("text") if part.get("text").and_then(Value::as_str).is_none_or(|text| text.trim().is_empty()) => {}
            _ => return false,
        }
    }
    true
}

/// Keep one card for consecutive native steps, anchored to the first message that
/// contributed tools. Real replies and embedded ACP cards keep their own boundaries.
/// Background shell results and instruction notices join the card instead of drawing
/// their own rows; folded messages become `null` for the caller to drop.
fn coalesce_history<'a>(messages: impl Iterator<Item = &'a mut Value>) {
    let mut cards: Vec<&'a mut String> = Vec::new();
    let mut anchor: Option<usize> = None;
    let mut shells: HashMap<String, (usize, String)> = HashMap::new();
    for message in messages {
        match message.get("type").and_then(Value::as_str) {
            Some("assistant") => {}
            Some("synthetic" | "system") => {
                let folded = Folded::from_message(message).and_then(|folded| {
                    let row = folded.shell_id().and_then(|shell| shells.get(shell));
                    let (index, tool_id) = row
                        .map(|(index, id)| (*index, Some(id.as_str())))
                        .or_else(|| anchor.map(|index| (index, None)))?;
                    Some((index, folded.card_lines(tool_id)))
                });
                if let Some((index, lines)) = folded
                    && let Some(card) = cards.get_mut(index)
                {
                    append_card_body(card, &lines);
                    *message = Value::Null;
                }
                continue;
            }
            kind => {
                if is_turn_boundary(kind) {
                    anchor = None;
                }
                continue;
            }
        }
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in parts {
            let Some(Value::String(text)) = part.get_mut("text") else {
                anchor = None;
                continue;
            };
            let Some(body) = native_card_body(text) else {
                if !text.trim().is_empty() {
                    anchor = None;
                }
                continue;
            };
            // A full card takes no more: this one starts the next
            if anchor.and_then(|index| cards.get(index)).is_some_and(|card| card.len().saturating_add(body.len()) > MAX_CARD_BYTES) {
                anchor = None;
            }
            let index = anchor.unwrap_or(cards.len());
            shells.extend(shell_rows(body).into_iter().map(|(shell, id)| (shell, (index, id))));
            if let Some(card) = anchor.and_then(|index| cards.get_mut(index)) {
                append_card_body(card, body);
                text.clear();
            } else {
                anchor = Some(cards.len());
                cards.push(text);
            }
        }
    }
}

fn native_card_body(text: &str) -> Option<&str> {
    let (first, body) = text
        .strip_prefix(FENCE_OPEN)?
        .strip_suffix(FENCE_CLOSE)?
        .split_once('\n')?;
    let marker = serde_json::from_str::<Value>(first).ok()?;
    let id = marker.get("id").and_then(Value::as_str)?;
    (marker.get("k").and_then(Value::as_str) == Some("block") && id.starts_with("native:"))
        .then_some(body)
}

fn message_created(message: &Value) -> Option<i64> {
    message.pointer("/time/created").and_then(Value::as_i64)
}

/// Adapts one saved message: widget fences for the browser, stamped embedded cards, and its
/// tool and reasoning parts as ```` ```tool-cards ```` blocks. Returns true when it changed.
fn rewrite_history_message(message: &mut Map<String, Value>, client: Client) -> bool {
    let mut changed = false;
    if client.rune() && message.get("type").and_then(Value::as_str) == Some("assistant") {
        let owner = message
            .get("id")
            .and_then(Value::as_str)
            .map(|id| format!("history:{id}"));
        if let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) {
            let texts = parts
                .iter_mut()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"));
            for (ordinal, part) in texts.enumerate() {
                if let Some(text) = part.get_mut("text") {
                    if client.routes_widgets() {
                        changed |= assistant_widgets::rewrite_text(text);
                    }
                    if let Some(owner) = &owner {
                        changed |= stamp_embedded_cards(text, &format!("{owner}:{ordinal}"));
                    }
                }
            }
        }
    }
    changed | rewrite_message(message, client)
}

/// Adapts tool output and browser widget fences in `/api/session/:id/message` responses
/// (the list, or one message under `data`).
/// Returns true when at least one message changed.
pub fn rewrite_messages(page: &mut Value, client: Client) -> bool {
    // One message (`/message/msg_…`): the same rewrite, with nothing to coalesce it with
    if let Some(message) = page.get_mut("data").and_then(Value::as_object_mut) {
        return rewrite_history_message(message, client);
    }
    let found = if page.is_array() { Some(page) } else { page.get_mut("data") };
    let Some(messages) = found.and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for message in messages.iter_mut().filter_map(Value::as_object_mut) {
        changed |= rewrite_history_message(message, client);
    }

    if changed && client.rune() {
        let ascending = matches!(
            (messages.first().and_then(message_created), messages.last().and_then(message_created)),
            (Some(first), Some(last)) if first < last
        );
        if ascending {
            coalesce_history(messages.iter_mut());
        } else {
            coalesce_history(messages.iter_mut().rev());
        }
        messages.retain(|message| !message.is_null());
    }
    changed
}

/// Leaves only the steps of one message that aren't in cards, for Tool UI's footer: the cards have
/// the rest already, and a second copy of every message is memory the plugin doesn't have.
pub fn keep_uncarded(page: &mut Value) {
    let Some(message) = page.get_mut("data").and_then(Value::as_object_mut) else { return };
    for field in ["content", "parts"] {
        if let Some(parts) = message.get_mut(field).and_then(Value::as_array_mut) {
            parts.retain(|part| part.get("type").and_then(Value::as_str) == Some("tool"));
        }
    }
}

/// Takes a running call's last progress out of an open card and returns its metadata. Each report
/// has the output so far, so keeping them all grew a card by up to 32 KB a report.
fn take_progress(card: &mut String, id: &str) -> Option<Map<String, Value>> {
    let lead = format!("\n{{\"id\":{},\"k\":\"tp\"", Value::from(id));
    let start = card.find(&lead)?.saturating_add(1);
    let end = card.get(start..)?.find('\n')?.saturating_add(start).saturating_add(1);
    let line = card.get(start..end).and_then(|line| serde_json::from_str::<Value>(line).ok());
    card.replace_range(start..end, "");
    match line?.get_mut("meta").map(Value::take) {
        Some(Value::Object(meta)) => Some(meta),
        _ => None,
    }
}

// ── Live SSE Event Stream Rewriter (`/api/event`) ──────────────────────────

#[derive(Default)]
struct MessageStreamState {
    next_text_ordinal: u64,
    next_card_index: u64,
    orig_to_out_ordinal: HashMap<u64, u64>,
    open_card_ordinal: Option<u64>,
    open_card_buf: String,
    tool_names: HashMap<String, String>,
    passthrough_tools: HashSet<String>,
    reasoning_bufs: HashMap<u64, (i64, String)>,
    /// Calls in the open card that haven't finished.
    running: HashSet<String>,
    /// Settled card text by ordinal, so a late background shell result can update it.
    closed_cards: HashMap<u64, String>,
    /// The empty text that stands here for steps drawn in an older message's card. History has it too,
    /// so the texts after it have the same number in both.
    joined_ordinal: Option<u64>,
}

/// The texts of a message in history as stored, by their numbers.
#[derive(Default)]
struct SaidTexts {
    texts: VecDeque<u64>,
    /// The last part, when it is a text without its first word yet.
    started: Option<u64>,
}

fn said_texts(history: &Value) -> HashMap<String, SaidTexts> {
    let messages = history.get("data").and_then(Value::as_array).into_iter().flatten();
    let read = |message: &Value| {
        let parts = message.get("content")?.as_array()?;
        let mut said = SaidTexts::default();
        let texts = parts.iter().filter(|part| part.get("type").and_then(Value::as_str) == Some("text"));
        for (part, ordinal) in texts.zip(0..) {
            if part.get("text").and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty()) {
                said.texts.push_back(ordinal);
            } else if parts.last().is_some_and(|last| std::ptr::eq(last, part)) {
                said.started = Some(ordinal);
            }
        }
        Some((message.get("id")?.as_str()?.to_owned(), said))
    };
    messages.filter_map(read).collect()
}

/// A running turn that is folded: its texts stay away from the client.
struct LiveFold {
    /// A message of the turn.
    id: Option<String>,
    /// The text that holds the fold's line.
    line_at: Option<(String, u64)>,
    calls: HashSet<String>,
    started: Option<i64>,
    /// The text being written now, for when it is unfolded.
    writing: Option<(String, u64, String)>,
}

impl LiveFold {
    fn line(&self) -> String {
        let id = self.id.as_deref().unwrap_or_default();
        Line { id, st: TurnState::Working, tools: self.calls.len(), t0: self.started, t1: None }.text()
    }
}

/// History a stream asks for.
pub struct HistoryRequest {
    pub session: String,
    /// Where its last turn stands.
    pub last: TurnState,
}

/// Where a background shell's row lives in the stream.
struct ShellRow {
    session: String,
    message: String,
    ordinal: u64,
    tool_id: String,
}

/// Stateful per-SSE-connection rewriter that translates `session.tool.*` and
/// `session.reasoning.*` events into live `session.text.*` ```` ```tool-cards ````
/// events with contiguous `ordinal` numbers matching `OpenCode`'s frontend reducer.
#[derive(Default)]
pub struct SseCardRewriter {
    pending: Vec<u8>,
    messages: HashMap<(String, String), MessageStreamState>,
    order: VecDeque<(String, String)>,
    event_seq: u64,
    client: Client,
    card_anchors: HashMap<String, String>,
    shell_rows: HashMap<String, ShellRow>,
    /// The background command whose start was last looked for in history, so it is only done once.
    sought_shell: Option<String>,
    /// Sessions whose running turn this stream has picked up from history.
    seeded: HashSet<String>,
    history_request: Option<HistoryRequest>,
    folds: Arc<Folds>,
    live_folds: HashMap<String, LiveFold>,
    /// Sessions whose running turn is known to be folded or not.
    decided: HashSet<String>,
    /// Folded sessions to draw again, as a turn ended or an old card changed.
    redraws: VecDeque<HistoryRequest>,
    /// The message each running session writes now. History may be ahead of it.
    current: HashMap<String, String>,
}

/// Whether a frame went through, or waits for its session's history.
enum Flow {
    Done,
    NeedsHistory,
}

impl SseCardRewriter {
    pub fn new(client: Client, folds: Arc<Folds>) -> Self {
        Self {
            client,
            folds,
            ..Self::default()
        }
    }

    /// Feeds an incoming byte chunk from upstream `/api/event` and returns any
    /// complete SSE frames ready to forward downstream.
    pub fn push_chunk(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(chunk);
        let mut out = Vec::with_capacity(chunk.len());

        while let Some(end_idx) = find_frame_boundary(&self.pending) {
            let frame_bytes: Vec<u8> = self.pending.drain(..end_idx).collect();
            let Ok(frame_str) = std::str::from_utf8(&frame_bytes) else {
                out.extend_from_slice(&frame_bytes);
                continue;
            };
            if let Flow::NeedsHistory = self.process_frame(frame_str, &mut out) {
                // Hold this frame and the rest until `seed` has run
                let rest = std::mem::replace(&mut self.pending, frame_bytes);
                self.pending.extend_from_slice(&rest);
                break;
            }
        }
        out
    }

    /// The session whose history the stream needs before it can go on, once per request.
    /// Fetch it and pass it to [`Self::seed`], then call `push_chunk(&[])` to continue.
    pub fn take_history_request(&mut self) -> Option<HistoryRequest> {
        self.history_request.take()
    }

    /// Whether anything in a session is folded.
    pub fn is_folded(&self, session_id: &str) -> bool {
        self.folds.of(session_id).is_some()
    }

    /// The next folded session to draw again: fetch its history for [`Self::redraw`].
    pub fn take_redraw(&mut self) -> Option<HistoryRequest> {
        self.redraws.pop_front()
    }

    /// Continues the cards the client already has from `history` (that session's newest
    /// `/message` page, as upstream sent it). `None` when it couldn't be read: the stream then
    /// goes on without it.
    pub fn seed(&mut self, session_id: &str, history: Option<Value>) -> Vec<u8> {
        if self.seeded.len() >= MAX_TRACKED_MESSAGES {
            self.seeded.clear();
        }
        if self.decided.len() >= MAX_TRACKED_MESSAGES {
            self.decided.clear();
        }
        let known = !self.seeded.insert(session_id.to_owned());
        self.decided.insert(session_id.to_owned());
        let Some(mut view) = history else {
            return Vec::new();
        };
        let said = if known { HashMap::new() } else { said_texts(&view) };
        // What the client drew: the same rewrite its history page went through
        rewrite_messages(&mut view, self.client);
        let Some(messages) = view.get("data").and_then(Value::as_array).or_else(|| view.as_array()) else {
            return Vec::new();
        };
        if !known {
            self.continue_cards(session_id, messages, said);
        }
        self.adopt_shells(session_id, messages);
        let mut out = Vec::new();
        self.draw_folds(session_id, messages, TurnState::Working, None, &mut out);
        out
    }

    /// Draws a session's folds again from `history`: after `change`, or as its turn ended.
    pub fn redraw(&mut self, session_id: &str, history: Option<Value>, last: TurnState, change: Option<&Change>) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some(mut view) = history {
            rewrite_messages(&mut view, self.client);
            if let Some(messages) = view.get("data").and_then(Value::as_array) {
                self.draw_folds(session_id, messages, last, change, &mut out);
            }
        }
        out
    }

    /// Whether the client has this text already: history may be ahead of the stream.
    fn is_drawn(&self, session_id: &str, message: &str, ordinal: u64) -> bool {
        let Some(current) = self.current.get(session_id) else { return true };
        match message.cmp(current.as_str()) {
            std::cmp::Ordering::Less => true,
            std::cmp::Ordering::Greater => false,
            std::cmp::Ordering::Equal => self
                .messages
                .get(&(session_id.to_owned(), message.to_owned()))
                .is_some_and(|state| ordinal < state.next_text_ordinal),
        }
    }

    fn draw_folds(&mut self, session_id: &str, messages: &[Value], last: TurnState, change: Option<&Change>, out: &mut Vec<u8>) {
        let folds = change.map(|change| Arc::clone(&change.after)).or_else(|| self.folds.of(session_id)).unwrap_or_default();
        let turns = folds::turns(messages, last);
        let template = Map::from_iter([("created".to_owned(), json!(now_ms()))]);
        let before = self.live_folds.remove(session_id);
        // A turn that just ended may be followed by one already
        let recent = turns.len().saturating_sub(2);
        for (index, turn) in turns.iter().enumerate() {
            let closed = folds.is_closed(turn.key);
            let wanted = match change {
                Some(Change { turn: Some(one), .. }) => one == turn.key,
                Some(change) => closed != change.before.is_closed(turn.key),
                None => closed && index >= recent,
            };
            let running = turn.state == TurnState::Working;
            if closed && running {
                let line_at = turn.slots.first().filter(|slot| self.is_drawn(session_id, slot.message, slot.ordinal));
                let writing = turn.slots.last().map(|slot| (slot.message.to_owned(), slot.ordinal, slot.text.to_owned()));
                self.live_folds.insert(session_id.to_owned(), LiveFold {
                    id: line_at.map(|slot| slot.message.to_owned()),
                    line_at: line_at.map(|slot| (slot.message.to_owned(), slot.ordinal)),
                    calls: turn.calls(),
                    started: turn.start,
                    writing: writing.filter(|(_, _, text)| native_card_body(text).is_none()),
                });
            }
            if !wanted {
                continue;
            }
            let texts = closed.then(|| turn.folded()).flatten();
            for (at, slot) in turn.slots.iter().enumerate() {
                let text = texts.as_ref().and_then(|texts| texts.get(at)).map_or(slot.text, |text| text);
                if self.is_drawn(session_id, slot.message, slot.ordinal) {
                    self.emit_text(&template, session_id, slot.message, slot.ordinal, text, out);
                }
            }
            if closed || !running {
                continue;
            }
            // What the stream knows of the open turn is newer
            if let Some((message, ordinal, text)) = before.as_ref().and_then(|fold| fold.writing.as_ref()) {
                self.emit_text(&template, session_id, message, *ordinal, text, out);
            }
            if let Some((message, ordinal, card)) = self.open_card(session_id) {
                self.emit_text(&template, session_id, &message, ordinal, &card, out);
            }
        }
    }

    /// The card that still takes steps, closed as the client needs it.
    fn open_card(&self, session_id: &str) -> Option<(String, u64, String)> {
        let anchor = self.card_anchors.get(session_id)?;
        let state = self.messages.get(&(session_id.to_owned(), anchor.to_owned()))?;
        Some((anchor.to_owned(), state.open_card_ordinal?, format!("{}{FENCE_CLOSE}", state.open_card_buf)))
    }

    /// A text began in a folded turn: the client gets the fold's line or nothing in its place.
    fn cover_slot(&mut self, template: &Map<String, Value>, session_id: &str, msg_id: &str, ordinal: u64, out: &mut Vec<u8>) {
        let Some(fold) = self.live_folds.get_mut(session_id) else { return };
        let text = if fold.line_at.is_none() {
            fold.id.get_or_insert_with(|| msg_id.to_owned());
            fold.line_at = Some((msg_id.to_owned(), ordinal));
            fold.line()
        } else {
            String::new()
        };
        self.emit_text(template, session_id, msg_id, ordinal, &text, out);
    }

    /// Counts a call in a folded turn's line.
    fn count_call(&mut self, template: &Map<String, Value>, session_id: &str, id: &str, out: &mut Vec<u8>) {
        let Some(fold) = self.live_folds.get_mut(session_id) else { return };
        if !fold.calls.insert(id.to_owned()) {
            return;
        }
        if let Some((message, ordinal)) = fold.line_at.clone() {
            let line = fold.line();
            self.emit_text(template, session_id, &message, ordinal, &line, out);
        }
    }

    /// Marks where a message's steps went into an older message's card, as history does.
    fn mark_joined(&mut self, template: &Map<String, Value>, session_id: &str, msg_id: &str, out: &mut Vec<u8>) {
        let state = self.state_for(session_id, msg_id);
        if state.joined_ordinal.is_some() {
            return;
        }
        let ordinal = state.next_text_ordinal;
        state.next_text_ordinal = ordinal.saturating_add(1);
        state.joined_ordinal = Some(ordinal);
        self.emit_started(template, session_id, msg_id, ordinal, out);
        self.emit_text(template, session_id, msg_id, ordinal, "", out);
    }

    fn emit_started(&mut self, template: &Map<String, Value>, session_id: &str, msg_id: &str, ordinal: u64, out: &mut Vec<u8>) {
        let data = Map::from_iter([
            ("sessionID".to_owned(), json!(session_id)),
            ("assistantMessageID".to_owned(), json!(msg_id)),
            ("ordinal".to_owned(), json!(ordinal)),
        ]);
        let event = self.make_envelope(template, "session.text.started", data);
        Self::emit_sse_event(out, &event);
    }

    fn continue_cards(&mut self, session_id: &str, messages: &[Value], mut said: HashMap<String, SaidTexts>) {
        let mut ordered: Vec<&Value> = messages.iter().collect();
        if let (Some(first), Some(last)) = (
            ordered.first().and_then(|m| message_created(m)),
            ordered.last().and_then(|m| message_created(m)),
        ) && first > last
        {
            ordered.reverse();
        }
        // The running turn: everything after the last user message or turn boundary
        let start = ordered
            .iter()
            .rposition(|m| is_turn_boundary(m.get("type").and_then(Value::as_str)))
            .map_or(0, |index| index.saturating_add(1));
        let mut open: Option<(&str, u64)> = None;
        for message in ordered.get(start..).unwrap_or_default() {
            if message.get("type").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let (Some(msg_id), Some(parts)) = (
                message.get("id").and_then(Value::as_str),
                message.get("content").and_then(Value::as_array),
            ) else {
                continue;
            };
            let mut ordinal = 0u64;
            let mut said = said.remove(msg_id).unwrap_or_default();
            for part in parts {
                let Some(text) = part.get("text").and_then(Value::as_str) else {
                    open = None;
                    continue;
                };
                let this = ordinal;
                ordinal = ordinal.saturating_add(1);
                let Some(body) = native_card_body(text) else {
                    let is_said = !text.trim().is_empty();
                    if is_said {
                        open = None;
                    }
                    let state = self.state_for(session_id, msg_id);
                    state.joined_ordinal = text.is_empty().then_some(this);
                    // The stream may still have to tell of it, when history was ahead
                    if is_said && let Some(original) = said.texts.pop_front() {
                        state.orig_to_out_ordinal.insert(original, this);
                    }
                    continue;
                };
                for (shell, tool_id) in shell_rows(body) {
                    self.remember_shell_row(&shell, ShellRow {
                        session: session_id.to_owned(),
                        message: msg_id.to_owned(),
                        ordinal: this,
                        tool_id,
                    });
                }
                let state = self.state_for(session_id, msg_id);
                state.closed_cards.insert(this, text.to_owned());
                open = Some((msg_id, this));
            }
            let state = self.state_for(session_id, msg_id);
            if let Some(original) = said.started
                && let Some(this) = state.joined_ordinal.take()
            {
                state.orig_to_out_ordinal.insert(original, this);
            }
            state.next_text_ordinal = state.next_text_ordinal.max(ordinal);
            state.next_card_index = state.next_card_index.max(ordinal);
        }
        // The last card with no reply after it is still collecting this turn's steps
        if let Some((msg_id, ordinal)) = open {
            let state = self.state_for(session_id, msg_id);
            if let Some(mut card) = state.closed_cards.remove(&ordinal) {
                if let Some(open) = card.strip_suffix(FENCE_CLOSE).map(str::len) {
                    card.truncate(open);
                }
                state.open_card_buf = card;
                state.open_card_ordinal = Some(ordinal);
                self.card_anchors.insert(session_id.to_owned(), msg_id.to_owned());
            }
        }
    }

    /// Tracks the cards in `messages` with a background command that still runs, also those of earlier turns.
    fn adopt_shells(&mut self, session_id: &str, messages: &[Value]) {
        for message in messages {
            let (Some(msg_id), Some(parts)) =
                (message.get("id").and_then(Value::as_str), message.get("content").and_then(Value::as_array))
            else {
                continue;
            };
            let texts = parts.iter().filter_map(|part| part.get("text").and_then(Value::as_str));
            for (ordinal, text) in (0u64..).zip(texts) {
                for (shell, tool_id) in native_card_body(text).map(running_shells).unwrap_or_default() {
                    if self.has_shell_row(&shell) {
                        continue;
                    }
                    let state = self.state_for(session_id, msg_id);
                    if state.open_card_ordinal != Some(ordinal) {
                        state.closed_cards.insert(ordinal, text.to_owned());
                    }
                    self.remember_shell_row(&shell, ShellRow {
                        session: session_id.to_owned(),
                        message: msg_id.to_owned(),
                        ordinal,
                        tool_id,
                    });
                }
            }
        }
    }

    /// Whether the card with a background command's start is still tracked.
    fn has_shell_row(&self, shell: &str) -> bool {
        self.shell_rows.get(shell).is_some_and(|row| {
            self.messages
                .get(&(row.session.clone(), row.message.clone()))
                .is_some_and(|state| state.open_card_ordinal == Some(row.ordinal) || state.closed_cards.contains_key(&row.ordinal))
        })
    }

    /// Flushes any trailing incomplete buffer when upstream closes.
    pub fn finish(&mut self) -> Vec<u8> {
        if self.pending.is_empty() {
            return Vec::new();
        }
        std::mem::take(&mut self.pending)
    }

    fn state_for(&mut self, session_id: &str, msg_id: &str) -> &mut MessageStreamState {
        let key = (session_id.to_owned(), msg_id.to_owned());
        if !self.messages.contains_key(&key) {
            if self.order.len() >= MAX_TRACKED_MESSAGES
                && let Some(index) = self.order.iter().position(|(sid, mid)| {
                    self.card_anchors.get(sid) != Some(mid)
                })
                && let Some(oldest) = self.order.remove(index)
            {
                self.messages.remove(&oldest);
            }
            self.order.push_back(key.clone());
            self.messages
                .insert(key.clone(), MessageStreamState::default());
        }
        // Safe because we just inserted if missing
        self.messages.entry(key).or_default()
    }

    fn next_synth_id(&mut self) -> String {
        self.event_seq = self.event_seq.saturating_add(1);
        format!("evt_octc_{}", self.event_seq)
    }

    fn emit_sse_event(out: &mut Vec<u8>, evt: &Value) {
        if let Ok(serialized) = serde_json::to_string(evt) {
            out.extend_from_slice(b"data: ");
            out.extend_from_slice(serialized.as_bytes());
            out.extend_from_slice(b"\n\n");
        }
    }

    fn make_envelope(
        &mut self,
        template: &Map<String, Value>,
        evt_type: &str,
        data: Map<String, Value>,
    ) -> Value {
        let mut env = Map::new();
        env.insert("id".to_owned(), Value::String(self.next_synth_id()));
        env.insert("type".to_owned(), Value::String(evt_type.to_owned()));
        if let Some(created) = template.get("created") {
            env.insert("created".to_owned(), created.clone());
        }
        if let Some(loc) = template.get("location") {
            env.insert("location".to_owned(), loc.clone());
        }
        env.insert("data".to_owned(), Value::Object(data));
        Value::Object(env)
    }

    fn ensure_card_open(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        msg_id: &str,
        out: &mut Vec<u8>,
    ) -> u64 {
        let existing = self
            .messages
            .get(&(session_id.to_owned(), msg_id.to_owned()))
            .and_then(|s| s.open_card_ordinal);
        if let Some(ord) = existing {
            return ord;
        }
        let joined;
        let (ord, opening) = {
            let st = self.state_for(session_id, msg_id);
            joined = st.joined_ordinal.take();
            let ord = joined.unwrap_or(st.next_text_ordinal);
            if joined.is_none() {
                st.next_text_ordinal = ord.saturating_add(1);
            }
            let opening = card_opening(msg_id, st.next_card_index);
            st.next_card_index = st.next_card_index.saturating_add(1);
            st.open_card_ordinal = Some(ord);
            st.open_card_buf.clear();
            st.open_card_buf.push_str(&opening);
            (ord, opening)
        };

        if joined.is_none() {
            self.emit_started(template, session_id, msg_id, ord, out);
            self.cover_slot(template, session_id, msg_id, ord, out);
        }

        if self.client.rune() {
            return ord;
        }

        let mut delta_data = Map::new();
        delta_data.insert("sessionID".to_owned(), Value::String(session_id.to_owned()));
        delta_data.insert(
            "assistantMessageID".to_owned(),
            Value::String(msg_id.to_owned()),
        );
        delta_data.insert("ordinal".to_owned(), json!(ord));
        delta_data.insert("delta".to_owned(), Value::String(opening));
        let delta_evt = self.make_envelope(template, "session.text.delta", delta_data);
        Self::emit_sse_event(out, &delta_evt);

        ord
    }

    fn push_card_line(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        msg_id: &str,
        line_obj: &Value,
        out: &mut Vec<u8>,
    ) {
        let rune = self.client.rune();
        let kind = line_obj.get("k").and_then(Value::as_str).unwrap_or_default();
        let id = line_obj.get("id").and_then(Value::as_str).unwrap_or_default();
        if rune && self.card_is_full(session_id, kind, id) {
            self.close_all_for_session(template, session_id, out);
        }
        let previous_anchor = self.card_anchors.remove(session_id);
        let anchor = previous_anchor.as_deref().unwrap_or(msg_id);
        if rune && anchor != msg_id {
            self.mark_joined(template, session_id, msg_id, out);
        }
        let ord = self.ensure_card_open(template, session_id, anchor, out);
        if rune && kind == "tc" {
            self.count_call(template, session_id, id, out);
        }
        let state = self.state_for(session_id, anchor);
        match kind {
            "tc" => {
                state.running.insert(id.to_owned());
            }
            "tr" => {
                state.running.remove(id);
            }
            _ => {}
        }
        // The card goes out whole each time, so a new report can take the last one's place
        let earlier = (rune && matches!(kind, "tp" | "tr")).then(|| take_progress(&mut state.open_card_buf, id)).flatten();
        let line = if let Some(mut meta) = earlier {
            let mut merged = line_obj.clone();
            if let Some(fields) = merged.as_object_mut() {
                if let Some(Value::Object(newer)) = fields.remove("meta") {
                    meta.extend(newer);
                }
                fields.insert("meta".to_owned(), Value::Object(meta));
            }
            encode_card_line(&merged)
        } else {
            encode_card_line(line_obj)
        };
        let buf = &mut state.open_card_buf;
        buf.push_str(&line);

        if rune {
            // A history refresh can replace the client's open text part with an
            // already-closed fence. Appending records then displays them as prose.
            // Replace the slot with a complete fence; per-tool status is still live.
            let mut text = String::with_capacity(buf.len() + FENCE_CLOSE.len());
            text.push_str(buf);
            text.push_str(FENCE_CLOSE);
            self.emit_card_snapshot(template, session_id, anchor, ord, &text, out);
            if let (Some(shell), Some(tool_id)) = (
                line_obj.pointer("/meta/shellID").and_then(Value::as_str),
                line_obj.get("id").and_then(Value::as_str),
            ) {
                self.remember_shell_row(shell, ShellRow {
                    session: session_id.to_owned(),
                    message: anchor.to_owned(),
                    ordinal: ord,
                    tool_id: tool_id.to_owned(),
                });
            }
            self.card_anchors.insert(
                session_id.to_owned(),
                previous_anchor.unwrap_or_else(|| msg_id.to_owned()),
            );
            return;
        }

        let mut delta_data = Map::new();
        delta_data.insert("sessionID".to_owned(), Value::String(session_id.to_owned()));
        delta_data.insert(
            "assistantMessageID".to_owned(),
            Value::String(anchor.to_owned()),
        );
        delta_data.insert("ordinal".to_owned(), json!(ord));
        delta_data.insert("delta".to_owned(), Value::String(line));
        let delta_evt = self.make_envelope(template, "session.text.delta", delta_data);
        Self::emit_sse_event(out, &delta_evt);
    }

    /// Whether the session's open card has no room for one more step. Its running calls still
    /// settle in it.
    fn card_is_full(&self, session_id: &str, kind: &str, id: &str) -> bool {
        matches!(kind, "tc" | "r")
            && self
                .card_anchors
                .get(session_id)
                .and_then(|anchor| self.messages.get(&(session_id.to_owned(), anchor.clone())))
                .is_some_and(|state| {
                    state.open_card_buf.len() > MAX_CARD_BYTES
                        && state.running.is_empty()
                        // A thought's later text belongs where it started
                        && !state.open_card_buf.contains(&format!("\n{{\"id\":{}", Value::from(id)))
                })
    }

    fn close_card_if_open(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        msg_id: &str,
        out: &mut Vec<u8>,
    ) {
        let Some((ord, full_text)) = self
            .messages
            .get_mut(&(session_id.to_owned(), msg_id.to_owned()))
            .and_then(|st| {
                let ord = st.open_card_ordinal.take()?;
                st.open_card_buf.push_str(FENCE_CLOSE);
                let full = std::mem::take(&mut st.open_card_buf);
                Some((ord, full))
            })
        else {
            return;
        };

        let mut delta_data = Map::new();
        delta_data.insert("sessionID".to_owned(), Value::String(session_id.to_owned()));
        delta_data.insert(
            "assistantMessageID".to_owned(),
            Value::String(msg_id.to_owned()),
        );
        delta_data.insert("ordinal".to_owned(), json!(ord));
        delta_data.insert("delta".to_owned(), Value::String(FENCE_CLOSE.to_owned()));
        let delta_evt = self.make_envelope(template, "session.text.delta", delta_data);
        Self::emit_sse_event(out, &delta_evt);

        self.emit_card_snapshot(template, session_id, msg_id, ord, &full_text, out);
    }

    fn emit_card_snapshot(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        msg_id: &str,
        ordinal: u64,
        text: &str,
        out: &mut Vec<u8>,
    ) {
        // A folded turn shows its cards once it is opened
        if !self.live_folds.contains_key(session_id) {
            self.emit_text(template, session_id, msg_id, ordinal, text, out);
        }
    }

    /// Puts `text` in place of one of the client's texts.
    fn emit_text(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        msg_id: &str,
        ordinal: u64,
        text: &str,
        out: &mut Vec<u8>,
    ) {
        let data = Map::from_iter([
            ("sessionID".to_owned(), json!(session_id)),
            ("assistantMessageID".to_owned(), json!(msg_id)),
            ("ordinal".to_owned(), json!(ordinal)),
            ("text".to_owned(), json!(text)),
        ]);
        let end_evt = self.make_envelope(template, "session.text.ended", data);
        Self::emit_sse_event(out, &end_evt);
    }

    fn remember_shell_row(&mut self, shell: &str, row: ShellRow) {
        if self.shell_rows.len() >= MAX_TRACKED_MESSAGES.saturating_mul(4) {
            let tracked: HashSet<(&str, &str)> = self
                .messages
                .keys()
                .map(|(session, message)| (session.as_str(), message.as_str()))
                .collect();
            self.shell_rows
                .retain(|_, row| tracked.contains(&(row.session.as_str(), row.message.as_str())));
        }
        self.shell_rows.insert(shell.to_owned(), row);
    }

    /// Rune draws a finished background shell as its own row. Put its output on the
    /// shell row that started it instead, and keep the inbox item out of the client.
    fn fold_shell_result(&mut self, ctx: &SseEventCtx<'_>, out: &mut Vec<u8>) -> bool {
        let Some(item) = ctx.data_obj.get("item") else {
            return false;
        };
        if item.get("type").and_then(Value::as_str) != Some("synthetic") {
            return false;
        }
        let Some(mut result) = item.get("payload").and_then(ShellResult::from_payload) else {
            return false;
        };
        result.ended = result.ended.or(ctx.created);
        let Some(row) = self.shell_rows.remove(result.shell_id) else {
            return false;
        };
        let lines = result.card_lines(Some(&row.tool_id));
        let key = (row.session, row.message);
        let Some(state) = self.messages.get_mut(&key) else {
            return false;
        };
        let (text, settled) = if state.open_card_ordinal == Some(row.ordinal) {
            state.open_card_buf.push_str(&lines);
            let mut text = String::with_capacity(state.open_card_buf.len() + FENCE_CLOSE.len());
            text.push_str(&state.open_card_buf);
            text.push_str(FENCE_CLOSE);
            (text, false)
        } else if let Some(mut card) = state.closed_cards.remove(&row.ordinal) {
            append_card_body(&mut card, &lines);
            (card, true)
        } else {
            return false;
        };
        let (session, message) = &key;
        self.emit_card_snapshot(ctx.evt_obj, session, message, row.ordinal, &text, out);
        if settled && self.folds.of(session).is_some() {
            // Its turn may be folded
            let last = if self.current.contains_key(session) { TurnState::Working } else { TurnState::Done };
            self.redraws.push_back(HistoryRequest { session: session.to_owned(), last });
        }
        if settled && let Some(state) = self.messages.get_mut(&key) {
            state.closed_cards.insert(row.ordinal, text);
        }
        true
    }

    fn close_all_for_session(
        &mut self,
        template: &Map<String, Value>,
        session_id: &str,
        out: &mut Vec<u8>,
    ) {
        if self.client.rune() {
            if let Some(anchor) = self.card_anchors.remove(session_id)
                && let Some(state) = self.messages.get_mut(&(session_id.to_owned(), anchor))
                && let Some(ordinal) = state.open_card_ordinal.take()
            {
                let mut card = std::mem::take(&mut state.open_card_buf);
                card.push_str(FENCE_CLOSE);
                state.running.clear();
                state.closed_cards.insert(ordinal, card);
            }
            return;
        }
        let open_msgs: Vec<String> = self
            .messages
            .iter()
            .filter_map(|((sid, mid), st)| {
                if sid == session_id && st.open_card_ordinal.is_some() {
                    Some(mid.clone())
                } else {
                    None
                }
            })
            .collect();
        for mid in open_msgs {
            self.close_card_if_open(template, session_id, &mid, out);
        }
    }
}

struct SseEventCtx<'a> {
    frame: &'a str,
    evt_type: &'a str,
    evt_obj: &'a Map<String, Value>,
    data_obj: &'a Map<String, Value>,
    session_id: &'a str,
    msg_id: &'a str,
    created: Option<i64>,
}

impl SseCardRewriter {
    fn handle_reasoning_event(&mut self, ctx: &SseEventCtx<'_>, out: &mut Vec<u8>) {
        let ord = ctx
            .data_obj
            .get("ordinal")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        match ctx.evt_type {
            "session.reasoning.started" => {
                let t0 = ctx.created.unwrap_or(0);
                self.state_for(ctx.session_id, ctx.msg_id)
                    .reasoning_bufs
                    .insert(ord, (t0, String::new()));
                let mut line = Map::new();
                line.insert("k".to_owned(), Value::String("r".to_owned()));
                line.insert(
                    "id".to_owned(),
                    Value::String(format!("{}:r:{ord}", ctx.msg_id)),
                );
                line.insert("st".to_owned(), Value::String("running".to_owned()));
                if t0 > 0 {
                    line.insert("t0".to_owned(), json!(t0));
                }
                self.push_card_line(ctx.evt_obj, ctx.session_id, ctx.msg_id, &Value::Object(line), out);
            }
            "session.reasoning.delta" => {
                let delta = ctx
                    .data_obj
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let st = self.state_for(ctx.session_id, ctx.msg_id);
                let entry = st
                    .reasoning_bufs
                    .entry(ord)
                    .or_insert_with(|| (ctx.created.unwrap_or(0), String::new()));
                if entry.1.len() < MAX_REASONING_CHARS {
                    entry.1.push_str(delta);
                }
            }
            "session.reasoning.ended" => {
                let prev = self
                    .state_for(ctx.session_id, ctx.msg_id)
                    .reasoning_bufs
                    .remove(&ord);
                let t0 = prev.as_ref().map(|(t, _)| *t).filter(|t| *t > 0);
                let text = ctx
                    .data_obj
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_str(s, MAX_REASONING_CHARS))
                    .or_else(|| prev.map(|(_, s)| truncate_str(&s, MAX_REASONING_CHARS)))
                    .unwrap_or_default();
                let mut line = Map::new();
                line.insert("k".to_owned(), Value::String("r".to_owned()));
                line.insert(
                    "id".to_owned(),
                    Value::String(format!("{}:r:{ord}", ctx.msg_id)),
                );
                line.insert("st".to_owned(), Value::String("done".to_owned()));
                if let Some(v) = t0 {
                    line.insert("t0".to_owned(), json!(v));
                }
                if let Some(v) = ctx.created {
                    line.insert("t1".to_owned(), json!(v));
                }
                line.insert("text".to_owned(), Value::String(text));
                self.push_card_line(ctx.evt_obj, ctx.session_id, ctx.msg_id, &Value::Object(line), out);
            }
            _ => {}
        }
    }

    fn emit_tool_settled(&mut self, ctx: &SseEventCtx<'_>, id: &str, out: &mut Vec<u8>) {
        let is_error = ctx.evt_type == "session.tool.failed";
        let (out_text, files) = extract_content_and_files(ctx.data_obj.get("content"));
        let meta = pick_relevant_metadata(ctx.data_obj.get("metadata"));
        let err_msg = extract_error_message(ctx.data_obj);

        let mut tr = Map::new();
        tr.insert("k".to_owned(), Value::String("tr".to_owned()));
        let cached_name = self
            .state_for(ctx.session_id, ctx.msg_id)
            .tool_names
            .remove(id);
        if let Some(name) = cached_name.or_else(|| {
            ctx.data_obj.get("name").and_then(Value::as_str).map(str::to_owned)
        }) {
            tr.insert("name".to_owned(), Value::String(name));
        }
        tr.insert("id".to_owned(), Value::String(format!("{}:t:{id}", ctx.msg_id)));
        tr.insert(
            "st".to_owned(),
            Value::String(if is_error { "error" } else { "done" }.to_owned()),
        );
        tr.insert("out".to_owned(), Value::String(out_text));
        tr.insert("err".to_owned(), Value::Bool(is_error));
        if let Some(v) = ctx.created {
            tr.insert("t1".to_owned(), json!(v));
        }
        if let Some(m) = meta {
            tr.insert("meta".to_owned(), m);
        }
        if !files.is_empty() {
            tr.insert("files".to_owned(), Value::Array(files));
        }
        if let Some(em) = err_msg {
            tr.insert("errMsg".to_owned(), Value::String(em));
        }
        self.push_card_line(ctx.evt_obj, ctx.session_id, ctx.msg_id, &Value::Object(tr), out);
    }

    fn handle_tool_event(&mut self, ctx: &SseEventCtx<'_>, out: &mut Vec<u8>) {
        let id = ctx
            .data_obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if ctx.evt_type == "session.tool.input.started" {
            let name = ctx
                .data_obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            if (self.client == Client::Desktop && HTML_TOOLS.contains(&name.as_str()))
                || (!self.client.rune() && is_question_tool(&name))
            {
                self.close_all_for_session(ctx.evt_obj, ctx.session_id, out);
                let state = self.state_for(ctx.session_id, ctx.msg_id);
                state.joined_ordinal = None;
                state.passthrough_tools.insert(id);
                out.extend_from_slice(ctx.frame.as_bytes());
                return;
            }
            if !id.is_empty() {
                self.state_for(ctx.session_id, ctx.msg_id)
                    .tool_names
                    .insert(id, name);
            }
            return;
        }

        let is_settled = matches!(ctx.evt_type, "session.tool.success" | "session.tool.failed");
        let passthrough = self
            .messages
            .get_mut(&(ctx.session_id.to_owned(), ctx.msg_id.to_owned()))
            .is_some_and(|st| {
                if is_settled {
                    st.passthrough_tools.remove(&id)
                } else {
                    st.passthrough_tools.contains(&id)
                }
            });
        if passthrough {
            out.extend_from_slice(ctx.frame.as_bytes());
            return;
        }

        match ctx.evt_type {
            "session.tool.called" => {
                let name = self
                    .messages
                    .get(&(ctx.session_id.to_owned(), ctx.msg_id.to_owned()))
                    .and_then(|st| st.tool_names.get(&id))
                    .map(String::as_str)
                    .or_else(|| ctx.data_obj.get("name").and_then(Value::as_str))
                    .unwrap_or("tool")
                    .to_owned();
                let input = parse_tool_input(ctx.data_obj.get("input"));
                let mut tc = Map::new();
                tc.insert("k".to_owned(), Value::String("tc".to_owned()));
                tc.insert("id".to_owned(), Value::String(format!("{}:t:{id}", ctx.msg_id)));
                tc.insert("name".to_owned(), Value::String(name));
                tc.insert("in".to_owned(), input);
                if let Some(v) = ctx.created {
                    tc.insert("t0".to_owned(), json!(v));
                }
                self.push_card_line(ctx.evt_obj, ctx.session_id, ctx.msg_id, &Value::Object(tc), out);
            }
            "session.tool.progress" => {
                if let Some(meta) = pick_relevant_metadata(ctx.data_obj.get("metadata")) {
                    let mut tp = Map::new();
                    tp.insert("k".to_owned(), Value::String("tp".to_owned()));
                    tp.insert("id".to_owned(), Value::String(format!("{}:t:{id}", ctx.msg_id)));
                    tp.insert("meta".to_owned(), meta);
                    self.push_card_line(ctx.evt_obj, ctx.session_id, ctx.msg_id, &Value::Object(tp), out);
                }
            }
            "session.tool.success" | "session.tool.failed" => {
                self.emit_tool_settled(ctx, &id, out);
            }
            _ => {}
        }
    }

    fn text_ordinal(
        &mut self,
        ctx: &SseEventCtx<'_>,
        out: &mut Vec<u8>,
    ) -> Option<u64> {
        let orig_ord = ctx
            .data_obj
            .get("ordinal")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let assigned = if ctx.evt_type == "session.text.started" {
            if self.client.rune() {
                self.close_all_for_session(ctx.evt_obj, ctx.session_id, out);
            } else {
                self.close_card_if_open(ctx.evt_obj, ctx.session_id, ctx.msg_id, out);
            }
            let st = self.state_for(ctx.session_id, ctx.msg_id);
            st.joined_ordinal = None;
            let out_ord = if let Some(&existing) = st.orig_to_out_ordinal.get(&orig_ord) {
                existing
            } else {
                let assigned = st.next_text_ordinal;
                st.next_text_ordinal = st.next_text_ordinal.saturating_add(1);
                st.orig_to_out_ordinal.insert(orig_ord, assigned);
                assigned
            };
            Some(out_ord)
        } else {
            self.messages
                .get(&(ctx.session_id.to_owned(), ctx.msg_id.to_owned()))
                .and_then(|st| st.orig_to_out_ordinal.get(&orig_ord).copied())
        };
        assigned.filter(|&out_ord| out_ord != orig_ord)
    }

    /// Keeps the texts of a folded turn from the client. Returns true for an event it doesn't get.
    fn hold_text(&mut self, ctx: &SseEventCtx<'_>, ordinal: u64) -> bool {
        let Some(fold) = self.live_folds.get_mut(ctx.session_id) else { return false };
        match ctx.evt_type {
            "session.text.started" => {
                fold.writing = Some((ctx.msg_id.to_owned(), ordinal, String::new()));
                false
            }
            "session.text.delta" => {
                if let (Some((_, at, text)), Some(delta)) = (&mut fold.writing, ctx.data_obj.get("delta").and_then(Value::as_str))
                    && *at == ordinal
                {
                    text.push_str(delta);
                }
                true
            }
            _ => {
                fold.writing = None;
                true
            }
        }
    }

    /// A turn began or ended, so whether the running one is folded has to be asked again.
    fn turn_changed(&mut self, ctx: &SseEventCtx<'_>) {
        let last = match ctx.evt_type {
            "session.execution.succeeded" => Some(TurnState::Done),
            "session.execution.failed" => Some(TurnState::Failed),
            "session.execution.interrupted" => Some(TurnState::Stopped),
            "session.execution.started" | "session.inbox.delivered" => None,
            _ => return,
        };
        self.decided.remove(ctx.session_id);
        if let Some(last) = last {
            self.current.remove(ctx.session_id);
            self.live_folds.remove(ctx.session_id);
            if self.folds.of(ctx.session_id).is_some() {
                self.redraws.push_back(HistoryRequest { session: ctx.session_id.to_owned(), last });
            }
        }
    }

    fn finish_activity_on_event(&mut self, ctx: &SseEventCtx<'_>, out: &mut Vec<u8>) -> bool {
        let execution_boundary = matches!(
            ctx.evt_type,
            "session.execution.started"
                | "session.execution.succeeded"
                | "session.execution.failed"
                | "session.execution.interrupted"
                | "session.inbox.delivered"
        );
        if !execution_boundary && !matches!(ctx.evt_type, "session.step.ended" | "session.step.failed") {
            return false;
        }
        if (execution_boundary && self.client.rune()) || (ctx.msg_id.is_empty() && !self.client.rune()) {
            self.close_all_for_session(ctx.evt_obj, ctx.session_id, out);
        } else if !self.client.rune() {
            self.close_card_if_open(ctx.evt_obj, ctx.session_id, ctx.msg_id, out);
        }
        true
    }

    fn process_frame(&mut self, frame: &str, out: &mut Vec<u8>) -> Flow {
        let mut data_lines: Vec<&str> = Vec::new();
        for line in frame.lines() {
            if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
            }
        }
        if data_lines.is_empty() {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        }
        let joined = data_lines.join("\n");
        let Ok(mut evt) = serde_json::from_str::<Value>(&joined) else {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        };
        let Some(evt_obj) = evt.as_object() else {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        };
        let evt_type = evt_obj.get("type").and_then(Value::as_str).unwrap_or("");
        let Some(data_obj) = evt_obj.get("data").and_then(Value::as_object) else {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        };
        let session_id = data_obj
            .get("sessionID")
            .and_then(Value::as_str)
            .unwrap_or("");
        let msg_id = data_obj
            .get("assistantMessageID")
            .and_then(Value::as_str)
            .unwrap_or("");
        let created = evt_obj.get("created").and_then(Value::as_i64);

        if session_id.is_empty() {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        }
        // A Rune client that connected while this session was busy already shows its cards
        // from history. Pick those up first, or its events would start new cards.
        // A folded session's turn may begin folded, too.
        if self.client.rune() && !msg_id.is_empty() {
            let undecided = !self.decided.contains(session_id) && self.folds.of(session_id).is_some();
            if self.current.get(session_id).is_none_or(|current| current != msg_id) {
                self.current.insert(session_id.to_owned(), msg_id.to_owned());
            }
            if undecided || !self.seeded.contains(session_id) {
                self.history_request = Some(HistoryRequest { session: session_id.to_owned(), last: TurnState::Working });
                return Flow::NeedsHistory;
            }
        }

        // A background command may end long after its start, which this stream may not have seen
        let ended = (self.client.rune() && evt_type == "session.inbox.enqueued")
            .then(|| data_obj.get("item")?.get("payload").and_then(ShellResult::from_payload))
            .flatten();
        if let Some(ShellResult { shell_id, .. }) = ended
            && !self.has_shell_row(shell_id)
            && self.sought_shell.as_deref() != Some(shell_id)
        {
            self.sought_shell = Some(shell_id.to_owned());
            self.history_request = Some(HistoryRequest { session: session_id.to_owned(), last: TurnState::Done });
            return Flow::NeedsHistory;
        }

        let ctx = SseEventCtx {
            frame,
            evt_type,
            evt_obj,
            data_obj,
            session_id,
            msg_id,
            created,
        };
        if self.client.rune() && evt_type == "session.inbox.enqueued" && self.fold_shell_result(&ctx, out) {
            return Flow::Done;
        }
        if self.client.rune() {
            self.turn_changed(&ctx);
        }
        if self.finish_activity_on_event(&ctx, out) || msg_id.is_empty() {
            out.extend_from_slice(frame.as_bytes());
            return Flow::Done;
        }

        if evt_type.starts_with("session.reasoning.") {
            self.handle_reasoning_event(&ctx, out);
        } else if evt_type.starts_with("session.tool.") {
            self.handle_tool_event(&ctx, out);
        } else if matches!(
            evt_type,
            "session.text.started" | "session.text.delta" | "session.text.ended"
        ) {
            let snapshot = self.client.rune() && evt_type == "session.text.ended";
            let route_widgets = self.client.routes_widgets();
            let owner = snapshot.then(|| {
                let ordinal = data_obj.get("ordinal").and_then(Value::as_u64).unwrap_or(0);
                format!("history:{msg_id}:{ordinal}")
            });
            let ordinal = self.text_ordinal(&ctx, out);
            let shown = ordinal.or_else(|| data_obj.get("ordinal").and_then(Value::as_u64)).unwrap_or(0);
            if self.hold_text(&ctx, shown) {
                return Flow::Done;
            }
            let (session, message) = (session_id.to_owned(), msg_id.to_owned());
            let begins = evt_type == "session.text.started" && self.live_folds.contains_key(&session);
            let mut changed = false;
            if let Some(data) = evt.get_mut("data").and_then(Value::as_object_mut) {
                if let Some(ordinal) = ordinal {
                    data.insert("ordinal".to_owned(), json!(ordinal));
                    changed = true;
                }
                // The end event replaces the streamed text with this authoritative snapshot.
                if let Some(owner) = &owner && let Some(text) = data.get_mut("text") {
                    if route_widgets {
                        changed |= assistant_widgets::rewrite_text(text);
                    }
                    changed |= stamp_embedded_cards(text, owner);
                }
            }
            if changed {
                Self::emit_sse_event(out, &evt);
            } else {
                out.extend_from_slice(frame.as_bytes());
            }
            if begins && let Some(event) = evt.as_object() {
                self.cover_slot(event, &session, &message, shown, out);
            }
        } else {
            out.extend_from_slice(frame.as_bytes());
        }
        Flow::Done
    }
}

fn now_ms() -> u64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
}

/// Finds the byte index just past the first SSE frame boundary (`\n\n` or `\r\n\r\n`).
fn find_frame_boundary(buf: &[u8]) -> Option<usize> {
    let mut i = 0usize;
    while i.saturating_add(1) < buf.len() {
        if buf.get(i) == Some(&b'\n') && buf.get(i.saturating_add(1)) == Some(&b'\n') {
            return Some(i.saturating_add(2));
        }
        if i.saturating_add(3) < buf.len()
            && buf.get(i) == Some(&b'\r')
            && buf.get(i.saturating_add(1)) == Some(&b'\n')
            && buf.get(i.saturating_add(2)) == Some(&b'\r')
            && buf.get(i.saturating_add(3)) == Some(&b'\n')
        {
            return Some(i.saturating_add(4));
        }
        i = i.saturating_add(1);
    }
    None
}

#[cfg(test)]
mod tests {
    /// The rewrite on a response's bytes; `None` when it left them alone.
    fn rewrite_messages_json(bytes: &[u8], client: Client) -> Option<Vec<u8>> {
        let mut root = serde_json::from_slice(bytes).ok()?;
        rewrite_messages(&mut root, client).then(|| serde_json::to_vec(&root).ok()).flatten()
    }

    use super::*;

    /// Feeds a stream that started with its sessions idle: history requests get no page.
    fn feed(rewriter: &mut SseCardRewriter, chunk: &[u8]) -> Vec<u8> {
        let mut out = rewriter.push_chunk(chunk);
        while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
            rewriter.seed(&session, None);
            out.extend(rewriter.push_chunk(&[]));
        }
        out
    }

    fn sse_events(out: &[u8]) -> Vec<Value> {
        String::from_utf8_lossy(out)
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect()
    }

    #[test]
    fn a_text_history_was_ahead_with_keeps_its_number() {
        // Read as its first step started, history may already have the text the stream tells of next
        for text in ["", "Look"] {
            let history = json!({ "data": [
                { "id": "msg_u", "type": "user", "time": { "created": 1 }, "text": "go" },
                { "id": "m1", "type": "assistant", "time": { "created": 2 }, "content": [{ "type": "text", "text": text }] }
            ] });
            let mut page = Some(history);
            let mut rewriter = SseCardRewriter::new(Client::Desktop, Arc::default());
            let mut out = Vec::new();
            for event in [
                json!({"type":"session.step.started","data":{"sessionID":"s","assistantMessageID":"m1"}}),
                json!({"type":"session.text.started","data":{"sessionID":"s","assistantMessageID":"m1","ordinal":0}}),
                json!({"type":"session.text.delta","data":{"sessionID":"s","assistantMessageID":"m1","ordinal":0,"delta":"Look"}}),
                json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m1","id":"c1","name":"read"}}),
                json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m1","id":"c1","input":{"path":"a"}}}),
            ] {
                out.extend(rewriter.push_chunk(format!("data: {event}\n\n").as_bytes()));
                while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
                    out.extend(rewriter.seed(&session, page.take()));
                    out.extend(rewriter.push_chunk(&[]));
                }
            }
            let numbers: Vec<Option<u64>> = sse_events(&out)
                .iter()
                .filter(|event| event.get("type").and_then(Value::as_str) == Some("session.text.started"))
                .map(|event| event.pointer("/data/ordinal").and_then(Value::as_u64))
                .collect();
            assert_eq!(numbers, [Some(0), Some(1)], "{text:?}");
        }
    }

    #[test]
    fn stream_joining_a_busy_turn_continues_its_history_card() -> Result<(), String> {
        // The client loaded history while m1's shell ran, then m2 started: both belong in
        // m1's card, as they would have on a stream that saw the whole turn
        let history = json!({ "data": [
            { "id": "msg_u", "type": "user", "time": { "created": 1 }, "text": "go" },
            { "id": "m1", "type": "assistant", "time": { "created": 2 }, "content": [{
                "type": "tool", "id": "c1", "name": "shell",
                "state": { "status": "running", "input": { "command": "sleep 5" } }
            }] }
        ] });
        let mut page = Some(history);
        let mut rewriter = SseCardRewriter::new(Client::Browser, Arc::default());
        let mut out = Vec::new();
        for event in [
            json!({"type":"session.tool.success","data":{"sessionID":"s","assistantMessageID":"m1","id":"c1","content":[{"type":"text","text":"done"}]}}),
            json!({"type":"session.step.ended","data":{"sessionID":"s","assistantMessageID":"m1"}}),
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m2","id":"c2","name":"read"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m2","id":"c2","input":{"path":"a"}}}),
        ] {
            out.extend(rewriter.push_chunk(format!("data: {event}\n\n").as_bytes()));
            while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
                assert_eq!(session, "s");
                rewriter.seed(&session, page.take());
                out.extend(rewriter.push_chunk(&[]));
            }
        }
        let events = sse_events(&out);
        let kinds: Vec<&str> = events.iter().filter_map(|e| e.get("type").and_then(Value::as_str)).collect();
        // m2 only gets the empty text that history has for steps drawn elsewhere
        assert_eq!(kinds.iter().filter(|kind| **kind == "session.text.started").count(), 1, "{kinds:?}");
        let last = events
            .iter()
            .rfind(|e| e.get("type").and_then(Value::as_str) == Some("session.text.ended"))
            .ok_or("no snapshot")?;
        assert_eq!(last.pointer("/data/assistantMessageID").and_then(Value::as_str), Some("m1"));
        assert_eq!(last.pointer("/data/ordinal").and_then(Value::as_u64), Some(0));
        let text = last.pointer("/data/text").and_then(Value::as_str).ok_or("no text")?;
        assert!(text.contains(r#""k":"tc""#) && text.contains("m1:t:c1") && text.contains(r#""k":"tr""#), "{text}");
        assert!(text.contains("m2:t:c2") && text.ends_with(FENCE_CLOSE), "{text}");
        Ok(())
    }

    #[test]
    fn desktop_draws_html_calls_itself() -> Result<(), String> {
        let call = json!({ "type": "tool", "id": "c2", "name": "html_show", "state": { "status": "completed",
            "input": { "html": "<b>hi</b>" }, "metadata": { "mcpApp": { "meta": { "html": "<b>hi</b>" } } } } });
        let page = |client| {
            let mut page = json!({ "data": [{ "id": "msg_a", "type": "assistant", "time": { "created": 1 }, "content": [
                { "type": "tool", "id": "c1", "name": "read", "state": { "status": "completed", "input": {} } }, &call,
                { "type": "tool", "id": "c3", "name": "read", "state": { "status": "completed", "input": {} } }
            ] }] });
            rewrite_messages(&mut page, client);
            page
        };
        let desktop = page(Client::Desktop);
        assert_eq!(desktop.pointer("/data/0/content/1"), Some(&call));
        assert_eq!(desktop.pointer("/data/0/content").and_then(Value::as_array).map(Vec::len), Some(3));
        let web = page(Client::Browser);
        assert_eq!(web.pointer("/data/0/content").and_then(Value::as_array).map(Vec::len), Some(1));
        let text = web.pointer("/data/0/content/0/text").and_then(Value::as_str).ok_or("no card")?;
        assert!(text.contains(r#""meta":{"html":true}"#), "{text}");

        let events = [
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m","id":"c2","name":"html_show"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m","id":"c2","input":{"html":"x"}}}),
            json!({"type":"session.tool.success","data":{"sessionID":"s","assistantMessageID":"m","id":"c2","content":[]}}),
        ];
        let stream = events.each_ref().map(|event| format!("data: {event}\n\n")).concat();
        let live = |client| sse_events(&feed(&mut SseCardRewriter::new(client, Arc::default()), stream.as_bytes()));
        assert_eq!(live(Client::Desktop), events);
        for name in HTML_TOOLS {
            let call = Map::from_iter([("type".to_owned(), json!("tool")), ("name".to_owned(), json!(name))]);
            assert!(stays_native(&call, Client::Desktop) && !stays_native(&call, Client::Browser), "{name}");
        }
        assert!(live(Client::Browser).iter().all(|event| event.pointer("/type") != Some(&json!("session.tool.called"))));
        Ok(())
    }

    /// The form for the answer doesn't need the call, so the timeline has a card from the start, and
    /// the same one after a reload.
    #[test]
    fn questions_are_cards_while_they_wait_and_after() -> Result<(), String> {
        let started = json!({"type":"session.tool.input.started","data":{"sessionID":"s1","assistantMessageID":"m1","id":"q1","name":"question"}});
        let settled = json!({"type":"session.tool.success","data":{"sessionID":"s1","assistantMessageID":"m1","id":"q1",
            "content":[{"type":"text","text":"done"}],"metadata":{"answers":[["Red"]]}}});
        let events = [
            started,
            json!({"type":"session.tool.called","data":{"sessionID":"s1","assistantMessageID":"m1","id":"q1","input":{"questions":[{"question":"Which?"}]}}}),
            settled,
        ];
        for client in [Client::Browser, Client::Desktop, Client::Other] {
            let mut rewriter = SseCardRewriter::new(client, Arc::default());
            let mut out = Vec::new();
            for event in &events {
                out.extend(feed(&mut rewriter, format!("data: {event}\n\n").as_bytes()));
            }
            let text = String::from_utf8(out).map_err(|err| err.to_string())?;
            let native = text.contains("session.tool.called");
            assert_eq!(native, client == Client::Other, "{client:?}: {text}");
            assert_eq!(text.contains("Red") && text.contains("tool-cards"), client != Client::Other, "{client:?}: {text}");
        }
        for (client, native) in [(Client::Browser, false), (Client::Desktop, false), (Client::Other, true)] {
            let page = json!({"data":[{"id":"m1","type":"assistant","role":"assistant","content":[
                {"type":"tool","id":"q1","name":"question","state":{"status":"running","input":{"questions":[{"question":"Which?"}]}}}]}]});
            assert_eq!(rewrite_messages_json(page.to_string().as_bytes(), client).is_none(), native, "{client:?}");
        }
        Ok(())
    }

    fn card_events(out: &[u8]) -> Result<String, String> {
        let text = std::str::from_utf8(out).map_err(|err| err.to_string())?;
        let last = text.lines().rev().find(|line| line.contains("session.text.ended")).ok_or("no card")?;
        let event: Value = serde_json::from_str(last.trim_start_matches("data: ")).map_err(|err| err.to_string())?;
        event.pointer("/data/text").and_then(Value::as_str).map(str::to_owned).ok_or_else(|| "no text".to_owned())
    }

    fn tool_event(kind: &str, id: &str, rest: &Value) -> Vec<u8> {
        let mut data = json!({"sessionID":"s1","assistantMessageID":"m1","id":id});
        if let (Some(data), Some(rest)) = (data.as_object_mut(), rest.as_object()) {
            data.extend(rest.clone());
        }
        format!("data: {}\n\n", json!({"type":format!("session.tool.{kind}"),"data":data})).into_bytes()
    }

    #[test]
    fn screenshots_go_by_their_hash() {
        let bytes = vec![7u8; 4000];
        let uri = format!("data:image/png;base64,{}", STANDARD.encode(&bytes));
        assert_eq!(card_file_uri(&uri), format!("media:{:x}", Sha256::digest(&bytes)));
        for short in ["data:image/png;base64,AAAA", "https://example.com/a.png", "media:ab"] {
            assert_eq!(card_file_uri(short), short);
        }
    }

    #[test]
    fn a_running_call_keeps_only_its_last_report() -> Result<(), String> {
        let mut rewriter = SseCardRewriter::new(Client::Desktop, Arc::default());
        feed(&mut rewriter, &tool_event("input.started", "t1", &json!({"name":"shell"})));
        feed(&mut rewriter, &tool_event("called", "t1", &json!({"input":{"command":"make"}})));
        feed(&mut rewriter, &tool_event("progress", "t1", &json!({"metadata":{"shellID":"sh1","output":"one"}})));
        for n in 0..50 {
            feed(&mut rewriter, &tool_event("progress", "t1", &json!({"metadata":{"output":format!("line {n}")}})));
        }
        let card = card_events(&feed(&mut rewriter, &tool_event("progress", "t1", &json!({"metadata":{"output":"last"}}))))?;
        assert_eq!(card.matches("\"k\":\"tp\"").count(), 1, "{card}");
        assert!(card.contains("last") && card.contains("sh1") && !card.contains("line 49"), "{card}");
        let done = card_events(&feed(&mut rewriter, &tool_event("success", "t1", &json!({"content":[{"type":"text","text":"ok"}],"metadata":{"exit":0}}))))?;
        assert!(!done.contains("\"k\":\"tp\"") && done.contains("sh1") && done.contains("\"exit\":0"), "{done}");
        Ok(())
    }

    #[test]
    fn a_full_card_hands_over_to_a_new_one() -> Result<(), String> {
        let output = "x".repeat(MAX_OUTPUT_CHARS);
        let mut rewriter = SseCardRewriter::new(Client::Desktop, Arc::default());
        let mut largest = 0;
        for n in 0..60 {
            let id = format!("t{n}");
            feed(&mut rewriter, &tool_event("input.started", &id, &json!({"name":"shell"})));
            let opened = card_events(&feed(&mut rewriter, &tool_event("called", &id, &json!({"input":{"command":"make"}}))))?;
            let done = card_events(&feed(&mut rewriter, &tool_event("success", &id, &json!({"content":[{"type":"text","text":&output}]}))))?;
            // A call ends in the card it started in
            assert!(opened.contains(&id) && done.contains("make"), "{id}");
            largest = largest.max(done.len());
        }
        assert!(largest < MAX_CARD_BYTES + 2 * MAX_OUTPUT_CHARS, "{largest}");

        let step = |n: usize| json!({"id":format!("m{n}"),"type":"assistant","time":{"created":n},"content":[
            {"type":"tool","id":format!("t{n}"),"name":"shell","state":{"status":"completed","input":{},"content":[{"type":"text","text":&output}]}}]});
        let mut page = json!({"data": (0..60).map(step).collect::<Vec<_>>()});
        rewrite_messages(&mut page, Client::Desktop);
        let cards: Vec<usize> = page.get("data").and_then(Value::as_array).into_iter().flatten()
            .filter_map(|m| m.pointer("/content/0/text").and_then(Value::as_str))
            .map(str::len).filter(|len| *len > 0).collect();
        assert_eq!(cards.len(), 5, "{cards:?}");
        assert!(cards.iter().all(|len| *len < MAX_CARD_BYTES + 1000), "{cards:?}");
        Ok(())
    }

    #[test]
    fn the_footer_gets_only_what_no_card_has() {
        let mut page = json!({"data":{"id":"m1","type":"assistant","content":[
            {"type":"reasoning","text":"hm"},
            {"type":"tool","id":"a","name":"read","state":{"status":"completed"}},
            {"type":"tool","id":"b","name":"html_show","state":{"status":"completed"}}]}});
        rewrite_messages(&mut page, Client::Desktop);
        keep_uncarded(&mut page);
        assert_eq!(page.pointer("/data/content/0/id"), Some(&json!("b")));
        assert_eq!(page.pointer("/data/content/1"), None);
    }

    #[test]
    fn browser_widget_fences_match_in_history_and_settled_events() -> Result<(), serde_json::Error> {
        let original = "```ui\n{\"type\":\"card\",\"title\":\"Example\"}\n```";
        let routed = "```opman-ui\n{\"type\":\"card\",\"title\":\"Example\"}\n```";
        let history = serde_json::to_vec(&json!({"data": [
            {"type": "user", "text": original},
            {"type": "assistant", "content": [{"type": "text", "text": original}]}
        ]}))?;
        assert!(rewrite_messages_json(&history, Client::Other).is_none());
        let web_history = rewrite_messages_json(&history, Client::Browser)
            .as_deref()
            .map(serde_json::from_slice::<Value>)
            .transpose()?;
        let history_text = |path| {
            web_history
                .as_ref()
                .and_then(|data| data.pointer(path))
                .and_then(Value::as_str)
        };
        assert_eq!(history_text("/data/0/text"), Some(original));
        assert_eq!(history_text("/data/1/content/0/text"), Some(routed));

        let ended = json!({"id": "original", "type": "session.text.ended", "data": {
            "sessionID": "s", "assistantMessageID": "m", "ordinal": 0, "text": original
        }});
        let input = format!("data: {ended}\n\n");
        assert_eq!(
            SseCardRewriter::new(Client::Other, Arc::default()).push_chunk(input.as_bytes()),
            input.as_bytes()
        );
        let output = feed(&mut SseCardRewriter::new(Client::Browser, Arc::default()), input.as_bytes());
        let web_event: Value = serde_json::from_slice(output.strip_prefix(b"data: ").unwrap_or(&output))?;
        assert_eq!(web_event.get("id").and_then(Value::as_str), Some("original"));
        assert_eq!(web_event.pointer("/data/text").and_then(Value::as_str), Some(routed));
        Ok(())
    }

    #[test]
    fn path_matchers_work() {
        assert!(is_messages_path("/api/session/ses_123/message"));
        assert!(is_messages_path("/api/session/ses_123/message/"));
        assert!(!is_messages_path("/api/session/ses_123/message/part"));
        assert!(!is_messages_path("/api/session/message"));
        assert!(is_messages_path("/api/session/ses_123/message/msg_9"));
        assert!(!is_messages_path("/api/session/ses_123/message/msg_9/part"));
        assert!(!is_messages_path("/api/session/ses_123/messages"));
        assert!(is_event_stream_path("/api/event"));
        assert!(!is_event_stream_path("/api/events"));
    }

    #[test]
    fn rewrites_a_single_message_like_the_list() -> Result<(), String> {
        // `/message/msg_…` answers with one message under `data`; Tool UI's footer reads it to
        // skip tools already drawn in place, so they must arrive as tool-cards blocks too
        let payload = json!({
            "data": {
                "id": "msg_1",
                "type": "assistant",
                "content": [
                    { "type": "reasoning", "text": "Looking", "time": { "created": 1000, "completed": 1500 } },
                    {
                        "type": "tool",
                        "id": "call_1",
                        "name": "skill",
                        "time": { "created": 2000, "ran": 2001, "completed": 2500 },
                        "state": { "status": "completed", "input": { "id": "deploy" }, "content": [] }
                    }
                ]
            }
        });
        let raw = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
        let out = rewrite_messages_json(&raw, Client::Browser).ok_or("unchanged")?;
        let parsed: Value = serde_json::from_slice(&out).map_err(|e| e.to_string())?;
        let parts = parsed
            .pointer("/data/content")
            .and_then(Value::as_array)
            .ok_or("no content")?;
        assert!(parts.iter().all(|p| p.get("type").and_then(Value::as_str) == Some("text")), "{parts:?}");
        let text = parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<String>();
        assert!(text.contains("```tool-cards") && text.contains(r#""name":"skill""#), "{text}");
        Ok(())
    }

    #[test]
    fn rewrites_claude_and_chatgpt_messages_into_tool_cards() {
        let payload = json!({
            "data": [{
                "id": "msg_1",
                "role": "assistant",
                "content": [
                    { "type": "reasoning", "text": "Checking Cargo.toml", "time": { "created": 1000, "completed": 2000 } },
                    {
                        "type": "tool",
                        "id": "call_1",
                        "name": "shell",
                        "time": { "created": 2000, "ran": 2001, "completed": 2500 },
                        "state": {
                            "status": "completed",
                            "input": { "command": "cargo test" },
                            "content": [{ "type": "text", "text": "ok ```fence```" }],
                            "metadata": { "ansiOutput": "\u{001b}[32mok\u{001b}[0m", "exit": 0 }
                        }
                    },
                    { "type": "text", "text": "All tests passed." }
                ]
            }]
        });
        let raw = serde_json::to_vec(&payload).ok();
        assert!(raw.is_some());
        let rewritten = raw.as_deref().and_then(|raw| rewrite_messages_json(raw, Client::Other));
        assert!(rewritten.is_some());
        let parsed: Option<Value> = rewritten
            .as_deref()
            .and_then(|b| serde_json::from_slice(b).ok());
        let parts = parsed
            .as_ref()
            .and_then(|v| v.get("data"))
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array);
        assert_eq!(parts.map(Vec::len), Some(2));
        let first_text = parts
            .and_then(|p| p.first())
            .and_then(|p| p.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("");
        assert!(first_text.starts_with("\n```tool-cards\n"));
        assert!(first_text.contains(r#""name":"shell""#));
        assert!(first_text.contains(r#""ansiOutput""#));
        assert!(first_text.contains("\\u0060\\u0060\\u0060fence\\u0060\\u0060\\u0060"));
        assert_eq!(
            parts
                .and_then(|p| p.get(1))
                .and_then(|p| p.get("text"))
                .and_then(Value::as_str),
            Some("All tests passed.")
        );
    }

    #[test]
    fn skips_already_embedded_acp_tool_cards() {
        let payload = json!({
            "data": [{
                "id": "msg_acp",
                "role": "assistant",
                "content": [
                    { "type": "text", "text": "\n```tool-cards\n{\"k\":\"tc\",\"id\":\"c1\",\"name\":\"acp_read_file\"}\n```\n" },
                    { "type": "text", "text": "Done" }
                ]
            }]
        });
        let raw = serde_json::to_vec(&payload).unwrap_or_default();
        assert!(rewrite_messages_json(&raw, Client::Other).is_none());
    }

    #[test]
    fn web_history_keeps_acp_cards_and_native_code_runs_in_order() -> Result<(), serde_json::Error> {
        let embedded = "```tool-cards\n{\"k\":\"tc\",\"id\":\"provider\",\"name\":\"acp_read_file\"}\n```";
        let request = json!({"data": [{
            "id": "m1", "type": "assistant", "model": {"providerID": "antigravity-acp"},
            "content": [
                {"type": "tool", "id": "provider", "name": "acp_read_file", "executed": true},
                {"type": "text", "text": embedded},
                {"type": "reasoning", "text": "Planning"},
                {"type": "tool", "id": "code", "name": "execute", "executed": false, "state": {
                    "status": "completed", "input": {"code": "return 7"},
                    "content": [{"type": "text", "text": "seven"}],
                    "metadata": {"toolCalls": [{"tool": "read", "status": "completed"}]}
                }},
                {"type": "text", "text": "Done"}
            ]
        }]});
        let raw = serde_json::to_vec(&request)?;
        assert!(rewrite_messages_json(&raw, Client::Other).is_none());
        let output = rewrite_messages_json(&raw, Client::Browser)
            .as_deref()
            .map(serde_json::from_slice::<Value>)
            .transpose()?;
        let text = |path| output.as_ref().and_then(|v| v.pointer(path)).and_then(Value::as_str);
        assert!(text("/data/0/content/0/text").is_some_and(|s| s.contains("\"id\":\"provider\"")));
        let native = text("/data/0/content/1/text").unwrap_or_default();
        assert!(native.contains("native:m1:0"));
        assert!(native.contains(r#""name":"execute""#));
        assert!(native.contains(r#""toolCalls""#));
        assert!(native.contains("seven"));
        assert!(!native.contains("provider"));
        assert_eq!(text("/data/0/content/2/text"), Some("Done"));
        Ok(())
    }

    #[test]
    fn web_history_groups_chatgpt_steps_until_visible_text() -> Result<(), serde_json::Error> {
        let make_step = |id: &str, created: i64, content: Value| {
            json!({"id": id, "type": "assistant", "time": {"created": created}, "content": content})
        };
        let payload = json!({"data": [
            make_step("m4", 4, json!([{"type": "tool", "id": "call", "name": "grep"}])),
            make_step("m3", 3, json!([{"type": "text", "text": "Progress update"}])),
            make_step("m2", 2, json!([{"type": "tool", "id": "call", "name": "execute"}])),
            make_step("m1", 1, json!([{"type": "tool", "id": "call", "name": "read"}]))
        ]});
        let input = serde_json::to_vec(&payload)?;
        let output = rewrite_messages_json(&input, Client::Browser)
            .as_deref()
            .map(serde_json::from_slice::<Value>)
            .transpose()?;
        let text = |path| output.as_ref().and_then(|v| v.pointer(path)).and_then(Value::as_str);
        let first = text("/data/3/content/0/text").unwrap_or_default();
        assert!(first.contains("m1:t:call"));
        assert!(first.contains("m2:t:call"));
        assert!(first.contains(r#""name":"execute""#));
        assert_eq!(first.matches("```tool-cards").count(), 1);
        assert_eq!(text("/data/2/content/0/text"), Some(""));
        assert_eq!(text("/data/1/content/0/text"), Some("Progress update"));
        assert!(text("/data/0/content/0/text").is_some_and(|s| s.contains("m4:t:call")));
        Ok(())
    }

    #[test]
    fn rune_history_folds_shell_results_and_notices_into_cards() -> Result<(), serde_json::Error> {
        let shell = json!({"type": "tool", "id": "bg", "name": "shell", "state": {
            "status": "completed",
            "input": {"command": "sleep 1; echo done", "background": true},
            "metadata": {"shellID": "sh_1"},
            "content": [{"type": "text", "text": "Command moved to the background"}]
        }});
        let payload = json!({"data": [
            {"id": "m1", "type": "assistant", "time": {"created": 1}, "content": [shell]},
            {"id": "n1", "type": "system", "time": {"created": 2}, "text": "Catalog updated",
             "metadata": {"notice": "instructions", "instructionSources": ["core/codemode", "core/mcp-guidance"]}},
            {"id": "m2", "type": "assistant", "time": {"created": 3}, "content": [{"type": "text", "text": "Reply"}]},
            {"id": "s1", "type": "synthetic", "time": {"created": 4}, "description": "sleep 1; echo done",
             "text": "<background-result kind=\"shell\" id=\"sh_1\" state=\"completed\">\ndone\n\n</background-result>",
             "metadata": {"source": "shell", "shellID": "sh_1", "state": "completed", "exit": 0}},
            {"id": "s2", "type": "synthetic", "time": {"created": 5}, "text": "Steer note", "metadata": {"source": "user"}}
        ]});
        let input = serde_json::to_vec(&payload)?;
        for client in [Client::Browser, Client::Desktop] {
            let output = rewrite_messages_json(&input, client)
                .as_deref()
                .map(serde_json::from_slice::<Value>)
                .transpose()?;
            let ids: Vec<&str> = output.iter()
                .filter_map(|v| v.get("data").and_then(Value::as_array))
                .flatten()
                .filter_map(|m| m.get("id").and_then(Value::as_str))
                .collect();
            assert_eq!(ids, ["m1", "m2", "s2"], "{client:?}");
            let card = output.as_ref()
                .and_then(|v| v.pointer("/data/0/content/0/text"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            assert_eq!(card.matches("```tool-cards").count(), 1);
            assert!(card.ends_with(FENCE_CLOSE));
            assert!(card.contains(r#""name":"notice""#) && card.contains("core/codemode, core/mcp-guidance"));
            assert!(card.contains(r#""id":"m1:t:bg","k":"tr","meta":{"exit":0,"output":"done","shellID":"sh_1"},"out":"done""#), "{card}");
        }
        assert!(rewrite_messages_json(&input, Client::Other).is_none());
        Ok(())
    }

    #[test]
    fn desktop_keeps_ui_fences_for_its_own_renderer() -> Result<(), serde_json::Error> {
        let payload = json!({"data": [{"id": "m1", "type": "assistant", "time": {"created": 1}, "content": [
            {"type": "tool", "id": "c", "name": "read"},
            {"type": "text", "text": "```ui\n{\"type\":\"card\",\"data\":{}}\n```"}
        ]}]});
        let input = serde_json::to_vec(&payload)?;
        let text = |client| -> Result<String, serde_json::Error> {
            let output = rewrite_messages_json(&input, client)
                .as_deref()
                .map(serde_json::from_slice::<Value>)
                .transpose()?;
            Ok(output.as_ref()
                .and_then(|v| v.pointer("/data/0/content/1/text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned())
        };
        assert!(text(Client::Desktop)?.starts_with("```ui\n"));
        assert!(text(Client::Browser)?.starts_with("```opman-ui\n"));
        Ok(())
    }

    #[test]
    fn live_shell_result_settles_its_row_instead_of_queueing() {
        let events = [
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m1","id":"bg","name":"shell"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m1","id":"bg","input":{"command":"sleep 1"}}}),
            json!({"type":"session.tool.success","data":{"sessionID":"s","assistantMessageID":"m1","id":"bg","metadata":{"shellID":"sh_1"},"content":[{"type":"text","text":"moved"}]}}),
            json!({"type":"session.step.ended","data":{"sessionID":"s","assistantMessageID":"m1"}}),
            json!({"type":"session.text.started","data":{"sessionID":"s","assistantMessageID":"m2","ordinal":0}}),
            json!({"type":"session.inbox.enqueued","data":{"sessionID":"s","inboxID":"i1","item":{"type":"synthetic","payload":{
                "text":"<background-result kind=\"shell\" id=\"sh_1\" state=\"completed\">\nfinished\n</background-result>",
                "description":"sleep 1","metadata":{"source":"shell","shellID":"sh_1","state":"completed","exit":3}}}}}),
        ];
        let mut rewriter = SseCardRewriter::new(Client::Desktop, Arc::default());
        let mut output = Vec::new();
        for event in events {
            output.extend(feed(&mut rewriter, format!("data: {event}\n\n").as_bytes()));
        }
        let output = String::from_utf8(output).unwrap_or_default();
        let emitted: Vec<Value> = output.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect();
        assert!(!emitted.iter().any(|e| e.get("type").and_then(Value::as_str) == Some("session.inbox.enqueued")));
        let last = emitted.iter()
            .rfind(|e| e.get("type").and_then(Value::as_str) == Some("session.text.ended"))
            .and_then(|e| e.pointer("/data/text"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(last.ends_with(FENCE_CLOSE) && last.contains(r#""out":"finished""#) && last.contains(r#""st":"error""#), "{last}");
    }

    #[test]
    fn a_shell_started_before_the_client_connected_settles_its_row() {
        let mut page = Some(json!({ "data": [
            { "id": "m1", "type": "assistant", "time": { "created": 1 }, "content": [{ "type": "tool", "id": "bg", "name": "shell", "state": {
                "status": "completed", "input": { "command": "sleep 1" }, "metadata": { "shellID": "sh_1" }, "content": [{ "type": "text", "text": "moved" }] } }] },
            { "id": "m2", "type": "assistant", "time": { "created": 2 }, "content": [{ "type": "text", "text": "Waiting" }] },
            { "id": "i", "type": "idle", "time": { "created": 3 }, "outcome": "succeeded" }
        ] }));
        let event = json!({"type":"session.inbox.enqueued","created":9,"data":{"sessionID":"s","inboxID":"i1","item":{"type":"synthetic","payload":{
            "text":"<background-result kind=\"shell\" id=\"sh_1\" state=\"completed\">\nfinished\n</background-result>",
            "description":"sleep 1","metadata":{"source":"shell","shellID":"sh_1","state":"completed","exit":0}}}}});
        let mut rewriter = SseCardRewriter::new(Client::Browser, Arc::default());
        let mut out = rewriter.push_chunk(format!("data: {event}\n\n").as_bytes());
        while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
            out.extend(rewriter.seed(&session, page.take()));
            out.extend(rewriter.push_chunk(&[]));
        }
        let events = sse_events(&out);
        assert!(events.iter().all(|event| event.get("type").and_then(Value::as_str) == Some("session.text.ended")), "{events:?}");
        let card = events.last().and_then(|event| event.pointer("/data/text")).and_then(Value::as_str).unwrap_or_default();
        assert!(card.contains(r#""out":"finished""#) && card.contains(r#""t1":9"#), "{card}");
    }

    #[test]
    fn web_stream_keeps_steps_in_one_card_until_reply_starts() {
        let events = [
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m1","id":"0","name":"read"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m1","id":"0"}}),
            json!({"type":"session.step.ended","data":{"sessionID":"s","assistantMessageID":"m1"}}),
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m2","id":"0","name":"execute"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m2","id":"0"}}),
            json!({"type":"session.step.ended","data":{"sessionID":"s","assistantMessageID":"m2"}}),
            json!({"type":"session.text.started","data":{"sessionID":"s","assistantMessageID":"m3","ordinal":0}}),
        ];
        let mut rewriter = SseCardRewriter::new(Client::Browser, Arc::default());
        let mut output = Vec::new();
        for event in events {
            output.extend(feed(&mut rewriter, format!("data: {event}\n\n").as_bytes()));
        }
        let output = String::from_utf8(output).unwrap_or_default();
        let emitted: Vec<Value> = output.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect();
        let snapshots: Vec<&Value> = emitted.iter()
            .filter(|event| event.get("type").and_then(Value::as_str) == Some("session.text.ended"))
            .filter(|event| event.pointer("/data/text").and_then(Value::as_str) != Some(""))
            .collect();
        assert!(!emitted.iter().any(|event| {
            event.get("type").and_then(Value::as_str) == Some("session.text.delta")
        }));
        assert_eq!(snapshots.len(), 2);
        for snapshot in &snapshots {
            assert_eq!(snapshot.pointer("/data/assistantMessageID").and_then(Value::as_str), Some("m1"));
            assert_eq!(snapshot.pointer("/data/ordinal").and_then(Value::as_u64), Some(0));
            let text = snapshot.pointer("/data/text").and_then(Value::as_str).unwrap_or_default();
            assert!(text.starts_with(FENCE_OPEN) && text.ends_with(FENCE_CLOSE));
            assert!(text.contains(&card_marker("native:m1:0")) && text.contains("m1:t:0"));
        }
        assert!(
            snapshots.last()
                .and_then(|event| event.pointer("/data/text"))
                .and_then(Value::as_str)
                .is_some_and(|text| text.contains("m2:t:0"))
        );
    }

    /// What a client shows: its texts by message and ordinal.
    #[derive(Default)]
    struct Shown(std::collections::BTreeMap<(String, u64), String>);

    impl Shown {
        fn apply(&mut self, out: &[u8]) {
            for event in sse_events(out) {
                let field = |name: &str| event.get("data").and_then(|data| data.get(name));
                let (Some(message), Some(ordinal)) = (field("assistantMessageID").and_then(Value::as_str), field("ordinal").and_then(Value::as_u64)) else { continue };
                let text = self.0.entry((message.to_owned(), ordinal));
                match event.get("type").and_then(Value::as_str) {
                    Some("session.text.started") => {
                        text.insert_entry(String::new());
                    }
                    Some("session.text.delta") => text.or_default().push_str(field("delta").and_then(Value::as_str).unwrap_or_default()),
                    Some("session.text.ended") => {
                        text.insert_entry(field("text").and_then(Value::as_str).unwrap_or_default().to_owned());
                    }
                    _ => {}
                }
            }
        }

        fn visible(&self) -> Vec<&str> {
            self.0.values().map(|text| text.trim()).filter(|text| !text.is_empty()).collect()
        }

        /// The texts of a history page, to compare with.
        fn of(page: &Value) -> Vec<String> {
            let messages = page.get("data").and_then(Value::as_array).into_iter().flatten();
            let parts = messages.filter_map(|m| m.get("content")?.as_array()).flatten();
            parts.filter_map(|part| Some(part.get("text")?.as_str()?.trim().to_owned())).filter(|text| !text.is_empty()).collect()
        }
    }

    fn stream_event(kind: &str, message: &str, extra: Value) -> String {
        let mut data = json!({ "sessionID": "s", "assistantMessageID": message });
        if let (Some(data), Value::Object(extra)) = (data.as_object_mut(), extra) {
            data.extend(extra);
        }
        format!("data: {}\n\n", json!({ "type": kind, "created": 5, "data": data }))
    }

    /// A turn of two steps and its end, as events and as history: said, step, step, said.
    fn turn_events() -> [Vec<String>; 3] {
        let text = |message: &str, text: &str| vec![
            stream_event("session.text.started", message, json!({ "ordinal": 0 })),
            stream_event("session.text.delta", message, json!({ "ordinal": 0, "delta": text })),
            stream_event("session.text.ended", message, json!({ "ordinal": 0, "text": text })),
        ];
        let step = |message: &str, id: &str| vec![
            stream_event("session.tool.input.started", message, json!({ "id": id, "name": "read" })),
            stream_event("session.tool.called", message, json!({ "id": id, "input": { "path": "a" } })),
            stream_event("session.tool.success", message, json!({ "id": id, "content": [{ "type": "text", "text": "ok" }] })),
        ];
        [[text("m1", "Looking"), step("m1", "c1")].concat(), step("m2", "c2"), text("m3", "The end")]
    }

    fn turn_history(messages: usize) -> Value {
        let step = |id: &str| json!({ "type": "tool", "id": id, "name": "read", "time": { "ran": 5, "completed": 5 },
            "state": { "status": "completed", "input": { "path": "a" }, "content": [{ "type": "text", "text": "ok" }] } });
        let all = [
            json!({ "id": "a0", "type": "user", "time": { "created": 1 }, "text": "go" }),
            json!({ "id": "m1", "type": "assistant", "time": { "created": 2 }, "content": [{ "type": "text", "text": "Looking" }, step("c1")] }),
            json!({ "id": "m2", "type": "assistant", "time": { "created": 3 }, "content": [step("c2")] }),
            json!({ "id": "m3", "type": "assistant", "time": { "created": 4 }, "content": [{ "type": "text", "text": "The end" }] }),
        ];
        json!({ "data": all.into_iter().take(messages.saturating_add(1)).collect::<Vec<_>>() })
    }

    fn play(rewriter: &mut SseCardRewriter, shown: &mut Shown, events: &[String], history: &Value) {
        for event in events {
            shown.apply(&rewriter.push_chunk(event.as_bytes()));
            while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
                shown.apply(&rewriter.seed(&session, Some(history.clone())));
                shown.apply(&rewriter.push_chunk(&[]));
            }
        }
    }

    #[test]
    fn a_folded_turn_streams_only_its_line_until_it_ends() {
        let folds: Arc<Folds> = Arc::default();
        folds.change("s".to_owned(), None, None, folds::FoldOp::Close);
        for client in [Client::Browser, Client::Desktop] {
            let mut rewriter = SseCardRewriter::new(client, Arc::clone(&folds));
            let mut shown = Shown::default();
            for (at, events) in turn_events().iter().enumerate() {
                play(&mut rewriter, &mut shown, events, &turn_history(0));
                let visible = shown.visible();
                assert_eq!(visible.len(), 1, "{at}: {visible:?}");
                assert!(visible.iter().all(|line| line.contains("turn-fold") && line.contains(r#""st":"working""#)), "{visible:?}");
            }
            assert!(shown.visible().iter().any(|line| line.contains(r#""tools":2"#)), "{:?}", shown.visible());

            shown.apply(&rewriter.push_chunk(b"data: {\"type\":\"session.execution.succeeded\",\"data\":{\"sessionID\":\"s\"}}\n\n"));
            let ended = rewriter.take_redraw();
            assert!(ended.as_ref().is_some_and(|request| request.last == TurnState::Done));
            shown.apply(&rewriter.redraw("s", Some(turn_history(3)), TurnState::Done, None));
            let mut page = turn_history(3);
            rewrite_messages(&mut page, client);
            if let Some(folds) = folds.of("s") {
                folds::fold_page(&mut page, &folds, TurnState::Done);
            }
            assert_eq!(shown.visible(), Shown::of(&page));
            assert!(shown.visible().last().is_some_and(|text| *text == "The end"), "{:?}", shown.visible());
        }
    }

    #[test]
    fn folding_and_unfolding_mid_turn_ends_up_as_history_has_it() {
        let folds: Arc<Folds> = Arc::default();
        let mut changes = folds.subscribe();
        let mut rewriter = SseCardRewriter::new(Client::Browser, Arc::clone(&folds));
        let mut shown = Shown::default();
        let [first, second, last] = turn_events();
        let mut toggle = |rewriter: &mut SseCardRewriter, shown: &mut Shown, history: Value| {
            folds.change("s".to_owned(), Some("a0".to_owned()), None, folds::FoldOp::Toggle);
            if let Ok(change) = changes.try_recv() {
                shown.apply(&rewriter.redraw("s", Some(history), TurnState::Working, Some(&change)));
            }
        };
        play(&mut rewriter, &mut shown, &first, &turn_history(0));
        assert_eq!(shown.visible().len(), 2);
        // History is a step ahead of the stream here
        toggle(&mut rewriter, &mut shown, turn_history(2));
        assert_eq!(shown.visible().len(), 1, "{:?}", shown.visible());
        play(&mut rewriter, &mut shown, &second, &turn_history(2));
        assert_eq!(shown.visible().len(), 1, "{:?}", shown.visible());
        let (begun, rest) = last.split_at(2);
        play(&mut rewriter, &mut shown, begun, &turn_history(2));
        assert_eq!(shown.visible().len(), 1, "{:?}", shown.visible());
        // Opened while it writes: what was written so far is there, and the rest goes on
        toggle(&mut rewriter, &mut shown, turn_history(2));
        assert!(shown.visible().contains(&"The end"), "{:?}", shown.visible());
        play(&mut rewriter, &mut shown, rest, &turn_history(3));
        let mut page = turn_history(3);
        rewrite_messages(&mut page, Client::Browser);
        let texts = Shown::of(&page);
        assert_eq!(shown.visible().len(), texts.len(), "{:?}", shown.visible());
        assert_eq!(shown.visible().first().copied(), Some("Looking"));
        assert!(shown.visible().get(1).is_some_and(|card| card.contains("m1:t:c1") && card.contains("m2:t:c2") && !card.contains("turn-fold")));
    }

    #[test]
    fn gives_identical_saved_fences_separate_identities() {
        let fence = "```tool-cards\n{\"k\":\"tc\",\"id\":\"reused\"}\n```";
        let mut text = Value::String(format!("{fence}\n\n{fence}"));
        assert!(stamp_embedded_cards(&mut text, "history:m1:0"));
        let marked = text.as_str().unwrap_or_default();
        assert!(marked.contains(&card_marker("history:m1:0:0")));
        assert!(marked.contains(&card_marker("history:m1:0:1")));
        assert!(!stamp_embedded_cards(&mut text, "history:m1:0"));
    }

    #[test]
    fn sse_rewriter_keeps_contiguous_ordinals_and_streams_live() {
        let mut rw = SseCardRewriter::new(Client::Other, Arc::default());
        let events = [
            json!({"id":"e1","type":"session.tool.input.started","created":100,"data":{"sessionID":"s1","assistantMessageID":"m1","id":"c1","name":"read"}}),
            json!({"id":"e2","type":"session.tool.called","created":101,"data":{"sessionID":"s1","assistantMessageID":"m1","id":"c1","input":{"path":"a.ts"},"executed":false}}),
            json!({"id":"e3","type":"session.tool.success","created":110,"data":{"sessionID":"s1","assistantMessageID":"m1","id":"c1","content":[{"type":"text","text":"1: hi"}],"executed":false}}),
            json!({"id":"e4","type":"session.text.started","created":120,"data":{"sessionID":"s1","assistantMessageID":"m1","ordinal":0}}),
            json!({"id":"e5","type":"session.text.delta","created":121,"data":{"sessionID":"s1","assistantMessageID":"m1","ordinal":0,"delta":"Hello"}}),
            json!({"id":"e6","type":"session.text.ended","created":122,"data":{"sessionID":"s1","assistantMessageID":"m1","ordinal":0,"text":"Hello"}}),
        ];
        let mut wire = String::new();
        for e in &events {
            wire.push_str("data: ");
            wire.push_str(&e.to_string());
            wire.push_str("\n\n");
        }
        let out_bytes = rw.push_chunk(wire.as_bytes());
        let out_str = String::from_utf8(out_bytes).unwrap_or_default();
        let emitted: Vec<Value> = out_str
            .split("\n\n")
            .filter_map(|f| f.strip_prefix("data: "))
            .filter_map(|j| serde_json::from_str::<Value>(j).ok())
            .collect();

        // No raw session.tool.* leaked
        assert!(
            !emitted.iter().any(|e| {
                e.get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.starts_with("session.tool."))
            })
        );
        // Synthetic tool-cards gets ordinal 0, real reply text gets remapped to ordinal 1
        let started_ordinals: Vec<u64> = emitted
            .iter()
            .filter(|e| e.get("type").and_then(Value::as_str) == Some("session.text.started"))
            .filter_map(|e| {
                e.get("data")
                    .and_then(|d| d.get("ordinal"))
                    .and_then(Value::as_u64)
            })
            .collect();
        assert_eq!(started_ordinals, vec![0, 1]);

        let marker = card_marker("native:m1:0");
        assert!(emitted.iter().any(|event| {
            event
                .pointer("/data/delta")
                .and_then(Value::as_str)
                .is_some_and(|delta| delta.contains(&marker))
        }));
        assert!(emitted.iter().any(|event| {
            event
                .pointer("/data/text")
                .and_then(Value::as_str)
                .is_some_and(|text| text.contains(&marker))
        }));

        let reply_end = emitted.last();
        assert_eq!(
            reply_end
                .and_then(|e| e.get("data"))
                .and_then(|d| d.get("ordinal"))
                .and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            reply_end
                .and_then(|e| e.get("data"))
                .and_then(|d| d.get("text"))
                .and_then(Value::as_str),
            Some("Hello")
        );
    }
}
