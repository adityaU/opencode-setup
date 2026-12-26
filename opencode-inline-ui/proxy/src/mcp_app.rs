//! Standalone MCP Apps pop-out viewer for `OpenCode` TUI (opened via `rex open` or browser).
//!
//! Serves `/_inline-ui/mcp-app/view` (host shell with sandboxed iframe + MCP Apps JSON-RPC bridge),
//! `/_inline-ui/mcp-app/data` (tool call payload + `ui://` resource HTML fetched from `OpenCode`),
//! `/_inline-ui/mcp-app/call` (MCP App `tools/call` proxy), and
//! `/_inline-ui/mcp-app/resource` (MCP App `resources/read` proxy).

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use image::{DynamicImage, GenericImageView as _, ImageFormat, Rgba};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::process::Command;
use tokio::sync::Semaphore;

use crate::config::ProxyConfig;
use crate::html_view;
use crate::outline::SessionId;
use crate::upstream::{self, UpstreamError};

/// Host page for standalone MCP App pop-outs.
pub const HOST_PAGE: &str = include_str!("../web/mcp-app-host.html");

/// Validated message or tool-call identifier safe for path segments and JSON lookups.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
struct SafeId(Box<str>);

impl SafeId {
    fn parse(raw: &str) -> Option<Self> {
        let plain = |b: u8| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':' | b'|')
        };
        ((1..=200).contains(&raw.len()) && raw.bytes().all(plain)).then(|| Self(raw.into()))
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

/// Validated MCP server name safe for URL path interpolation (`/api/experimental/mcp/{server}/...`).
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct ServerName(Box<str>);

impl ServerName {
    pub fn parse(raw: &str) -> Option<Self> {
        let valid = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.');
        let ok = !raw.is_empty()
            && raw.len() <= 128
            && !raw.contains("..")
            && raw.bytes().all(valid);
        ok.then(|| Self(raw.into()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

    /// Identifies a specific MCP App tool invocation inside a session message.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct AppTarget {
    session: SessionId,
    message: SafeId,
    call: SafeId,
}

impl AppTarget {
    pub fn from_query(query: &str) -> Option<Self> {
        let (mut session, mut message, mut call) = (None, None, None);
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "session" => session = SessionId::parse(&value),
                "message" => {
                    message = SafeId::parse(&value)
                        .filter(|id| id.as_str().starts_with("msg_") && !id.as_str().contains('.'));
                }
                "call" => call = SafeId::parse(&value),
                _ => {}
            }
        }
        Some(Self {
            session: session?,
            message: message?,
            call: call?,
        })
    }
}

/// Identifies a session + MCP server pair for `tools/call` and `resources/read` proxying.
pub struct ServerTarget {
    pub session: SessionId,
    pub server: ServerName,
}

impl ServerTarget {
    pub fn from_query(query: &str) -> Option<Self> {
        let (mut session, mut server) = (None, None);
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "session" => session = SessionId::parse(&value),
                "server" => server = ServerName::parse(&value),
                _ => {}
            }
        }
        Some(Self {
            session: session?,
            server: server?,
        })
    }
}

#[derive(Debug)]
pub enum McpAppError {
    Upstream(UpstreamError),
    Unreadable(serde_json::Error),
    Missing,
    BadPayload(&'static str),
    NoBrowser,
    SnapshotFailed(String),
}

impl fmt::Display for McpAppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Upstream(err) => err.fmt(f),
            Self::Unreadable(err) => write!(f, "unreadable upstream payload: {err}"),
            Self::Missing => f.write_str("this tool call does not have an MCP App view"),
            Self::BadPayload(msg) => f.write_str(msg),
            Self::NoBrowser => f.write_str("no headless Chromium/Chrome browser found for snapshots"),
            Self::SnapshotFailed(msg) => write!(f, "snapshot render failed: {msg}"),
        }
    }
}

impl std::error::Error for McpAppError {}

impl From<UpstreamError> for McpAppError {
    fn from(err: UpstreamError) -> Self {
        Self::Upstream(err)
    }
}

impl From<serde_json::Error> for McpAppError {
    fn from(err: serde_json::Error) -> Self {
        Self::Unreadable(err)
    }
}

// ── Deserializing OpenCode's session message response ──

