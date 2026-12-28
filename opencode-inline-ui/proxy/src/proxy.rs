use std::convert::Infallible;
use std::ops::ControlFlow;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{
    ACCEPT, ACCEPT_ENCODING, ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_HEADERS,
    ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS,
    AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_SECURITY_POLICY, CONTENT_TYPE, COOKIE, ETAG, HOST, HeaderName, HeaderValue,
    IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED, ORIGIN, PRAGMA, RANGE, TRANSFER_ENCODING,
    UPGRADE, VARY, WWW_AUTHENTICATE, X_CONTENT_TYPE_OPTIONS,
};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use crate::audio;
use crate::config::ProxyConfig;
use crate::folds::{self, FoldRequest, Folds};
use crate::history::{self, HistoryReader, OlderPages};
use crate::html_view::{self, Height, HtmlCall, HtmlError};
use crate::mcp_app::{self, AppTarget, McpAppError, ServerTarget, SnapshotRequest};
use crate::media;
use crate::outline::{OutlineError, SessionId};
use crate::file_view::{self, FileRoute};
use crate::pdf_view::{self, PdfRoute};
use crate::preview::{self, PreviewError, PreviewKind};
use crate::preview_token::{self, NamedFile, NamedFileError, TokenScope};
use crate::push::PushError;
use crate::render3d;
use crate::upstream::UpstreamError;
use crate::tool_cards::{self, Client, HistoryRequest, SseCardRewriter};

pub type ProxyBody = BoxBody<Bytes, hyper::Error>;

const INJECT_SCRIPT: &str = "<script type=\"module\" src=\"/_inline-ui/widget.js\"></script>";
const INJECT_STYLE: &str = "<link rel=\"stylesheet\" href=\"/_inline-ui/widget.css\">";
const ROOT_BASE: &str = "<base href=\"/\">";
const NATIVE_LOADING_PATH: &str = "/_inline-ui/native-loading.css";
const NATIVE_LOADING_STYLE: &str = "<link rel=\"stylesheet\" href=\"/_inline-ui/native-loading.css\">";
const NATIVE_LOADING_CSS: &[u8] = include_bytes!("../web/native-loading.css");
/// The phone layout for the wasm web app (title on top, icon tab bar at the bottom), loaded before it boots.
/// A file, not inline: the app's CSP allows only same-origin scripts.
const NATIVE_SCRIPT_PATH: &str = "/_inline-ui/native-web.js";
const NATIVE_SCRIPT_TAG: &str = "<script src=\"/_inline-ui/native-web.js\"></script>";
const NATIVE_SCRIPT_JS: &[u8] = include_bytes!("../web/native-web.js");
/// Lays the model's own HTML over the chat, on every window size.
const HTML_SCRIPT_PATH: &str = "/_inline-ui/html-frames.js";
const HTML_SCRIPT_TAG: &str = "<script defer src=\"/_inline-ui/html-frames.js\"></script>";
const HTML_SCRIPT_JS: &[u8] = include_bytes!("../web/html-frames.js");
/// Moves the cursor of the `opencode-keys` plugin, which has a program for that on a Mac.
const KEYS_SCRIPT_PATH: &str = "/_inline-ui/keys-web.js";
const KEYS_SCRIPT_TAG: &str = "<script defer src=\"/_inline-ui/keys-web.js\"></script>";
const KEYS_SCRIPT_JS: &[u8] = include_bytes!("../web/keys-web.js");
/// Shows the phone notifications. Its scope is its own folder, so it never handles the app's requests.
const PUSH_WORKER_PATH: &str = "/_inline-ui/push/sw.js";
const PUSH_WORKER_JS: &[u8] = include_bytes!("../web/push-sw.js");
/// Only the native (wasm) web app preloads this file.
const NATIVE_WEB_MARKER: &str = "app_bg.wasm";

const CLEANUP_SW_JS: &str = r#"// Inline-UI proxy cleanup worker: evicts OpenCode's Workbox precache so
// navigation HTML always flows through the proxy and loads /_inline-ui/widget.js.
self.addEventListener("install", () => {
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      let clearedCache = false;
      if ("caches" in self) {
        const keys = await self.caches.keys();
        clearedCache = keys.length > 0;
        await Promise.all(keys.map((key) => self.caches.delete(key)));
      }
      await self.registration.unregister();
      if (clearedCache) {
        const clients = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of clients) {
          client.navigate(client.url);
        }
      }
    })()
  );
});
"#;

const SERVICE_WORKER_ALLOWED: HeaderName = HeaderName::from_static("service-worker-allowed");
const PREVIEW_KIND_HEADER: HeaderName = HeaderName::from_static("x-ocui-preview-kind");
const PREVIEW_META_HEADER: HeaderName = HeaderName::from_static("x-ocui-preview-meta");
const PREVIEW_WIDTH_HEADER: HeaderName = HeaderName::from_static("x-ocui-preview-width");
const PREVIEW_HEIGHT_HEADER: HeaderName = HeaderName::from_static("x-ocui-preview-height");
const FRAME_MS_HEADER: HeaderName = HeaderName::from_static("x-ocui-frame-ms");
/// For a file's own page: it shows itself, runs nothing and loads nothing.
const DOCUMENT_POLICY: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";
const AUDIO_SOURCE_HEADER: HeaderName = HeaderName::from_static("x-ocui-audio-source");

/// True for `localhost`, `127.0.0.1` or `[::1]`, with or without a port.
fn is_loopback_authority(authority: &str) -> bool {
    let host = match authority.strip_prefix('[') {
        Some(rest) => rest.split_once(']').map_or(rest, |(h, _)| h),
        None => authority.split_once(':').map_or(authority, |(h, _)| h),
    };
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

/// Desktop app pages (`oc://`, `app://`) and loopback web origins. `null` and `file://`
/// are excluded: any website can produce a `null` origin from a sandboxed iframe.
fn is_local_cors_origin(origin: &str) -> bool {
    if origin.starts_with("oc://") || origin.starts_with("app://") {
        return true;
    }
    origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .is_some_and(is_loopback_authority)
}

/// A loopback peer may skip the auth check only when the request is addressed to a loopback
/// host (ruling out DNS rebinding) and doesn't come from a foreign web page.
fn is_trusted_local_request(req: &Request<Incoming>) -> bool {
    let host_ok = req
        .headers()
        .get(HOST)
        .and_then(|h| h.to_str().ok())
        .is_some_and(is_loopback_authority);
    let origin_ok = req
        .headers()
        .get(ORIGIN)
        .is_none_or(|o| o.to_str().is_ok_and(is_local_cors_origin));
    // A picture, video or frame on another website carries no `Origin`, but browsers name it here
    let site_ok = req.headers().get("sec-fetch-site").is_none_or(|site| site != "cross-site");
    host_ok && origin_ok && site_ok
}

/// The routes that serve a file from this machine's disk, which `path=` names.
fn is_file_route(path: &str) -> bool {
    matches!(path, "/_inline-ui/preview" | "/_inline-ui/mesh/frame" | "/_inline-ui/audio/info" | "/_inline-ui/audio/stream")
        || path.starts_with(media::STREAM_PREFIX)
}

/// A preview request's `Origin` when the preview routes may answer it across origins: a local
/// page (Desktop's renderer, a loopback page), or any page when the URL carries a valid preview
/// token. Only this may reach `Access-Control-Allow-Origin`.
#[derive(Clone, Copy)]
struct CorsOrigin<'a>(Option<&'a HeaderValue>);

/// Whether the request's URL carries a token this proxy issued for what it asks: the very file, on
/// a route that serves files.
fn has_preview_token(req: &Request<Incoming>, config: &ProxyConfig) -> bool {
    let query = req.uri().query().unwrap_or("");
    let Some(token) = preview_token::query_token(query) else {
        return false;
    };
    let wanted = if is_file_route(req.uri().path()) {
        match NamedFile::from_query(query) {
            Ok(file) => TokenScope::File(file),
            Err(_) => return false,
        }
    } else {
        TokenScope::App
    };
    config.preview_tokens.opens(token, &wanted)
}

fn cors_origin<'a>(req: &'a Request<Incoming>, config: &ProxyConfig) -> CorsOrigin<'a> {
    let origin = req.headers().get(ORIGIN);
    let local = origin.is_some_and(|o| o.to_str().is_ok_and(is_local_cors_origin));
    CorsOrigin(origin.filter(|_| local || has_preview_token(req, config)))
}

