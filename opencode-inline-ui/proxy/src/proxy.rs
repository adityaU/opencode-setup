use std::convert::Infallible;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full};
use hyper::body::Incoming;
use hyper::header::{
    ACCEPT, ACCEPT_ENCODING, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, AUTHORIZATION, CACHE_CONTROL,
    CONNECTION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, COOKIE,
    ETAG, HOST, HeaderName, HeaderValue, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED, ORIGIN,
    PRAGMA, TRANSFER_ENCODING, UPGRADE, WWW_AUTHENTICATE,
};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use crate::config::ProxyConfig;
use crate::preview::{self, PreviewError};

pub type ProxyBody = BoxBody<Bytes, hyper::Error>;

const INJECT_SCRIPT: &str = "<script type=\"module\" src=\"/_inline-ui/widget.js\"></script>";
const INJECT_STYLE: &str = "<link rel=\"stylesheet\" href=\"/_inline-ui/widget.css\">";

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
    host_ok && origin_ok
}

fn attach_preview_cors(headers: &mut hyper::HeaderMap, origin: Option<&HeaderValue>) {
    if let Some(orig) = origin
        && let Ok(s) = orig.to_str()
        && is_local_cors_origin(s)
        && let Ok(val) = HeaderValue::from_str(s)
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type"),
    );
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("X-Ocui-Preview-Kind, X-Ocui-Preview-Meta"),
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
    let origin = req.headers().get(ORIGIN);
    if *req.method() == Method::OPTIONS {
        let mut res = Response::new(full_body(Bytes::new()));
        *res.status_mut() = StatusCode::NO_CONTENT;
        attach_preview_cors(res.headers_mut(), origin);
        return res;
    }

    if *req.method() != Method::GET && *req.method() != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed\n");
    }

    let trusted = is_loopback && is_trusted_local_request(req);
    if !trusted && !verify_upstream_auth(req, config).await {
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
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, max-age=30"));
            if let Ok(len_val) = HeaderValue::from_str(&out.body.len().to_string()) {
                headers.insert(CONTENT_LENGTH, len_val);
            }
            attach_preview_cors(headers, origin);
            res
        }
        Err(err) => {
            let (status, msg): (StatusCode, String) = match err {
                PreviewError::BadRequest(m) => (StatusCode::BAD_REQUEST, format!("{m}\n")),
                PreviewError::Forbidden(m) => (StatusCode::FORBIDDEN, format!("{m}\n")),
                PreviewError::NotFound => (StatusCode::NOT_FOUND, "File not found\n".to_owned()),
                PreviewError::TooLarge => (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "File exceeds 256 MB preview limit\n".to_owned(),
                ),
                PreviewError::Unsupported(m) => (StatusCode::UNPROCESSABLE_ENTITY, format!("{m}\n")),
            };
            let mut res = Response::new(full_body(Bytes::from(msg.into_bytes())));
            *res.status_mut() = status;
            res.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            attach_preview_cors(res.headers_mut(), origin);
            res
        }
    }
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
    if req.method() != Method::GET {
        return false;
    }
    let path = req.uri().path();
    if path.starts_with("/api/") || path.starts_with("/assets/") || path.starts_with("/_") {
        return false;
    }
    req.headers()
        .get(ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|a| a.contains("text/html") || a.contains("*/*"))
}

fn inject_into_html(html: &[u8]) -> Bytes {
    let Ok(text) = std::str::from_utf8(html) else {
        return Bytes::copy_from_slice(html);
    };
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

fn rewrite_upstream_uri(original: &Uri) -> Uri {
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

pub async fn handle_request(
    mut req: Request<Incoming>,
    config: Arc<ProxyConfig>,
    is_loopback: bool,
) -> Result<Response<ProxyBody>, Infallible> {
    if matches!(req.uri().path(), "/_inline-ui/source/list" | "/_inline-ui/source/fetch" | "/_inline-ui/source/describe") {
        return Ok(handle_source_request(req, &config, is_loopback).await);
    }
    if req.uri().path() == "/_inline-ui/preview" {
        return Ok(handle_preview_request(&req, &config, is_loopback).await);
    }

    if let Some(asset_res) = serve_static_asset(req.method(), req.uri().path(), &config) {
        return Ok(asset_res);
    }

    let wants_upgrade = is_upgrade_request(&req);
    let wants_html = !wants_upgrade && may_return_html(&req);

    let Ok(stream) = TcpStream::connect(config.upstream_addr).await else {
        return Ok(plain_response(
            StatusCode::BAD_GATEWAY,
            "OpenCode upstream server is unreachable.\n",
        ));
    };

    let io = TokioIo::new(stream);
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake(io).await else {
        return Ok(plain_response(
            StatusCode::BAD_GATEWAY,
            "Upstream HTTP handshake failed.\n",
        ));
    };

    if wants_upgrade {
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
    } else {
        tokio::spawn(async move {
            let _ = conn.await;
        });
    }

    *req.uri_mut() = rewrite_upstream_uri(req.uri());
    let client_origin = apply_upstream_headers(req.headers_mut(), &config, wants_html);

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

    let is_html = upstream_res
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));

    let is_uncompressed = upstream_res
        .headers()
        .get(CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|enc| enc.eq_ignore_ascii_case("identity"));

    if wants_html && is_html && is_uncompressed {
        let (mut parts, body) = upstream_res.into_parts();
        let Ok(collected) = body.collect().await else {
            return Ok(plain_response(
                StatusCode::BAD_GATEWAY,
                "Failed reading upstream HTML.\n",
            ));
        };
        let injected = inject_into_html(&collected.to_bytes());
        parts.headers.remove(CONTENT_LENGTH);
        parts.headers.remove(TRANSFER_ENCODING);
        parts.headers.remove(CONTENT_ENCODING);
        parts.headers.remove(ETAG);
        parts.headers.remove(LAST_MODIFIED);
        rewrite_response_headers(&mut parts.headers, client_origin, &config.upstream_origin);
        parts
            .headers
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Ok(len_val) = HeaderValue::from_str(&injected.len().to_string()) {
            parts.headers.insert(CONTENT_LENGTH, len_val);
        }
        return Ok(Response::from_parts(parts, full_body(injected)));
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
    use super::{is_local_cors_origin, is_loopback_authority};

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