#[derive(Deserialize)]
struct MessageEnvelope<'a> {
    #[serde(borrow)]
    data: MessageBody<'a>,
}

#[derive(Deserialize)]
struct MessageBody<'a> {
    #[serde(borrow, default)]
    content: Vec<Part<'a>>,
    #[serde(borrow, default)]
    parts: Vec<Part<'a>>,
}

#[derive(Deserialize)]
struct Part<'a> {
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(rename = "callID", borrow)]
    call_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    tool: Option<Cow<'a, str>>,
    #[serde(borrow)]
    name: Option<Cow<'a, str>>,
    input: Option<Value>,
    #[serde(borrow)]
    state: Option<PartState<'a>>,
}

#[derive(Deserialize)]
struct PartState<'a> {
    input: Option<Value>,
    #[serde(borrow)]
    metadata: Option<PartMetadata<'a>>,
}

#[derive(Deserialize)]
struct PartMetadata<'a> {
    #[serde(rename = "mcpApp", borrow)]
    mcp_app: Option<McpAppMeta<'a>>,
}

#[derive(Deserialize)]
struct McpAppMeta<'a> {
    #[serde(borrow)]
    server: Option<Cow<'a, str>>,
    #[serde(rename = "resourceUri", borrow)]
    resource_uri: Option<Cow<'a, str>>,
    content: Option<Vec<Value>>,
    #[serde(rename = "structuredContent")]
    structured_content: Option<Value>,
    meta: Option<Value>,
    #[serde(rename = "isError", default)]
    is_error: bool,
}

#[derive(Deserialize)]
struct ResourceEnvelope {
    data: Option<ResourceData>,
    contents: Option<Vec<ResourceContent>>,
}

#[derive(Deserialize)]
struct ResourceData {
    contents: Option<Vec<ResourceContent>>,
}

#[derive(Deserialize)]
struct ResourceContent {
    text: Option<String>,
    blob: Option<String>,
}

#[derive(Deserialize)]
struct SavedHtmlTheme {
    scheme: Option<String>,
    colors: Option<Map<String, Value>>,
    sans: Option<String>,
    mono: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PopoutData {
    server: String,
    tool: String,
    resource_uri: String,
    resource_html: String,
    input: Value,
    content: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    structured_content: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    meta: Option<Value>,
    is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    theme_css: Option<String>,
}

#[derive(Deserialize)]
struct CallRequest {
    name: String,
    #[serde(default)]
    arguments: Option<Value>,
}

#[derive(Deserialize)]
struct ResourceRequest {
    uri: String,
}

fn theme_file() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|h| h.join(".local/state")))?;
    Some(base.join("opencode/html-theme.json"))
}

fn sanitize_css_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let ok = !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.contains([';', '{', '}', '<', '>', '\n', '\r']);
    ok.then_some(trimmed)
}

async fn read_saved_theme_css() -> Option<String> {
    let raw = tokio::fs::read_to_string(theme_file()?).await.ok()?;
    let saved: SavedHtmlTheme = serde_json::from_str(&raw).ok()?;
    let colors = saved.colors?;
    let mut css = String::with_capacity(512);
    css.push_str(":root{");
    if let Some(scheme) = saved.scheme.as_deref().and_then(sanitize_css_token) {
        css.push_str("color-scheme:");
        css.push_str(scheme);
        css.push(';');
    }
    for (name, val) in &colors {
        let name_ok = !name.is_empty()
            && name.len() <= 32
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !name_ok {
            continue;
        }
        if let Some(s) = val.as_str().and_then(sanitize_css_token) {
            css.push_str("--");
            css.push_str(name);
            css.push(':');
            css.push_str(s);
            css.push(';');
        }
    }
    if let Some(sans) = saved.sans.as_deref().and_then(sanitize_css_token) {
        css.push_str("--font:");
        css.push_str(sans);
        css.push(';');
    }
    if let Some(mono) = saved.mono.as_deref().and_then(sanitize_css_token) {
        css.push_str("--mono:");
        css.push_str(mono);
        css.push(';');
    }
    css.push('}');
    Some(css)
}