/// `/_inline-ui/preview-token`: a preview token for a client the upstream server accepts, as
/// `{"token", "expiresIn"}`. With `path=` (and `dir=`) it opens that file only, and is refused when
/// the file is. Any page may ask, since another server's Web page asks this one, but
/// only with credentials it sends itself: the answer never allows cookies across origins, so a
/// foreign page can't use the browser's own session to read a token.
async fn handle_preview_token_request(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Response<ProxyBody> {
    let cors = |headers: &mut hyper::HeaderMap| {
        if let Some(origin) = req.headers().get(ORIGIN).and_then(|o| HeaderValue::from_bytes(o.as_bytes()).ok()) {
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
            headers.insert(VARY, HeaderValue::from_static("Origin"));
        }
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, OPTIONS"));
        if let Some(asked) = req
            .headers()
            .get("access-control-request-headers")
            .and_then(|h| HeaderValue::from_bytes(h.as_bytes()).ok())
        {
            headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, asked);
        }
    };
    let respond = |status: StatusCode, body: String| {
        let mut res = Response::new(full_body(Bytes::from(body)));
        *res.status_mut() = status;
        let headers = res.headers_mut();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        cors(headers);
        res
    };
    if *req.method() == Method::OPTIONS {
        return respond(StatusCode::NO_CONTENT, String::new());
    }
    if *req.method() != Method::GET {
        return respond(StatusCode::METHOD_NOT_ALLOWED, r#"{"error":"Method not allowed"}"#.to_owned());
    }
    let trusted = is_loopback && is_trusted_local_request(req);
    if !trusted && !verify_upstream_auth(req, config).await {
        return respond(StatusCode::UNAUTHORIZED, r#"{"error":"Unauthorized"}"#.to_owned());
    }
    let scope = match token_scope(req.uri().query().unwrap_or("")).await {
        Ok(scope) => scope,
        Err(err) => {
            let (status, why) = preview_error_text(err);
            return respond(status, serde_json::json!({ "error": why.trim() }).to_string());
        }
    };
    match config.preview_tokens.issue(scope) {
        Ok(token) => respond(
            StatusCode::OK,
            serde_json::json!({ "token": token.to_hex(), "expiresIn": preview_token::TOKEN_TTL.as_secs() }).to_string(),
        ),
        Err(err) => respond(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({ "error": format!("No token: {err}") }).to_string(),
        ),
    }
}

/// What a token asked for with this query opens.
async fn token_scope(query: &str) -> Result<TokenScope, PreviewError> {
    let file = match NamedFile::from_query(query) {
        Ok(file) => file,
        Err(NamedFileError::Missing) if !query.contains("path=") => return Ok(TokenScope::App),
        Err(NamedFileError::Missing) => return Err(PreviewError::BadRequest("path must be absolute, or come with its folder")),
        Err(NamedFileError::Ambiguous) => return Err(PreviewError::BadRequest("only one file at a time")),
    };
    let checked = tokio::task::spawn_blocking(move || {
        preview::resolve_and_validate(file.as_str(), None).map(|_| file)
    });
    checked.await.map_err(|_| PreviewError::NotFound)?.map(TokenScope::File)
}

/// Whether a preview route may serve this request: a trusted loopback request, a valid preview
/// token, or credentials the upstream server accepts.
async fn preview_authorized(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> bool {
    (is_loopback && is_trusted_local_request(req))
        || has_preview_token(req, config)
        || verify_upstream_auth(req, config).await
}

fn attach_preview_cors(headers: &mut hyper::HeaderMap, origin: CorsOrigin<'_>) {
    if let Some(val) = origin.0
        && let Ok(val) = HeaderValue::from_bytes(val.as_bytes())
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
        headers.insert(VARY, HeaderValue::from_static("Origin"));
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type, Range"),
    );
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "X-Ocui-Preview-Kind, X-Ocui-Preview-Meta, X-Ocui-Preview-Width, X-Ocui-Preview-Height, \
             X-Ocui-Frame-Ms, X-Ocui-Audio-Source, Content-Range, Accept-Ranges, Content-Length",
        ),
    );
}

async fn verify_upstream_auth(req: &Request<Incoming>, config: &ProxyConfig) -> bool {
    let Ok(stream) = TcpStream::connect(config.upstream_addr).await else {
        return false;
    };
    let io = TokioIo::new(stream);
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake(io).await else {
        return false;
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut check_req = Request::builder()
        .method(Method::GET)
        .uri("/api/config")
        .header(HOST, &config.upstream_authority);
    if let Some(cookie) = req.headers().get(COOKIE) {
        check_req = check_req.header(COOKIE, cookie);
    }
    if let Some(auth) = req.headers().get(AUTHORIZATION) {
        check_req = check_req.header(AUTHORIZATION, auth);
    }
    let Ok(built) = check_req.body(full_body(Bytes::new())) else {
        return false;
    };
    match sender.send_request(built).await {
        Ok(res) => res.status().is_success(),
        Err(_) => false,
    }
}

async fn handle_preview_request(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Response<ProxyBody> {
    let origin = cors_origin(req, config);
    if *req.method() == Method::OPTIONS {
        let mut res = Response::new(full_body(Bytes::new()));
        *res.status_mut() = StatusCode::NO_CONTENT;
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }

    if *req.method() != Method::GET && *req.method() != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }

    if !preview_authorized(req, config, is_loopback).await {
        let mut res = plain_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }

    let query = req.uri().query().unwrap_or("");
    let (Some(raw_path), raw_dir) = preview::parse_query_params(query) else {
        let mut res = plain_response(StatusCode::BAD_REQUEST, "Missing path parameter\n");
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    };

    match preview::generate_preview(&raw_path, raw_dir.as_deref()).await {
        Ok(out) => {
            let body = if *req.method() == Method::HEAD {
                full_body(Bytes::new())
            } else {
                full_body(Bytes::from_owner(Arc::clone(&out.body)))
            };
            let mut res = Response::new(body);
            *res.status_mut() = StatusCode::OK;
            let headers = res.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(out.content_type));
            headers.insert(
                PREVIEW_KIND_HEADER,
                HeaderValue::from_static(out.kind.as_header_value()),
            );
            if let Ok(meta_val) = HeaderValue::from_str(&out.meta_json) {
                headers.insert(PREVIEW_META_HEADER, meta_val);
            }
            headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            // A page or drawing from anywhere on disk mustn't run on this address, which opens other files
            if !matches!(out.kind, PreviewKind::Pdf | PreviewKind::Mesh) {
                headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(DOCUMENT_POLICY));
            }
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=30"));
            if let Ok(len_val) = HeaderValue::from_str(&out.body.len().to_string()) {
                headers.insert(CONTENT_LENGTH, len_val);
            }
            attach_preview_cors(headers, origin);
            res
        }
        Err(err) => preview_error_response(err, origin),
    }
}

fn preview_error_text(err: PreviewError) -> (StatusCode, String) {
    match err {
        PreviewError::BadRequest(m) => (StatusCode::BAD_REQUEST, format!("{m}\n")),
        PreviewError::Forbidden(m) => (StatusCode::FORBIDDEN, format!("{m}\n")),
        PreviewError::NotFound => (StatusCode::NOT_FOUND, "File not found\n".to_owned()),
        PreviewError::TooLarge => (
            StatusCode::PAYLOAD_TOO_LARGE,
            "File exceeds 256 MB preview limit\n".to_owned(),
        ),
        PreviewError::Unsupported(m) => (StatusCode::UNPROCESSABLE_ENTITY, format!("{m}\n")),
    }
}

fn preview_error_response(err: PreviewError, origin: CorsOrigin<'_>) -> Response<ProxyBody> {
    let (status, msg) = preview_error_text(err);
    let mut res = Response::new(full_body(Bytes::from(msg.into_bytes())));
    *res.status_mut() = status;
    res.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    attach_preview_cors(res.headers_mut(), origin);
    res
}

/// `/_inline-ui/mesh/frame`: renders a mesh preview to PNG/JPEG on the server.
async fn handle_mesh_frame_request(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Response<ProxyBody> {
    let origin = cors_origin(req, config);
    if *req.method() == Method::OPTIONS {
        let mut res = Response::new(full_body(Bytes::new()));
        *res.status_mut() = StatusCode::NO_CONTENT;
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }

    if *req.method() != Method::GET && *req.method() != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }

    if !preview_authorized(req, config, is_loopback).await {
        let mut res = plain_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }

    let frame = match render3d::FrameRequest::parse(req.uri().query().unwrap_or("")) {
        Ok(frame) => frame,
        Err(err) => {
            let mut res = plain_response(StatusCode::BAD_REQUEST, err.message());
            attach_preview_cors(res.headers_mut(), origin);
            return res;
        }
    };

    let source = match preview::generate_preview(&frame.path, frame.dir.as_deref()).await {
        Ok(source) => source,
        Err(err) => return preview_error_response(err, origin),
    };
    if source.kind != PreviewKind::Mesh {
        let mut res = plain_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Not a mesh\n");
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }
    let meta = HeaderValue::from_str(&source.meta_json).ok();

    let mut res = if *req.method() == Method::HEAD {
        Response::new(full_body(Bytes::new()))
    } else {
        match render3d::render_frame(frame.cache_key(), source, frame.params).await {
            Ok(rendered) => {
                let len = rendered.bytes.len();
                let mut res = Response::new(full_body(Bytes::from(rendered.bytes)));
                let headers = res.headers_mut();
                headers.insert(CONTENT_TYPE, HeaderValue::from_static(rendered.content_type));
                if let Ok(ms) = HeaderValue::from_str(&format!("{:.2}", rendered.millis)) {
                    headers.insert(FRAME_MS_HEADER, ms);
                }
                if let Ok(len_val) = HeaderValue::from_str(&len.to_string()) {
                    headers.insert(CONTENT_LENGTH, len_val);
                }
                res
            }
            Err(err) => {
                let mut res = Response::new(full_body(Bytes::from(format!("{err}\n"))));
                *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                res.headers_mut().insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                );
                attach_preview_cors(res.headers_mut(), origin);
                return res;
            }
        }
    };
    let headers = res.headers_mut();
    if *req.method() == Method::HEAD {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(frame.params.content_type()));
    }
    if let Some(meta) = meta {
        headers.insert(PREVIEW_META_HEADER, meta);
    }
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    attach_preview_cors(headers, origin);
    res
}

/// Shared OPTIONS / method / auth handling of the preview-style routes. `Err` is the response
/// to send as-is.
async fn gate_preview_route(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Result<(), Response<ProxyBody>> {
    let origin = cors_origin(req, config);
    if *req.method() == Method::OPTIONS {
        let mut res = Response::new(full_body(Bytes::new()));
        *res.status_mut() = StatusCode::NO_CONTENT;
        attach_preview_cors(res.headers_mut(), origin);
        return Err(res);
    }
    if *req.method() != Method::GET && *req.method() != Method::HEAD {
        return Err(plain_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "Method not allowed\n",
        ));
    }
    if !preview_authorized(req, config, is_loopback).await {
        let mut res = plain_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        attach_preview_cors(res.headers_mut(), origin);
        return Err(res);
    }
    Ok(())
}

fn json_response(status: StatusCode, body: String, origin: CorsOrigin<'_>) -> Response<ProxyBody> {
    let mut res = Response::new(full_body(Bytes::from(body)));
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    attach_preview_cors(headers, origin);
    res
}

/// `/_inline-ui/outline?session=<id>`: the session's turns, with what each changed and what failed.
async fn handle_outline_request(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    let Some(session) = SessionId::from_query(req.uri().query().unwrap_or("")) else {
        return fail(StatusCode::BAD_REQUEST, "Which session?".to_owned());
    };
    let read = match config.outlines.read(config, &session).await {
        Ok(read) => read,
        Err(OutlineError::Upstream(UpstreamError::Refused(StatusCode::NOT_FOUND))) => {
            return fail(StatusCode::NOT_FOUND, "No such session".to_owned());
        }
        Err(err) => return fail(StatusCode::BAD_GATEWAY, err.to_string()),
    };
    match serde_json::to_string(&read.outline()) {
        Ok(body) => json_response(StatusCode::OK, body, origin),
        Err(err) => fail(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    }
}

/// `/_inline-ui/html/frame`: the empty page the model's HTML is shown in.
/// `POST /_inline-ui/folds`: folds or unfolds a turn, or every turn of a session.
async fn handle_folds_request(req: Request<Incoming>, config: &Arc<ProxyConfig>, is_loopback: bool) -> Response<ProxyBody> {
    let allowed = cors_origin(&req, config).0.and_then(|o| HeaderValue::from_bytes(o.as_bytes()).ok());
    let origin = CorsOrigin(allowed.as_ref());
    let fail = |status, message: &str| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    if !preview_authorized(&req, config, is_loopback).await {
        return fail(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    if *req.method() != Method::POST {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let history = HistoryReader::for_allowed(Arc::clone(config), req.headers()).await;
    let Ok(body) = http_body_util::Limited::new(req.into_body(), 4096).collect().await else {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "Unreadable request");
    };
    let Some(FoldRequest { session, op, message, oldest }) = FoldRequest::parse(&body.to_bytes()) else {
        return fail(StatusCode::BAD_REQUEST, "Which reply?");
    };
    let turn = match message {
        None => None,
        Some(message) => {
            let Some(page) = history.whole_turns(&session, Some(&message)).await else {
                return fail(StatusCode::BAD_GATEWAY, "The session couldn't be read");
            };
            let messages = page.get("data").and_then(serde_json::Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let found = folds::turns(messages, folds::TurnState::Done).into_iter().find(|turn| turn.has(&message));
            let Some(turn) = found else {
                return fail(StatusCode::NOT_FOUND, "No such reply");
            };
            Some(turn.key.to_owned())
        }
    };
    let closed = config.folds.change(session, turn, oldest, op);
    json_response(StatusCode::OK, serde_json::json!({ "closed": closed }).to_string(), origin)
}

fn html_frame_page() -> Response<ProxyBody> {
    let mut res = Response::new(full_body(Bytes::from_static(html_view::FRAME_PAGE.as_bytes())));
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(html_view::FRAME_POLICY));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    res
}

/// `/_inline-ui/pdf/view` and the files it loads.
async fn handle_pdf_request(route: PdfRoute<'_>, method: &Method, config: &ProxyConfig) -> Response<ProxyBody> {
    if *method != Method::GET && *method != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }
    let (bytes, content_type, cache_control) = match route {
        PdfRoute::Page => (
            Bytes::from_static(pdf_view::PAGE.as_bytes()),
            "text/html; charset=utf-8",
            "private, max-age=300",
        ),
        PdfRoute::Asset(asset) => match asset.read(&config.pdf_assets).await {
            Ok(bytes) => (bytes, asset.content_type(), asset.cache_control()),
            Err(err) => {
                eprintln!("pdf page file {asset:?}: {err}");
                return plain_response(StatusCode::NOT_FOUND, "File not found\n");
            }
        },
    };
    let len = HeaderValue::from(bytes.len());
    let mut res = Response::new(full_body(if *method == Method::HEAD { Bytes::new() } else { bytes }));
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(CONTENT_LENGTH, len);
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if route == PdfRoute::Page {
        headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(pdf_view::PAGE_POLICY));
    }
    res
}

/// `/_inline-ui/file/view` and its script and style.
async fn handle_file_view_request(route: FileRoute, method: &Method, config: &ProxyConfig) -> Response<ProxyBody> {
    if *method != Method::GET && *method != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }
    let bytes = match route.read(&config.file_assets).await {
        Ok(bytes) => bytes,
        Err(err) => {
            eprintln!("file page {route:?}: {err}");
            return plain_response(StatusCode::NOT_FOUND, "File not found\n");
        }
    };
    let len = HeaderValue::from(bytes.len());
    let mut res = Response::new(full_body(if *method == Method::HEAD { Bytes::new() } else { bytes }));
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(route.content_type()));
    headers.insert(CONTENT_LENGTH, len);
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    if route == FileRoute::Page {
        headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(file_view::PAGE_POLICY));
    }
    res
}

/// `/_inline-ui/html`: a call's HTML. `/_inline-ui/html/height`: how tall it came out, kept with `h=`.
async fn handle_html_request(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    let query = req.uri().query().unwrap_or("");
    let Some(call) = HtmlCall::from_query(query) else {
        return fail(StatusCode::BAD_REQUEST, "Which call?".to_owned());
    };
    if req.uri().path().ends_with("/height") {
        let height = Height::from_query(query);
        let known = height.or_else(|| config.html_heights.get(&call));
        if let Some(height) = height {
            config.html_heights.set(call, height);
        }
        return json_response(StatusCode::OK, serde_json::json!({ "height": known }).to_string(), origin);
    }
    match html_view::read(config, &call).await {
        Ok(body) => json_response(StatusCode::OK, body, origin),
        Err(err @ (HtmlError::Missing | HtmlError::Upstream(UpstreamError::Refused(StatusCode::NOT_FOUND)))) => {
            fail(StatusCode::NOT_FOUND, err.to_string())
        }
        Err(err) => fail(StatusCode::BAD_GATEWAY, err.to_string()),
    }
}