fn decode_resource_html(raw: &[u8]) -> Option<String> {
    let env: ResourceEnvelope = serde_json::from_slice(raw).ok()?;
    let contents = env.data.and_then(|d| d.contents).or(env.contents)?;
    for item in contents {
        if let Some(text) = item.text
            && !text.trim().is_empty()
        {
            return Some(text);
        }
        if let Some(blob) = item.blob {
            use base64::Engine as _;
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(blob)
                && let Ok(text) = String::from_utf8(bytes)
                && !text.trim().is_empty()
            {
                return Some(text);
            }
        }
    }
    None
}

async fn fetch_resource_html(
    config: &ProxyConfig,
    session: &SessionId,
    server: &ServerName,
    uri: &str,
) -> Option<String> {
    let path = format!("/api/experimental/mcp/{}/app/resource", server.as_str());
    let payload = serde_json::json!({
        "sessionID": session.as_str(),
        "uri": uri,
    });
    let body = serde_json::to_vec(&payload).ok()?;
    let raw = upstream::post_json(config, &path, body).await.ok()?;
    decode_resource_html(&raw)
}

fn find_matching_part<'a>(body: MessageBody<'a>, call: &SafeId) -> Option<Part<'a>> {
    body.content
        .into_iter()
        .chain(body.parts)
        .find(|part| {
            part.id.as_deref() == Some(call.as_str())
                || part.call_id.as_deref() == Some(call.as_str())
        })
}

/// Reads the tool call's MCP App metadata and its `ui://` resource HTML as JSON for the pop-out host.
pub async fn load_popout_data(
    config: &ProxyConfig,
    target: &AppTarget,
) -> Result<String, McpAppError> {
    let msg_path = format!(
        "/api/session/{}/message/{}",
        target.session.as_str(),
        target.message.as_str()
    );
    let msg_bytes = upstream::get_json(config, &msg_path).await?;
    let MessageEnvelope { data } = serde_json::from_slice(&msg_bytes)?;
    let part = find_matching_part(data, &target.call).ok_or(McpAppError::Missing)?;
    let tool_name = part
        .tool
        .or(part.name)
        .map_or_else(|| "MCP App".to_owned(), Cow::into_owned);
    let state = part.state.ok_or(McpAppError::Missing)?;
    let input = state.input.or(part.input).unwrap_or(Value::Null);
    let app = state
        .metadata
        .and_then(|m| m.mcp_app)
        .ok_or(McpAppError::Missing)?;

    let server_str = app.server.as_deref().unwrap_or("");
    let server = ServerName::parse(server_str).ok_or(McpAppError::Missing)?;
    let resource_uri = app.resource_uri.map_or_else(String::new, Cow::into_owned);
    let has_inline_html = app
        .meta
        .as_ref()
        .and_then(|m| m.get("html"))
        .is_some_and(Value::is_string);

    let resource_html = if !resource_uri.is_empty() {
        match fetch_resource_html(config, &target.session, &server, &resource_uri).await {
            Some(html) => html,
            None if has_inline_html => html_view::FRAME_PAGE.to_owned(),
            None => return Err(McpAppError::Missing),
        }
    } else if has_inline_html {
        html_view::FRAME_PAGE.to_owned()
    } else {
        return Err(McpAppError::Missing);
    };

    let theme_css = read_saved_theme_css().await;
    let out = PopoutData {
        server: server.as_str().to_owned(),
        tool: tool_name,
        resource_uri,
        resource_html,
        input,
        content: app.content.unwrap_or_default(),
        structured_content: app.structured_content,
        meta: app.meta,
        is_error: app.is_error,
        theme_css,
    };
    Ok(serde_json::to_string(&out)?)
}

/// Forwards an MCP App `tools/call` request to `OpenCode`'s experimental MCP App endpoint.
pub async fn forward_tool_call(
    config: &ProxyConfig,
    target: &ServerTarget,
    body: &[u8],
) -> Result<Vec<u8>, McpAppError> {
    let req: CallRequest =
        serde_json::from_slice(body).map_err(|_| McpAppError::BadPayload("Expected {name, arguments}"))?;
    if req.name.trim().is_empty() || req.name.len() > 160 {
        return Err(McpAppError::BadPayload("Invalid MCP tool name"));
    }
    let path = format!("/api/experimental/mcp/{}/app/call", target.server.as_str());
    let mut payload = serde_json::json!({
        "sessionID": target.session.as_str(),
        "name": req.name,
    });
    if let Some(args) = req.arguments
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("arguments".to_owned(), args);
    }
    let bytes = serde_json::to_vec(&payload)?;
    let raw = upstream::post_json(config, &path, bytes).await?;
    Ok(raw.to_vec())
}