/// `/_inline-ui/mcp-app/view`: standalone MCP Apps host shell for TUI pop-outs (opened via Rex or browser).
fn mcp_app_view_page() -> Response<ProxyBody> {
    let mut res = Response::new(full_body(Bytes::from_static(mcp_app::HOST_PAGE.as_bytes())));
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

/// `/_inline-ui/mcp-app/data`: returns the tool call's MCP App payload and `ui://` resource HTML.
async fn handle_mcp_app_data(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    let query = req.uri().query().unwrap_or("");
    let Some(target) = AppTarget::from_query(query) else {
        return fail(StatusCode::BAD_REQUEST, "Missing session, message, or call".to_owned());
    };
    match mcp_app::load_popout_data(config, &target).await {
        Ok(body) => json_response(StatusCode::OK, body, origin),
        Err(err @ (McpAppError::Missing | McpAppError::Upstream(UpstreamError::Refused(StatusCode::NOT_FOUND)))) => {
            fail(StatusCode::NOT_FOUND, err.to_string())
        }
        Err(McpAppError::BadPayload(msg)) => fail(StatusCode::BAD_REQUEST, msg.to_owned()),
        Err(err) => fail(StatusCode::BAD_GATEWAY, err.to_string()),
    }
}

/// `/_inline-ui/mcp-app/snapshot`: renders a cached Retina PNG snapshot of an MCP App view.
async fn handle_mcp_app_snapshot(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    let query = req.uri().query().unwrap_or("");
    let Some(snap_req) = SnapshotRequest::from_query(query) else {
        return fail(StatusCode::BAD_REQUEST, "Missing session, message, or call".to_owned());
    };
    match mcp_app::render_snapshot(config, &snap_req).await {
        Ok(rendered) => {
            let len = rendered.png.len();
            let body = if *req.method() == Method::HEAD {
                full_body(Bytes::new())
            } else {
                full_body(Bytes::from_owner(Arc::clone(&rendered.png)))
            };
            let mut res = Response::new(body);
            let headers = res.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("image/png"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=60"));
            headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
            headers.insert(PREVIEW_WIDTH_HEADER, HeaderValue::from(rendered.width));
            headers.insert(PREVIEW_HEIGHT_HEADER, HeaderValue::from(rendered.height));
            attach_preview_cors(headers, origin);
            res
        }
        Err(err @ (McpAppError::Missing | McpAppError::Upstream(UpstreamError::Refused(StatusCode::NOT_FOUND)))) => {
            fail(StatusCode::NOT_FOUND, err.to_string())
        }
        Err(McpAppError::NoBrowser) => fail(StatusCode::SERVICE_UNAVAILABLE, McpAppError::NoBrowser.to_string()),
        Err(McpAppError::BadPayload(msg)) => fail(StatusCode::BAD_REQUEST, msg.to_owned()),
        Err(err) => fail(StatusCode::BAD_GATEWAY, err.to_string()),
    }
}

/// `/_inline-ui/mcp-app/call` and `/_inline-ui/mcp-app/resource`: proxies MCP App JSON-RPC calls.
async fn handle_mcp_app_rpc(req: Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    let allowed = cors_origin(&req, config).0.and_then(|o| HeaderValue::from_bytes(o.as_bytes()).ok());
    let origin = CorsOrigin(allowed.as_ref());
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    if *req.method() == Method::OPTIONS {
        let mut res = Response::new(full_body(Bytes::new()));
        *res.status_mut() = StatusCode::NO_CONTENT;
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }
    if *req.method() != Method::POST {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed".to_owned());
    }
    if !preview_authorized(&req, config, is_loopback).await {
        return fail(StatusCode::UNAUTHORIZED, "Unauthorized".to_owned());
    }
    let query = req.uri().query().unwrap_or("");
    let Some(target) = ServerTarget::from_query(query) else {
        return fail(StatusCode::BAD_REQUEST, "Missing session or server".to_owned());
    };
    let is_call = req.uri().path().ends_with("/call");
    let max_bytes: usize = if is_call { 65_536 } else { 8_192 };
    let Ok(collected) = http_body_util::Limited::new(req.into_body(), max_bytes).collect().await else {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large".to_owned());
    };
    let body = collected.to_bytes();
    let result = if is_call {
        mcp_app::forward_tool_call(config, &target, &body).await
    } else {
        mcp_app::forward_read_resource(config, &target, &body).await
    };
    match result {
        Ok(bytes) => {
            let mut res = Response::new(full_body(Bytes::from(bytes)));
            let headers = res.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            attach_preview_cors(headers, origin);
            res
        }
        Err(McpAppError::BadPayload(msg)) => fail(StatusCode::BAD_REQUEST, msg.to_owned()),
        Err(McpAppError::Upstream(UpstreamError::Refused(status))) => fail(status, format!("Upstream answered {status}")),
        Err(err) => fail(StatusCode::BAD_GATEWAY, err.to_string()),
    }
}

/// `/_inline-ui/push/key`, `subscribe` and `unsubscribe`: a phone turning notifications on or off.
/// Its page may be another server's, so these answer across origins like the preview routes.
async fn handle_push_request(req: Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    let allowed = cors_origin(&req, config).0.and_then(|o| HeaderValue::from_bytes(o.as_bytes()).ok());
    let origin = CorsOrigin(allowed.as_ref());
    let fail = |status, message: String| json_response(status, serde_json::json!({ "error": message }).to_string(), origin);
    if !preview_authorized(&req, config, is_loopback).await {
        return fail(StatusCode::UNAUTHORIZED, "Unauthorized".to_owned());
    }
    let subscribing = req.uri().path().ends_with("/subscribe");
    let done = if req.uri().path().ends_with("/key") {
        if *req.method() != Method::GET {
            return fail(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed".to_owned());
        }
        config.push.public_key().map(|key| serde_json::json!({ "key": key }))
    } else {
        if *req.method() != Method::POST {
            return fail(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed".to_owned());
        }
        let Ok(body) = http_body_util::Limited::new(req.into_body(), 4096).collect().await else {
            return fail(StatusCode::PAYLOAD_TOO_LARGE, "Unreadable subscription".to_owned());
        };
        let body = body.to_bytes();
        let changed = if subscribing { config.push.subscribe(&body) } else { config.push.unsubscribe(&body) };
        changed.map(|()| serde_json::json!({ "ok": true }))
    };
    match done {
        Ok(body) => json_response(StatusCode::OK, body.to_string(), origin),
        Err(err @ (PushError::BadEndpoint | PushError::BadKeys | PushError::Store(_))) => fail(StatusCode::BAD_REQUEST, err.to_string()),
        Err(err) => fail(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    }
}

fn bad_audio_query(err: audio::AudioQueryError, origin: CorsOrigin<'_>) -> Response<ProxyBody> {
    let mut res = plain_response(StatusCode::BAD_REQUEST, err.message());
    attach_preview_cors(res.headers_mut(), origin);
    res
}

/// `/_inline-ui/audio/info`: format metadata, tags and a min/max + RMS waveform as JSON.
async fn handle_audio_info_request(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let info_req = match audio::InfoRequest::parse(req.uri().query().unwrap_or("")) {
        Ok(r) => r,
        Err(err) => return bad_audio_query(err, origin),
    };
    let json = match audio::audio_info(&info_req).await {
        Ok(json) => json,
        Err(err) => return preview_error_response(err, origin),
    };
    let len = json.len();
    let body = if *req.method() == Method::HEAD {
        full_body(Bytes::new())
    } else {
        full_body(Bytes::from_owner(json))
    };
    let mut res = Response::new(body);
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
    attach_preview_cors(headers, origin);
    res
}

/// `/_inline-ui/audio/stream`: playable bytes (original or WAV transcode) with `Range` support.
async fn handle_audio_stream_request(
    req: &Request<Incoming>,
    config: &ProxyConfig,
    is_loopback: bool,
) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let target = match audio::StreamRequest::parse(req.uri().query().unwrap_or("")) {
        Ok(t) => t,
        Err(err) => return bad_audio_query(err, origin),
    };
    match audio::audio_stream(&target).await {
        Ok(stream) => stream_response(req, stream, origin),
        Err(err) => preview_error_response(err, origin),
    }
}

/// `/_inline-ui/media/<name>?path=…`: a video from disk, with `Range` support.
async fn handle_video_request(req: &Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    if let Err(res) = gate_preview_route(req, config, is_loopback).await {
        return res;
    }
    let origin = cors_origin(req, config);
    let target = match audio::AudioTarget::parse(req.uri().query().unwrap_or("")) {
        Ok(target) => target,
        Err(err) => return bad_audio_query(err, origin),
    };
    match media::video_stream(&target).await {
        Ok(stream) => stream_response(req, stream, origin),
        Err(err) => preview_error_response(err, origin),
    }
}

/// `POST /_inline-ui/open-file?path=…`: opens a file in its own app, for the Desktop app on this
/// machine only. A web page can't: its POST names it in `Origin`.
async fn handle_open_file_request(req: &Request<Incoming>, is_loopback: bool) -> Response<ProxyBody> {
    let origin = CorsOrigin(None);
    if *req.method() != Method::POST {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }
    let page = req.headers().contains_key("sec-fetch-site") || req.headers().get(ORIGIN).is_some_and(|origin| origin != "oc://renderer");
    if page || !is_loopback || !is_trusted_local_request(req) {
        return plain_response(StatusCode::FORBIDDEN, "Only the app on this machine can open files\n");
    }
    let target = match audio::AudioTarget::parse(req.uri().query().unwrap_or("")) {
        Ok(target) => target,
        Err(err) => return bad_audio_query(err, origin),
    };
    match media::open_file(&target).await {
        Ok(()) => json_response(StatusCode::OK, r#"{"ok":true}"#.to_owned(), origin),
        Err(err) => preview_error_response(err, origin),
    }
}

/// Playable bytes, whole or the range the player asked for.
fn stream_response(req: &Request<Incoming>, stream: audio::AudioStream, origin: CorsOrigin<'_>) -> Response<ProxyBody> {
    let range_header = req.headers().get(RANGE).and_then(|v| v.to_str().ok());
    let Ok(range) = audio::ByteRange::parse(range_header, stream.len) else {
        let mut res = plain_response(StatusCode::RANGE_NOT_SATISFIABLE, "Range not satisfiable\n");
        if let Ok(v) = HeaderValue::from_str(&format!("bytes */{}", stream.len)) {
            res.headers_mut().insert(CONTENT_RANGE, v);
        }
        res.headers_mut()
            .insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    };
    let start = range.start();
    let len = range.length(stream.len);

    let body = if *req.method() == Method::HEAD || len == 0 {
        full_body(Bytes::new())
    } else {
        match stream.body {
            audio::StreamBody::Memory(bytes) => {
                let all = Bytes::from_owner(bytes);
                let from = usize::try_from(start).unwrap_or(usize::MAX);
                let to = usize::try_from(start.saturating_add(len)).unwrap_or(usize::MAX);
                full_body(all.get(from..to).map_or_else(Bytes::new, |s| all.slice_ref(s)))
            }
            audio::StreamBody::File(path) => file_range_body(path, start, len),
        }
    };

    let mut res = Response::new(body);
    let headers = res.headers_mut();
    if let audio::ByteRange::Partial { start, end } = range {
        if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{}", stream.len)) {
            headers.insert(CONTENT_RANGE, v);
        }
        *res.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(stream.content_type));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
    headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(
        AUDIO_SOURCE_HEADER,
        HeaderValue::from_static(stream.source.header_value()),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=30"));
    attach_preview_cors(headers, origin);
    res
}

/// Streams `len` bytes of `path` from `start` without buffering the whole file.
fn file_range_body(path: Arc<std::path::Path>, start: u64, len: u64) -> ProxyBody {
    use tokio_stream::StreamExt as _;
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(4);
    tokio::spawn(async move {
        if let Err(err) = audio::read_file_range(&path, start, len, tx).await {
            eprintln!("audio stream read failed for {}: {err}", path.display());
        }
    });
    let frames = tokio_stream::wrappers::ReceiverStream::new(rx)
        .map(|chunk| Ok::<_, hyper::Error>(Frame::data(chunk)));
    StreamBody::new(frames).boxed()
}

fn full_body(bytes: Bytes) -> ProxyBody {
    Full::new(bytes).map_err(|never: Infallible| match never {}).boxed()
}

fn plain_response(status: StatusCode, body: &'static str) -> Response<ProxyBody> {
    let mut res = Response::new(full_body(Bytes::from_static(body.as_bytes())));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res
}

fn is_upgrade_request(req: &Request<Incoming>) -> bool {
    req.headers().contains_key(UPGRADE)
        && req
            .headers()
            .get(CONNECTION)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"))
}

fn may_return_html(req: &Request<Incoming>) -> bool {
    req.method() == Method::GET && page_request(req.uri().path(), req.headers())
}

/// Whether a GET for `path` may be a page load (so the app's HTML, which gets injected).
fn page_request(path: &str, headers: &hyper::HeaderMap) -> bool {
    if path.starts_with("/api/") || path.starts_with("/assets/") || path.starts_with("/_") {
        return false;
    }
    // Files (the 29 MB app_bg.wasm, scripts, fonts) keep upstream's compression and
    // revalidation: the HTML path asks for them uncompressed and drops If-None-Match
    let file = path
        .rsplit('/')
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .is_some_and(|(_, ext)| !ext.eq_ignore_ascii_case("html") && !ext.eq_ignore_ascii_case("htm"));
    if file {
        return false;
    }
    // Browsers say what a request is for; only pages can be the app's HTML
    if let Some(dest) = headers.get("sec-fetch-dest").and_then(|v| v.to_str().ok()) {
        return matches!(dest, "document" | "iframe" | "empty");
    }
    headers
        .get(ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|a| a.contains("text/html") || a.contains("*/*"))
}

/// The native web app loads its modules with relative URLs, so on a deep link (such as an old
/// `/<dir>/session/<id>` URL) they resolve under that path and get the HTML fallback instead.
/// Install the root base and the native canvas's loading styles before boot.
fn with_native_web_head(text: &str) -> Bytes {
    let lower = text.to_ascii_lowercase();
    let add_base = !lower.contains("<base");
    let add_loading_style = !text.contains(NATIVE_LOADING_PATH);
    let add_script = !text.contains(NATIVE_SCRIPT_PATH);
    let add_html = !text.contains(HTML_SCRIPT_PATH);
    let add_keys = !text.contains(KEYS_SCRIPT_PATH);
    if !add_base && !add_loading_style && !add_script && !add_html && !add_keys {
        return Bytes::copy_from_slice(text.as_bytes());
    }
    let at = lower
        .find("<html")
        .and_then(|start| lower.get(start..)?.find('>').map(|end| start + end + 1))
        .unwrap_or(0);
    let (Some(before), Some(after)) = (text.get(..at), text.get(at..)) else {
        return Bytes::copy_from_slice(text.as_bytes());
    };
    let added = ROOT_BASE.len() + NATIVE_LOADING_STYLE.len() + NATIVE_SCRIPT_TAG.len() + HTML_SCRIPT_TAG.len() + KEYS_SCRIPT_TAG.len();
    let mut out = String::with_capacity(text.len() + added);
    out.push_str(before);
    if add_base {
        out.push_str(ROOT_BASE);
    }
    if add_loading_style {
        out.push_str(NATIVE_LOADING_STYLE);
    }
    if add_script {
        out.push_str(NATIVE_SCRIPT_TAG);
    }
    if add_html {
        out.push_str(HTML_SCRIPT_TAG);
    }
    if add_keys {
        out.push_str(KEYS_SCRIPT_TAG);
    }
    out.push_str(after);
    Bytes::from(out.into_bytes())
}

fn inject_into_html(html: &[u8]) -> Bytes {
    let Ok(text) = std::str::from_utf8(html) else {
        return Bytes::copy_from_slice(html);
    };
    if text.contains(NATIVE_WEB_MARKER) {
        return with_native_web_head(text);
    }
    if text.contains("/_inline-ui/widget.js") {
        return Bytes::copy_from_slice(html);
    }

    // Place widget.js BEFORE OpenCode's entry module so the fetch/SSE tap installs first,
    // while placing widget.css right before </head> so our styles win the cascade.
    let lower = text.to_ascii_lowercase();
    let script_pos = lower.find("<script type=\"module\"");
    let head_pos = lower.find("</head>");

    let mut out = String::with_capacity(text.len() + INJECT_SCRIPT.len() + INJECT_STYLE.len());
    match (script_pos, head_pos) {
        (Some(s_pos), Some(h_pos)) if s_pos < h_pos => {
            if let (Some(a), Some(b), Some(c)) = (
                text.get(..s_pos),
                text.get(s_pos..h_pos),
                text.get(h_pos..),
            ) {
                out.push_str(a);
                out.push_str(INJECT_SCRIPT);
                out.push_str(b);
                out.push_str(INJECT_STYLE);
                out.push_str(c);
            } else {
                out.push_str(text);
                out.push_str(INJECT_SCRIPT);
                out.push_str(INJECT_STYLE);
            }
        }
        (_, Some(h_pos)) => {
            if let (Some(before), Some(after)) = (text.get(..h_pos), text.get(h_pos..)) {
                out.push_str(before);
                out.push_str(INJECT_SCRIPT);
                out.push_str(INJECT_STYLE);
                out.push_str(after);
            } else {
                out.push_str(text);
                out.push_str(INJECT_SCRIPT);
                out.push_str(INJECT_STYLE);
            }
        }
        _ => {
            out.push_str(text);
            out.push_str(INJECT_SCRIPT);
            out.push_str(INJECT_STYLE);
        }
    }
    Bytes::from(out.into_bytes())
}

fn rewrite_upstream_uri(original: &Uri, web_history: bool) -> Uri {
    if original.query() == Some(UNCARDED_QUERY) {
        // The proxy's own question
        return original.path().parse().unwrap_or_else(|_| Uri::from_static("/"));
    }
    if web_history
        && let Some(query) = original.query()
        && !query.split('&').any(|pair| pair.starts_with("cursor="))
        && query.split('&').any(|pair| pair == "limit=12")
    {
        // Rune's 12-message first paint can cut a tool burst just before the
        // background history fetch. Keep recent steps together on that page.
        let query = query
            .split('&')
            .map(|pair| if pair == "limit=12" { "limit=120" } else { pair })
            .collect::<Vec<_>>()
            .join("&");
        if let Ok(uri) = format!("{}?{query}", original.path()).parse() {
            return uri;
        }
    }
    original
        .path_and_query()
        .and_then(|pq| pq.as_str().parse::<Uri>().ok())
        .unwrap_or_else(|| Uri::from_static("/"))
}

fn apply_upstream_headers(
    headers: &mut hyper::HeaderMap,
    config: &ProxyConfig,
    force_identity_encoding: bool,
) -> Option<HeaderValue> {
    if let Ok(host_val) = HeaderValue::from_str(&config.upstream_authority) {
        headers.insert(HOST, host_val);
    }
    let client_origin = headers.remove(ORIGIN);
    if client_origin.is_some()
        && let Ok(origin_val) = HeaderValue::from_str(&config.upstream_origin)
    {
        headers.insert(ORIGIN, origin_val);
    }
    if force_identity_encoding {
        headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        headers.remove(IF_NONE_MATCH);
        headers.remove(IF_MODIFIED_SINCE);
    }
    client_origin
}

fn relax_media_and_frame_csp(csp: &str) -> String {
    let mut parts = Vec::new();
    for raw_directive in csp.split(';') {
        let directive = raw_directive.trim();
        if directive.is_empty() {
            continue;
        }
        if directive.starts_with("media-src ") || directive == "media-src" {
            parts.push("media-src 'self' data: https: http: blob:");
        } else if directive.starts_with("frame-src ") || directive == "frame-src" {
            parts.push("frame-src 'self' data: https: http: blob:");
        } else if directive.starts_with("object-src ") || directive == "object-src" {
            parts.push("object-src 'self' data: https: http: blob:");
        } else {
            parts.push(directive);
        }
    }
    parts.join("; ")
}

fn rewrite_response_headers(
    headers: &mut hyper::HeaderMap,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
) {
    headers.remove(WWW_AUTHENTICATE);
    if let Some(origin) = client_origin
        && headers
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == upstream_origin)
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    if let Some(csp) = headers
        .get(CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
    {
        let relaxed = relax_media_and_frame_csp(csp);
        if let Ok(val) = HeaderValue::from_str(&relaxed) {
            headers.insert(CONTENT_SECURITY_POLICY, val);
        }
    }
}

fn serve_static_asset(
    method: &Method,
    path: &str,
    config: &ProxyConfig,
) -> Option<Response<ProxyBody>> {
    let is_head = *method == Method::HEAD;
    if *method != Method::GET && !is_head {
        return None;
    }

    let (bytes, content_type, cache_control, is_sw) = match path {
        "/_inline-ui/widget.js" => (
            Bytes::from_owner(Arc::clone(&config.assets.widget_js)),
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
        ),
        "/_inline-ui/widget.css" => (
            Bytes::from_owner(Arc::clone(&config.assets.widget_css)),
            "text/css; charset=utf-8",
            "no-cache",
            false,
        ),
        NATIVE_LOADING_PATH => (
            Bytes::from_static(NATIVE_LOADING_CSS),
            "text/css; charset=utf-8",
            "no-cache",
            false,
        ),
        NATIVE_SCRIPT_PATH => (
            Bytes::from_static(NATIVE_SCRIPT_JS),
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
        ),
        HTML_SCRIPT_PATH => (
            Bytes::from_static(HTML_SCRIPT_JS),
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
        ),
        KEYS_SCRIPT_PATH => (
            Bytes::from_static(KEYS_SCRIPT_JS),
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
        ),
        PUSH_WORKER_PATH => (
            Bytes::from_static(PUSH_WORKER_JS),
            "application/javascript; charset=utf-8",
            "no-cache",
            false,
        ),
        "/sw.js" => (
            Bytes::from_static(CLEANUP_SW_JS.as_bytes()),
            "application/javascript; charset=utf-8",
            "no-store, no-cache, must-revalidate",
            true,
        ),
        _ => return None,
    };

    let len = bytes.len();
    let body = if is_head {
        full_body(Bytes::new())
    } else {
        full_body(bytes)
    };

    let mut res = Response::new(body);
    *res.status_mut() = StatusCode::OK;
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if let Ok(len_val) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(CONTENT_LENGTH, len_val);
    }
    if is_sw {
        headers.insert(PRAGMA, HeaderValue::from_static("no-cache"));
        headers.insert(SERVICE_WORKER_ALLOWED, HeaderValue::from_static("/"));
    }
    Some(res)
}

async fn handle_upgrade_tunnel(
    mut req: Request<Incoming>,
    mut sender: hyper::client::conn::http1::SendRequest<Incoming>,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
) -> Response<ProxyBody> {
    let client_upgrade = hyper::upgrade::on(&mut req);
    let Ok(mut upstream_res) = sender.send_request(req).await else {
        return plain_response(
            StatusCode::BAD_GATEWAY,
            "Upstream WebSocket upgrade request failed.\n",
        );
    };

    if upstream_res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let upstream_upgrade = hyper::upgrade::on(&mut upstream_res);
        tokio::spawn(async move {
            if let (Ok(client_io), Ok(upstream_io)) = (client_upgrade.await, upstream_upgrade.await)
            {
                let mut c = TokioIo::new(client_io);
                let mut u = TokioIo::new(upstream_io);
                let _ = tokio::io::copy_bidirectional(&mut c, &mut u).await;
            }
        });
        let (parts, _body) = upstream_res.into_parts();
        return Response::from_parts(parts, full_body(Bytes::new()));
    }

    let (mut parts, body) = upstream_res.into_parts();
    rewrite_response_headers(&mut parts.headers, client_origin, upstream_origin);
    Response::from_parts(parts, body.boxed())
}

async fn rewrite_html_response(
    upstream_res: Response<Incoming>,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
) -> Response<ProxyBody> {
    let (mut parts, body) = upstream_res.into_parts();
    let Ok(collected) = body.collect().await else {
        return plain_response(StatusCode::BAD_GATEWAY, "Failed reading upstream HTML.\n");
    };
    let injected = inject_into_html(&collected.to_bytes());
    parts.headers.remove(CONTENT_LENGTH);
    parts.headers.remove(TRANSFER_ENCODING);
    parts.headers.remove(CONTENT_ENCODING);
    parts.headers.remove(ETAG);
    parts.headers.remove(LAST_MODIFIED);
    rewrite_response_headers(&mut parts.headers, client_origin, upstream_origin);
    parts
        .headers
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(len_val) = HeaderValue::from_str(&injected.len().to_string()) {
        parts.headers.insert(CONTENT_LENGTH, len_val);
    }
    Response::from_parts(parts, full_body(injected))
}

/// The app's manifest, up to which size it is rewritten (it is about 1 KB).
const MANIFEST_MAX: usize = 64 * 1024;
const MANIFEST_PATH: &str = "/manifest.webmanifest";

/// The colour of the phone layout's bars, from the cookies `native-web.js` leaves: `rrggbb`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BarColor([u8; 3]);

impl BarColor {
    fn parse(value: &str) -> Option<Self> {
        if value.len() != 6 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let [_, rgb @ ..] = u32::from_str_radix(value, 16).ok()?.to_be_bytes();
        Some(Self(rgb))
    }

    fn css(self) -> serde_json::Value {
        let [r, g, b] = self.0;
        serde_json::Value::String(format!("#{r:02x}{g:02x}{b:02x}"))
    }
}

/// The bars' colours while the phone is in light and in dark mode; one stands in for the other
/// until both were seen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BarColors {
    light: BarColor,
    dark: BarColor,
}

impl BarColors {
    fn from_cookies(headers: &hyper::HeaderMap) -> Option<Self> {
        let find = |name: &str| {
            headers
                .get_all(COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(';'))
                .filter_map(|pair| pair.trim().split_once('='))
                .find_map(|(key, value)| if key == name { BarColor::parse(value) } else { None })
        };
        let (light, dark) = (find("ocx-bar-light"), find("ocx-bar-dark"));
        Some(Self { light: light.or(dark)?, dark: dark.or(light)? })
    }
}

/// Android paints an installed web app's gesture bar, and its splash screen, with the manifest's
/// colours: they become the phone layout's own. `None` if it isn't a JSON object.
fn recolor_manifest(manifest: &[u8], colors: BarColors) -> Option<Vec<u8>> {
    let mut manifest: serde_json::Map<String, serde_json::Value> = serde_json::from_slice(manifest).ok()?;
    manifest.insert("theme_color".to_owned(), colors.light.css());
    manifest.insert("background_color".to_owned(), colors.light.css());
    let dark = serde_json::json!({ "theme_color": colors.dark.css(), "background_color": colors.dark.css() });
    manifest.insert("user_preferences".to_owned(), serde_json::json!({ "color_scheme_dark": dark }));
    serde_json::to_vec(&manifest).ok()
}

async fn rewrite_manifest_response(
    upstream_res: Response<Incoming>,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
    colors: BarColors,
) -> Response<ProxyBody> {
    let (mut parts, body) = upstream_res.into_parts();
    let Ok(collected) = http_body_util::Limited::new(body, MANIFEST_MAX).collect().await else {
        return plain_response(StatusCode::BAD_GATEWAY, "Failed reading upstream manifest.\n");
    };
    let manifest = collected.to_bytes();
    let manifest = recolor_manifest(&manifest, colors).map_or(manifest, Bytes::from);
    for name in [CONTENT_LENGTH, TRANSFER_ENCODING, ETAG, LAST_MODIFIED] {
        parts.headers.remove(name);
    }
    rewrite_response_headers(&mut parts.headers, client_origin, upstream_origin);
    parts.headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    parts.headers.insert(CONTENT_LENGTH, HeaderValue::from(manifest.len()));
    Response::from_parts(parts, full_body(manifest))
}

/// What a history request reads.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MessageScope {
    Page,
    /// One message, which only plugins ask for.
    One,
    /// One message's steps that aren't in cards (`?inline-ui=uncarded`).
    Uncarded,
}

impl MessageScope {
    fn of(uri: &Uri) -> Self {
        if !uri.path().contains("/message/") {
            return Self::Page;
        }
        let uncarded = uri.query().is_some_and(|query| query.split('&').any(|pair| pair == UNCARDED_QUERY));
        if uncarded { Self::Uncarded } else { Self::One }
    }
}

const UNCARDED_QUERY: &str = "inline-ui=uncarded";

/// How a history answer goes out to its client.
#[derive(Clone, Copy)]
struct HistoryView {
    client: Client,
    gzip: bool,
    scope: MessageScope,
}

async fn rewrite_messages_response(
    upstream_res: Response<Incoming>,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
    view: HistoryView,
    older: Option<(HistoryReader, OlderPages)>,
    folded: Option<(Arc<folds::SessionFolds>, folds::TurnState)>,
) -> Response<ProxyBody> {
    let (mut parts, body) = upstream_res.into_parts();
    let Ok(collected) = body.collect().await else {
        return plain_response(StatusCode::BAD_GATEWAY, "Failed reading upstream messages.\n");
    };
    let raw = collected.to_bytes();
    let adapted = match serde_json::from_slice::<serde_json::Value>(&raw) {
        Ok(mut page) => {
            let grew = match &older {
                Some((history, pages)) if folded.is_some() => history.complete_turn(pages, &mut page).await,
                Some((history, pages)) => history.complete(pages, &mut page).await,
                None => false,
            };
            let changed = tool_cards::rewrite_messages(&mut page, view.client);
            let trimmed = view.scope == MessageScope::Uncarded && view.client != Client::Other;
            if trimmed {
                tool_cards::keep_uncarded(&mut page);
            }
            if let Some((folds, last)) = &folded {
                folds::fold_page(&mut page, folds, *last);
            }
            (grew || changed || trimmed || folded.is_some()).then(|| serde_json::to_vec(&page).ok()).flatten()
        }
        Err(_) => None,
    };
    let out_bytes = adapted.map_or(raw, Bytes::from);
    // History pages run to megabytes of tool output; upstream would have compressed them
    let gzipped = (view.gzip && out_bytes.len() > MIN_GZIP_BYTES).then(|| gzip_bytes(&out_bytes)).flatten();
    let compressed = gzipped.is_some();
    let out_bytes = gzipped.map_or(out_bytes, Bytes::from);
    parts.headers.remove(CONTENT_LENGTH);
    parts.headers.remove(TRANSFER_ENCODING);
    parts.headers.remove(CONTENT_ENCODING);
    parts.headers.remove(ETAG);
    parts.headers.remove(LAST_MODIFIED);
    rewrite_response_headers(&mut parts.headers, client_origin, upstream_origin);
    parts
        .headers
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if compressed {
        parts.headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        parts.headers.insert(VARY, HeaderValue::from_static("accept-encoding, Origin"));
    }
    if let Ok(len_val) = HeaderValue::from_str(&out_bytes.len().to_string()) {
        parts.headers.insert(CONTENT_LENGTH, len_val);
    }
    Response::from_parts(parts, full_body(out_bytes))
}

const MIN_GZIP_BYTES: usize = 8 * 1024;

fn gzip_bytes(data: &[u8]) -> Option<Vec<u8>> {
    use std::io::Write as _;
    let mut encoder = flate2::write::GzEncoder::new(Vec::with_capacity(data.len() / 6), flate2::Compression::new(4));
    encoder.write_all(data).ok()?;
    encoder.finish().ok()
}

/// Whether the client takes gzip (`Accept-Encoding`, before it is forced to identity upstream).
fn accepts_gzip(headers: &hyper::HeaderMap) -> bool {
    headers
        .get_all(ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|coding| {
            let mut parts = coding.split(';');
            let name = parts.next().unwrap_or_default().trim();
            let refused = parts.any(|p| matches!(p.trim(), "q=0" | "q=0.0" | "q=0.00" | "q=0.000"));
            (name.eq_ignore_ascii_case("gzip") || name == "*") && !refused
        })
}

fn rewrite_sse_response(
    upstream_res: Response<Incoming>,
    client_origin: Option<HeaderValue>,
    upstream_origin: &str,
    client: Client,
    history: HistoryReader,
    folds: Arc<Folds>,
) -> Response<ProxyBody> {
    let (mut parts, mut body) = upstream_res.into_parts();
    parts.headers.remove(CONTENT_LENGTH);
    parts.headers.remove(CONTENT_ENCODING);
    rewrite_response_headers(&mut parts.headers, client_origin, upstream_origin);
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, hyper::Error>>(64);
    tokio::spawn(async move {
        let mut changes = folds.subscribe();
        let mut rewriter = SseCardRewriter::new(client, folds);
        loop {
            // Both can be dropped while they wait without losing anything
            let next = tokio::select! {
                frame = body.frame() => match frame {
                    Some(next) => next,
                    None => break,
                },
                change = changes.recv(), if client.rune() => {
                    // One this stream was too slow for shows at the next reload
                    let Ok(change) = change else { continue };
                    let back_to = change.turn.as_deref().or(change.oldest.as_deref());
                    let page = history.whole_turns(&change.session, back_to).await;
                    let last = history.last_turn(&change.session).await;
                    let drawn = rewriter.redraw(&change.session, page, last, Some(&change));
                    if !drawn.is_empty() && tx.send(Ok(Frame::data(Bytes::from(drawn)))).await.is_err() {
                        return;
                    }
                    continue;
                }
            };
            match next {
                Ok(frame) => {
                    if let Ok(data) = frame.into_data() {
                        let mut rewritten = rewriter.push_chunk(&data);
                        // A session seen busy for the first time: continue from its history
                        while let Some(HistoryRequest { session, .. }) = rewriter.take_history_request() {
                            let folded = rewriter.is_folded(&session);
                            let page = if folded { history.whole_turns(&session, None).await } else { history.newest(&session).await };
                            rewritten.extend(rewriter.seed(&session, page));
                            rewritten.extend(rewriter.push_chunk(&[]));
                        }
                        while let Some(HistoryRequest { session, last }) = rewriter.take_redraw() {
                            let page = history.whole_turns(&session, None).await;
                            rewritten.extend(rewriter.redraw(&session, page, last, None));
                        }
                        if !rewritten.is_empty()
                            && tx
                                .send(Ok(Frame::data(Bytes::from(rewritten))))
                                .await
                                .is_err()
                        {
                            return;
                        }
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(err)).await;
                    return;
                }
            }
        }
        let tail = rewriter.finish();
        if !tail.is_empty() {
            let _ = tx.send(Ok(Frame::data(Bytes::from(tail)))).await;
        }
    });
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx);
    Response::from_parts(parts, StreamBody::new(stream).boxed())
}