/// Forwards an MCP App `resources/read` request to `OpenCode`'s experimental MCP App endpoint.
pub async fn forward_read_resource(
    config: &ProxyConfig,
    target: &ServerTarget,
    body: &[u8],
) -> Result<Vec<u8>, McpAppError> {
    let req: ResourceRequest =
        serde_json::from_slice(body).map_err(|_| McpAppError::BadPayload("Expected {uri}"))?;
    if req.uri.trim().is_empty() || req.uri.len() > 1024 {
        return Err(McpAppError::BadPayload("Invalid MCP resource URI"));
    }
    let path = format!("/api/experimental/mcp/{}/app/resource", target.server.as_str());
    let payload = serde_json::json!({
        "sessionID": target.session.as_str(),
        "uri": req.uri,
    });
    let bytes = serde_json::to_vec(&payload)?;
    let raw = upstream::post_json(config, &path, bytes).await?;
    Ok(raw.to_vec())
}

// ── Headless Chromium PNG snapshot for inline Kitty previews ──

const MAX_CACHED_SNAPSHOTS: usize = 32;
const MAX_CONCURRENT_SNAPSHOTS: usize = 2;
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(12);
const DEFAULT_SNAPSHOT_WIDTH: u16 = 900;
const MIN_SNAPSHOT_WIDTH: u16 = 320;
const MAX_SNAPSHOT_WIDTH: u16 = 1440;
const SNAPSHOT_VIEWPORT_HEIGHT: u16 = 900;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum SnapshotTheme {
    Dark,
    Light,
}

impl SnapshotTheme {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct SnapshotRequest {
    pub target: AppTarget,
    pub theme: SnapshotTheme,
    pub width: u16,
    pub refresh: bool,
}

impl SnapshotRequest {
    #[must_use]
    pub fn from_query(query: &str) -> Option<Self> {
        let target = AppTarget::from_query(query)?;
        let mut theme = SnapshotTheme::Dark;
        let mut width = DEFAULT_SNAPSHOT_WIDTH;
        let mut refresh = false;
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "theme" => {
                    theme = if value.eq_ignore_ascii_case("light") {
                        SnapshotTheme::Light
                    } else {
                        SnapshotTheme::Dark
                    };
                }
                "w" | "width" => {
                    if let Ok(parsed) = value.parse::<u16>() {
                        width = parsed.clamp(MIN_SNAPSHOT_WIDTH, MAX_SNAPSHOT_WIDTH);
                    }
                }
                "refresh" => {
                    refresh = value == "1" || value.eq_ignore_ascii_case("true");
                }
                _ => {}
            }
        }
        Some(Self {
            target,
            theme,
            width,
            refresh,
        })
    }

    fn cache_key(&self) -> SnapshotKey {
        SnapshotKey {
            target: self.target.clone(),
            theme: self.theme,
            width: self.width,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct SnapshotKey {
    target: AppTarget,
    theme: SnapshotTheme,
    width: u16,
}

#[derive(Clone)]
pub struct RenderedSnapshot {
    pub png: Arc<[u8]>,
    pub width: u32,
    pub height: u32,
}

/// Bounded in-memory PNG cache + concurrency limiter for headless browser MCP App snapshots.
pub struct SnapshotCache {
    entries: Mutex<HashMap<SnapshotKey, RenderedSnapshot>>,
    permits: Arc<Semaphore>,
}

impl Default for SnapshotCache {
    fn default() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_SNAPSHOTS)),
        }
    }
}

impl SnapshotCache {
    fn get(&self, key: &SnapshotKey) -> Option<RenderedSnapshot> {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(key)
            .cloned()
    }

    fn insert(&self, key: SnapshotKey, snapshot: RenderedSnapshot) {
        let mut guard = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.len() >= MAX_CACHED_SNAPSHOTS {
            guard.clear();
        }
        guard.insert(key, snapshot);
    }
}

/// RAII temporary workspace for a single headless Chrome invocation.
struct TempSnapshotDir {
    dir: PathBuf,
}

impl TempSnapshotDir {
    fn create() -> Result<Self, McpAppError> {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("opencode-mcp-snap-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir)
            .map_err(|err| McpAppError::SnapshotFailed(format!("temp dir failed: {err}")))?;
        Ok(Self { dir })
    }

    fn png_path(&self) -> PathBuf {
        self.dir.join("shot.png")
    }

    fn profile_dir(&self) -> PathBuf {
        self.dir.join("profile")
    }
}

impl Drop for TempSnapshotDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn find_chrome_binary() -> Option<PathBuf> {
    const CANDIDATES: &[&str] = &[
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Arc.app/Contents/MacOS/Arc",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/opt/homebrew/bin/chromium",
        "/usr/local/bin/chromium",
    ];
    if let Some(custom) = std::env::var_os("OPENCODE_CHROME_BIN").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
    }
    CANDIDATES.iter().map(Path::new).find(|p| p.is_file()).map(Path::to_path_buf)
}

fn channel_diff(a: u8, b: u8) -> u8 {
    a.abs_diff(b)
}

fn pixel_matches_bg(px: Rgba<u8>, bg: Rgba<u8>) -> bool {
    const TOL: u8 = 6;
    channel_diff(px.0[0], bg.0[0]) <= TOL
        && channel_diff(px.0[1], bg.0[1]) <= TOL
        && channel_diff(px.0[2], bg.0[2]) <= TOL
}

/// Trims uniform trailing background rows from the bottom of a full-viewport screenshot
/// so compact MCP App cards render tightly inline without wasted blank terminal lines.
fn crop_trailing_background(raw_png: &[u8]) -> Result<RenderedSnapshot, McpAppError> {
    let img = image::load_from_memory_with_format(raw_png, ImageFormat::Png)
        .map_err(|err| McpAppError::SnapshotFailed(format!("PNG decode failed: {err}")))?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err(McpAppError::SnapshotFailed("empty screenshot".to_owned()));
    }
    let rgba = img.to_rgba8();
    let bg = *rgba.get_pixel(w.saturating_sub(1), h.saturating_sub(1));
    let mut last_content_row: u32 = 0;
    let step_x = (w / 180).max(1);
    for y in (0..h).rev() {
        let mut has_content = false;
        let mut x = 0;
        while x < w {
            if !pixel_matches_bg(*rgba.get_pixel(x, y), bg) {
                has_content = true;
                break;
            }
            x = x.saturating_add(step_x);
        }
        if has_content {
            last_content_row = y;
            break;
        }
    }
    let min_height = (h / 5).max(180).min(h);
    let cropped_h = if last_content_row == 0 {
        h.min(480)
    } else {
        last_content_row.saturating_add(28).clamp(min_height, h)
    };
    if cropped_h >= h.saturating_sub(16) {
        return Ok(RenderedSnapshot {
            png: Arc::from(raw_png.to_vec().into_boxed_slice()),
            width: w,
            height: h,
        });
    }
    let cropped: DynamicImage = img.crop_imm(0, 0, w, cropped_h);
    let mut out = Vec::with_capacity(raw_png.len().min(512 * 1024));
    cropped
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|err| McpAppError::SnapshotFailed(format!("PNG encode failed: {err}")))?;
    Ok(RenderedSnapshot {
        png: Arc::from(out.into_boxed_slice()),
        width: w,
        height: cropped_h,
    })
}