/// Rune clients (the Web app and Desktop) share one reducer, so both get converted
/// history and per-update card snapshots.
fn client_kind(headers: &hyper::HeaderMap) -> Client {
    // Browser fetches carry this header. The Web app also reaches this server from another
    // server's page (opencode.tail… showing this Mac's sessions through macopencode.tail…): a
    // cross-origin fetch, which names its page in `Origin`. A typed-in address (`none`) or a
    // plain link without one stays native.
    if let Some(site) = headers.get("sec-fetch-site") {
        let app_fetch = site == "same-origin" || ((site == "same-site" || site == "cross-site") && headers.contains_key(ORIGIN));
        return if app_fetch { Client::Browser } else { Client::Other };
    }
    // Desktop's native client sends `ureq/*` for history and no user agent on `/api/event`.
    // CLI and script clients (`Bun/*`, `node`, `curl/*`) keep the native stream.
    let desktop = headers
        .get(hyper::header::USER_AGENT)
        .is_none_or(|agent| agent.as_bytes().starts_with(b"ureq/"));
    if desktop { Client::Desktop } else { Client::Other }
}

/// Opens a connection to upstream, or says why it couldn't.
async fn connect_upstream(
    config: &ProxyConfig,
    upgradable: bool,
) -> Result<hyper::client::conn::http1::SendRequest<Incoming>, &'static str> {
    let stream = TcpStream::connect(config.upstream_addr)
        .await
        .map_err(|_| "OpenCode upstream server is unreachable.\n")?;
    let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| "Upstream HTTP handshake failed.\n")?;
    if upgradable {
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
    } else {
        tokio::spawn(async move {
            let _ = conn.await;
        });
    }
    Ok(sender)
}