/// Renders (or returns cached) a Retina PNG snapshot of an MCP App view using headless Chromium.
pub async fn render_snapshot(
    config: &ProxyConfig,
    req: &SnapshotRequest,
) -> Result<RenderedSnapshot, McpAppError> {
    let key = req.cache_key();
    if !req.refresh
        && let Some(cached) = config.mcp_app_snapshots.get(&key)
    {
        return Ok(cached);
    }

    // Fail fast if this call has no MCP App view before launching a browser process.
    let _ = load_popout_data(config, &req.target).await?;

    let chrome = find_chrome_binary().ok_or(McpAppError::NoBrowser)?;
    let _permit = Arc::clone(&config.mcp_app_snapshots.permits)
        .acquire_owned()
        .await
        .map_err(|_| McpAppError::SnapshotFailed("snapshot limiter closed".to_owned()))?;

    if !req.refresh
        && let Some(cached) = config.mcp_app_snapshots.get(&key)
    {
        return Ok(cached);
    }

    let tmp = TempSnapshotDir::create()?;
    let png_path = tmp.png_path();
    let profile_dir = tmp.profile_dir();

    let encoded_query = {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("session", req.target.session.as_str());
        query.append_pair("message", req.target.message.as_str());
        query.append_pair("call", req.target.call.as_str());
        query.append_pair("embed", "1");
        query.append_pair("theme", req.theme.as_str());
        query.finish()
    };
    let view_url = format!(
        "http://127.0.0.1:{}/_inline-ui/mcp-app/view?{encoded_query}",
        config.bind_addr.port(),
    );

    let mut cmd = Command::new(&chrome);
    cmd.arg("--headless=new")
        .arg("--disable-gpu")
        .arg("--no-sandbox")
        .arg("--hide-scrollbars")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--disable-sync")
        .arg("--no-first-run")
        .arg(format!("--window-size={},{}", req.width, SNAPSHOT_VIEWPORT_HEIGHT))
        .arg("--force-device-scale-factor=2")
        .arg("--virtual-time-budget=2500")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg(format!("--screenshot={}", png_path.display()))
        .arg(&view_url)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    let output = tokio::time::timeout(SNAPSHOT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| McpAppError::SnapshotFailed("headless browser timed out".to_owned()))?
        .map_err(|err| McpAppError::SnapshotFailed(format!("browser launch failed: {err}")))?;

    let raw_png = tokio::fs::read(&png_path).await.map_err(|_| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let snippet: String = stderr.chars().take(240).collect();
        McpAppError::SnapshotFailed(if snippet.trim().is_empty() {
            format!("browser exited with {}", output.status)
        } else {
            snippet.trim().to_owned()
        })
    })?;

    let rendered = tokio::task::spawn_blocking(move || crop_trailing_background(&raw_png))
        .await
        .map_err(|err| McpAppError::SnapshotFailed(format!("crop task panicked: {err}")))??;

    config.mcp_app_snapshots.insert(key, rendered.clone());
    Ok(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_app_and_server_targets() {
        assert!(AppTarget::from_query("session=ses_abc123&message=msg_def456&call=call_1").is_some());
        assert!(AppTarget::from_query("session=ses_abc123&message=msg_..bad&call=call_1").is_none());
        assert!(ServerTarget::from_query("session=ses_abc123&server=html").is_some());
        assert!(ServerTarget::from_query("session=ses_abc123&server=../bad").is_none());
    }

    #[test]
    fn decodes_resource_html_from_text_or_blob() {
        let text_json = br#"{"data":{"contents":[{"uri":"ui://demo/view","text":"<h1>Hi</h1>"}]}}"#;
        assert_eq!(decode_resource_html(text_json).as_deref(), Some("<h1>Hi</h1>"));

        let blob_json = br#"{"data":{"contents":[{"uri":"ui://demo/view","blob":"PGgxPkJsb2I8L2gxPg=="}]}}"#;
        assert_eq!(decode_resource_html(blob_json).as_deref(), Some("<h1>Blob</h1>"));
    }

    #[test]
    fn parses_snapshot_request_and_crops_trailing_bg() -> Result<(), McpAppError> {
        let req = SnapshotRequest::from_query("session=ses_abc&message=msg_123&call=call_1&theme=light&w=2000&refresh=1");
        assert!(req.is_some());
        if let Some(r) = req {
            assert_eq!(r.theme, SnapshotTheme::Light);
            assert_eq!(r.width, MAX_SNAPSHOT_WIDTH);
            assert!(r.refresh);
        }

        let mut img = image::RgbaImage::from_pixel(400, 600, Rgba([17, 19, 24, 255]));
        for y in 20..220 {
            for x in 20..380 {
                img.put_pixel(x, y, Rgba([110, 168, 254, 255]));
            }
        }
        let mut buf = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .map_err(|e| McpAppError::SnapshotFailed(e.to_string()))?;
        let cropped = crop_trailing_background(&buf)?;
        assert_eq!(cropped.width, 400);
        assert!(cropped.height >= 220 && cropped.height < 300, "height={}", cropped.height);
        Ok(())
    }
}