/// Answers the proxy's own addresses; hands anything else back for upstream.
async fn handle_own_route(
    req: Request<Incoming>,
    config: &Arc<ProxyConfig>,
    is_loopback: bool,
) -> ControlFlow<Response<ProxyBody>, Request<Incoming>> {
    if req.uri().path() == "/_inline-ui/folds" && *req.method() != Method::OPTIONS {
        return ControlFlow::Break(handle_folds_request(req, config, is_loopback).await);
    }
    if matches!(req.uri().path(), "/_inline-ui/source/list" | "/_inline-ui/source/fetch" | "/_inline-ui/source/describe") {
        return ControlFlow::Break(handle_source_request(req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/preview" {
        return ControlFlow::Break(handle_preview_request(&req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/preview-token" {
        return ControlFlow::Break(handle_preview_token_request(&req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/mesh/frame" {
        return ControlFlow::Break(handle_mesh_frame_request(&req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/audio/info" {
        return ControlFlow::Break(handle_audio_info_request(&req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/audio/stream" {
        return ControlFlow::Break(handle_audio_stream_request(&req, config, is_loopback).await);
    }

    if req.uri().path().starts_with(media::STREAM_PREFIX) {
        return ControlFlow::Break(handle_video_request(&req, config, is_loopback).await);
    }
    if req.uri().path() == media::OPEN_PATH {
        return ControlFlow::Break(handle_open_file_request(&req, is_loopback).await);
    }

    // A page of another server asks first whether it may post here
    if req.uri().path() == "/_inline-ui/folds"
        && let Err(res) = gate_preview_route(&req, config, is_loopback).await
    {
        return ControlFlow::Break(res);
    }
    if req.uri().path() == "/_inline-ui/outline" {
        return ControlFlow::Break(handle_outline_request(&req, config, is_loopback).await);
    }
    if matches!(req.uri().path(), "/_inline-ui/html" | "/_inline-ui/html/height") {
        return ControlFlow::Break(handle_html_request(&req, config, is_loopback).await);
    }
    if let Some(route) = FileRoute::parse(req.uri().path()) {
        return ControlFlow::Break(handle_file_view_request(route, req.method(), config).await);
    }
    if let Some(route) = PdfRoute::parse(req.uri().path()) {
        return ControlFlow::Break(handle_pdf_request(route, req.method(), config).await);
    }
    if req.uri().path() == "/_inline-ui/html/frame" {
        return ControlFlow::Break(html_frame_page());
    }
    if req.uri().path() == "/_inline-ui/mcp-app/view" {
        return ControlFlow::Break(mcp_app_view_page());
    }
    if req.uri().path() == "/_inline-ui/mcp-app/data" {
        return ControlFlow::Break(handle_mcp_app_data(&req, config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/mcp-app/snapshot" {
        return ControlFlow::Break(handle_mcp_app_snapshot(&req, config, is_loopback).await);
    }
    if matches!(req.uri().path(), "/_inline-ui/mcp-app/call" | "/_inline-ui/mcp-app/resource") {
        return ControlFlow::Break(handle_mcp_app_rpc(req, config, is_loopback).await);
    }
    if matches!(req.uri().path(), "/_inline-ui/push/key" | "/_inline-ui/push/subscribe" | "/_inline-ui/push/unsubscribe") {
        return ControlFlow::Break(handle_push_request(req, config, is_loopback).await);
    }

    if let Some(asset_res) = serve_static_asset(req.method(), req.uri().path(), config) {
        return ControlFlow::Break(asset_res);
    }
    ControlFlow::Continue(req)
}

pub async fn handle_request(
    mut req: Request<Incoming>,
    config: Arc<ProxyConfig>,
    is_loopback: bool,
) -> Result<Response<ProxyBody>, Infallible> {
    req = match handle_own_route(req, &config, is_loopback).await {
        ControlFlow::Break(res) => return Ok(res),
        ControlFlow::Continue(req) => req,
    };

    let wants_upgrade = is_upgrade_request(&req);
    let wants_html = !wants_upgrade && may_return_html(&req);
    let wants_messages =
        !wants_upgrade && *req.method() == Method::GET && tool_cards::is_messages_path(req.uri().path());
    let wants_sse = !wants_upgrade
        && *req.method() == Method::GET
        && tool_cards::is_event_stream_path(req.uri().path());
    let bar_colors = (*req.method() == Method::GET && req.uri().path() == MANIFEST_PATH)
        .then(|| BarColors::from_cookies(req.headers()))
        .flatten();
    let client = client_kind(req.headers());
    let gzip = wants_messages && accepts_gzip(req.headers());
    let scope = MessageScope::of(req.uri());
    if wants_messages && scope != MessageScope::Page && client != Client::Other {
        history::take_media_by_hash(req.headers_mut());
    }
    // The event stream reads busy sessions' history with its own credentials
    let history = wants_sse.then(|| HistoryReader::for_stream(Arc::clone(&config), req.headers()));
    // A page of tool cards ends where a card does
    let older = (wants_messages && matches!(client, Client::Browser | Client::Desktop))
        .then(|| OlderPages::of(req.uri()))
        .flatten()
        .map(|pages| (HistoryReader::new(Arc::clone(&config), req.headers()), pages));

    let session = tool_cards::messages_session(req.uri().path()).filter(|_| scope == MessageScope::Page && older.is_some());
    let folded = match (session.and_then(|session| Some((session, config.folds.of(session)?))), &older) {
        (Some((session, folds)), Some((history, _))) => Some((folds, history.last_turn(session).await)),
        _ => None,
    };

    let mut sender = match connect_upstream(&config, wants_upgrade).await {
        Ok(sender) => sender,
        Err(why) => return Ok(plain_response(StatusCode::BAD_GATEWAY, why)),
    };

    *req.uri_mut() = rewrite_upstream_uri(req.uri(), wants_messages && client == Client::Browser);
    let client_origin = apply_upstream_headers(
        req.headers_mut(),
        &config,
        wants_html || wants_messages || wants_sse || bar_colors.is_some(),
    );

    if wants_upgrade {
        return Ok(
            handle_upgrade_tunnel(req, sender, client_origin, &config.upstream_origin).await,
        );
    }

    let Ok(upstream_res) = sender.send_request(req).await else {
        return Ok(plain_response(
            StatusCode::BAD_GATEWAY,
            "Upstream request failed.\n",
        ));
    };

    let content_type = upstream_res
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase);

    let is_html = content_type
        .as_deref()
        .is_some_and(|ct| ct.starts_with("text/html"));
    let is_json = content_type
        .as_deref()
        .is_some_and(|ct| ct.starts_with("application/json"));
    let is_sse = content_type
        .as_deref()
        .is_some_and(|ct| ct.starts_with("text/event-stream"));

    let is_uncompressed = upstream_res
        .headers()
        .get(CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|enc| enc.eq_ignore_ascii_case("identity"));

    if wants_html && is_html && is_uncompressed {
        return Ok(rewrite_html_response(upstream_res, client_origin, &config.upstream_origin).await);
    }

    if let Some(colors) = bar_colors
        && upstream_res.status() == StatusCode::OK
        && is_uncompressed
    {
        return Ok(rewrite_manifest_response(upstream_res, client_origin, &config.upstream_origin, colors).await);
    }

    if wants_messages && upstream_res.status() == StatusCode::OK && is_json && is_uncompressed {
        return Ok(rewrite_messages_response(
            upstream_res,
            client_origin,
            &config.upstream_origin,
            HistoryView { client, gzip, scope },
            older,
            folded,
        )
        .await);
    }

    if let Some(history) = history
        && upstream_res.status() == StatusCode::OK
        && is_sse
        && is_uncompressed
    {
        return Ok(rewrite_sse_response(
            upstream_res,
            client_origin,
            &config.upstream_origin,
            client,
            history,
            Arc::clone(&config.folds),
        ));
    }

    let (mut parts, body) = upstream_res.into_parts();
    rewrite_response_headers(&mut parts.headers, client_origin, &config.upstream_origin);
    Ok(Response::from_parts(parts, body.boxed()))
}

async fn handle_source_request(req: Request<Incoming>, config: &ProxyConfig, is_loopback: bool) -> Response<ProxyBody> {
    use crate::sources;
    use http_body_util::Limited;

    let origin = req.headers().get(ORIGIN);
    let desktop = origin.is_some_and(|value| value == "oc://renderer");
    let same_origin = origin.and_then(|value| value.to_str().ok()).is_some_and(|origin| {
        let authority = origin.strip_prefix("https://").or_else(|| origin.strip_prefix("http://"));
        authority.is_some_and(|authority| req.headers().get(HOST).is_some_and(|host| host == authority))
    });
    if origin.is_some() && !same_origin && !(desktop && is_loopback) {
        return plain_response(StatusCode::FORBIDDEN, "Invalid live widget origin.");
    }
    let response = |status, value: serde_json::Value| {
        let mut res = Response::new(full_body(Bytes::from(value.to_string())));
        *res.status_mut() = status;
        let headers = res.headers_mut();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if desktop {
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("oc://renderer"));
            headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, OPTIONS"));
            headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Content-Type, Authorization, X-OpenCode-Widget"));
        }
        res
    };
    if req.method() == Method::OPTIONS {
        return response(StatusCode::OK, serde_json::Value::Null);
    }
    let marked = req.headers().get("x-opencode-widget").is_some_and(|value| value == "1");
    let local = is_loopback && is_trusted_local_request(&req);
    if !marked || (!local && !verify_upstream_auth(&req, config).await) {
        return response(StatusCode::UNAUTHORIZED, serde_json::json!({"error": "Live widget access requires OpenCode authentication."}));
    }
    let list = req.uri().path().ends_with("/list");
    let describe = req.uri().path().ends_with("/describe");
    let result = if list && req.method() == Method::GET {
        sources::list().await
    } else if !list && req.method() == Method::POST {
        if req.headers().get(CONTENT_TYPE).is_none_or(|value| value != "application/json") {
            return response(StatusCode::UNSUPPORTED_MEDIA_TYPE, serde_json::json!({"error": "Expected application/json."}));
        }
        match Limited::new(req.into_body(), 4096).collect().await
            .ok().and_then(|body| serde_json::from_slice(&body.to_bytes()).ok()) {
            Some(selection) => sources::execute(selection, describe).await,
            None => Err("Expected a connection and operation name."),
        }
    } else {
        return response(StatusCode::METHOD_NOT_ALLOWED, serde_json::json!({"error": "Unsupported method."}));
    };
    match result {
        Ok(value) => response(StatusCode::OK, value),
        Err(error) => response(StatusCode::BAD_REQUEST, serde_json::json!({"error": error})),
    }
}

#[cfg(test)]
mod tests {
    use super::{BarColors, accepts_gzip, inject_into_html, is_local_cors_origin, is_loopback_authority, page_request, recolor_manifest, rewrite_upstream_uri};

    fn headers(pairs: &[(&'static str, &'static str)]) -> hyper::HeaderMap {
        let mut map = hyper::HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, hyper::header::HeaderValue::from_static(value));
        }
        map
    }

    #[test]
    fn the_manifest_takes_the_bars_colours() -> Result<(), &'static str> {
        let cookies = headers(&[("cookie", "a=1; ocx-bar-dark=0a0b0c; ocx-bar-light=red")]);
        let colors = BarColors::from_cookies(&cookies).ok_or("no colours")?;
        let out = recolor_manifest(br##"{"name":"OpenCode","theme_color":"#fafafa"}"##, colors).ok_or("not JSON")?;
        let out: serde_json::Value = serde_json::from_slice(&out).map_err(|_| "not JSON")?;
        // The light one isn't a colour, so the dark one stands in
        assert_eq!(out.get("theme_color"), Some(&serde_json::json!("#0a0b0c")));
        assert_eq!(out.pointer("/user_preferences/color_scheme_dark/theme_color"), Some(&serde_json::json!("#0a0b0c")));
        assert_eq!(out.get("name"), Some(&serde_json::json!("OpenCode")));
        assert_eq!(BarColors::from_cookies(&headers(&[("cookie", "ocx-bar-dark=\"><x")])), None);
        assert_eq!(recolor_manifest(b"<html>", colors), None);
        Ok(())
    }

    #[test]
    fn only_page_loads_take_the_html_path() {
        let fetch = headers(&[("accept", "*/*"), ("sec-fetch-dest", "empty")]);
        assert!(!page_request("/app_bg.wasm", &fetch));
        assert!(!page_request("/fonts/InterVariable.woff2", &headers(&[("accept", "*/*")])));
        assert!(!page_request("/app.js", &headers(&[("sec-fetch-dest", "script")])));
        assert!(page_request("/", &headers(&[("accept", "text/html"), ("sec-fetch-dest", "document")])));
        assert!(page_request("/session/ses_1", &headers(&[("accept", "text/html")])));
        assert!(page_request("/index.html", &headers(&[])));
    }

    #[test]
    fn reads_gzip_from_accept_encoding() {
        assert!(accepts_gzip(&headers(&[("accept-encoding", "gzip, deflate, br, zstd")])));
        assert!(accepts_gzip(&headers(&[("accept-encoding", "br;q=1, gzip;q=0.5")])));
        assert!(!accepts_gzip(&headers(&[("accept-encoding", "br, gzip;q=0")])));
        assert!(!accepts_gzip(&headers(&[("accept-encoding", "identity")])));
        assert!(!accepts_gzip(&headers(&[])));
    }

    #[test]
    fn browser_first_history_page_keeps_recent_tool_steps_together() {
        let initial = super::Uri::from_static("/api/session/s/message?limit=12&order=desc");
        assert_eq!(
            rewrite_upstream_uri(&initial, true).query(),
            Some("limit=120&order=desc")
        );
        assert_eq!(rewrite_upstream_uri(&initial, false), initial);
        let older = super::Uri::from_static("/api/session/s/message?limit=12&cursor=opaque");
        assert_eq!(rewrite_upstream_uri(&older, true), older);
    }

    #[test]
    fn web_and_desktop_get_cards_but_cli_clients_do_not() {
        use super::Client;
        let kind = |pairs: &[(&'static str, &'static str)]| {
            let headers = pairs
                .iter()
                .map(|&(name, value)| (hyper::header::HeaderName::from_static(name), hyper::header::HeaderValue::from_static(value)))
                .collect::<hyper::HeaderMap>();
            super::client_kind(&headers)
        };
        assert_eq!(kind(&[("sec-fetch-site", "same-origin"), ("user-agent", "Mozilla/5.0")]), Client::Browser);
        assert_eq!(kind(&[("sec-fetch-site", "cross-site"), ("user-agent", "Mozilla/5.0")]), Client::Other);
        assert_eq!(kind(&[("sec-fetch-site", "none"), ("user-agent", "Mozilla/5.0")]), Client::Other);
        // Another server's Web app showing this server's sessions
        assert_eq!(
            kind(&[("sec-fetch-site", "same-site"), ("origin", "https://opencode.tail.example.com")]),
            Client::Browser
        );
        assert_eq!(
            kind(&[("sec-fetch-site", "cross-site"), ("origin", "https://phone.example")]),
            Client::Browser
        );
        assert_eq!(kind(&[("user-agent", "ureq/3.5.0")]), Client::Desktop);
        assert_eq!(kind(&[("accept", "text/event-stream")]), Client::Desktop);
        assert_eq!(kind(&[("user-agent", "Bun/1.3.0")]), Client::Other);
        assert_eq!(kind(&[("user-agent", "curl/8.7.1")]), Client::Other);
    }

    #[test]
    fn native_web_gets_root_base_and_loading_styles() {
        let page = br#"<!doctype html><html lang="en"><meta charset="utf-8"><link rel="preload" href="app_bg.wasm?v=1"><script type="module" src="boot.js"></script>"#;
        let out = inject_into_html(page);
        let text = std::str::from_utf8(&out).unwrap_or_default();
        assert!(text.starts_with(r#"<!doctype html><html lang="en"><base href="/"><link rel="stylesheet" href="/_inline-ui/native-loading.css"><script src="/_inline-ui/native-web.js"></script><script defer src="/_inline-ui/html-frames.js"></script><script defer src="/_inline-ui/keys-web.js"></script><meta charset="utf-8">"#), "{text}");
        assert!(!text.contains("/_inline-ui/widget.js"), "{text}");
        let again = inject_into_html(&out);
        assert_eq!(again, out);
    }

    #[test]
    fn old_web_still_gets_widget() {
        let out = inject_into_html(b"<html><head><script type=\"module\" src=\"/a.js\"></script></head></html>");
        let text = std::str::from_utf8(&out).unwrap_or_default();
        assert!(text.contains("/_inline-ui/widget.js") && !text.contains("<base"), "{text}");
    }

    #[test]
    fn loopback_authorities() {
        for ok in ["localhost", "127.0.0.1:4096", "localhost:4096", "[::1]:4096"] {
            assert!(is_loopback_authority(ok), "{ok}");
        }
        for bad in ["evil.com:4096", "127.0.0.1.evil.com", "localhost.evil.com:80", "0.0.0.0:4096"] {
            assert!(!is_loopback_authority(bad), "{bad}");
        }
    }

    #[test]
    fn cors_origins() {
        for ok in ["oc://renderer", "app://-", "http://127.0.0.1:4096", "https://localhost"] {
            assert!(is_local_cors_origin(ok), "{ok}");
        }
        for bad in ["null", "file://", "http://127.0.0.1.evil.com", "https://evil.com"] {
            assert!(!is_local_cors_origin(bad), "{bad}");
        }
    }
}
