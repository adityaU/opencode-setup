//! The proxy's own requests to the `OpenCode` server behind it, signed in with the service password
//! `OpenCode` keeps in `service.json` (the client's own credentials aren't always there: push
//! notifications go out with no client connected).

use std::fmt;
use std::path::PathBuf;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use http_body_util::{BodyExt as _, Empty, Full};
use hyper::body::Incoming;
use hyper::header::{ACCEPT, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE, HOST, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use tokio::net::TcpStream;

use crate::config::ProxyConfig;

#[derive(Debug)]
pub enum UpstreamError {
    Unreachable,
    Refused(StatusCode),
    BadRequest,
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unreachable => f.write_str("the OpenCode server didn't answer"),
            Self::Refused(status) => write!(f, "the OpenCode server answered {status}"),
            Self::BadRequest => f.write_str("the request couldn't be built"),
        }
    }
}

impl std::error::Error for UpstreamError {}

#[derive(Deserialize)]
struct ServiceFile {
    password: Option<String>,
}

fn service_file() -> Option<PathBuf> {
    std::env::var_os("OPENCODE_SERVICE_FILE")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".config/opencode/service.json")))
}

/// The service's sign-in, read each time: `opencode service set password` may change it.
pub async fn authorization() -> Option<HeaderValue> {
    let raw = tokio::fs::read(service_file()?).await.ok()?;
    let password = serde_json::from_slice::<ServiceFile>(&raw).ok()?.password?;
    let mut value = HeaderValue::from_str(&format!("Basic {}", STANDARD.encode(format!("opencode:{password}")))).ok()?;
    value.set_sensitive(true);
    Some(value)
}

/// Sends a GET and returns the answer once it is a success, its body still to be read.
pub async fn open(config: &ProxyConfig, path: &str, accept: &'static str) -> Result<Response<Incoming>, UpstreamError> {
    let stream = TcpStream::connect(config.upstream_addr).await.map_err(|_| UpstreamError::Unreachable)?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| UpstreamError::Unreachable)?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut req = Request::get(path)
        .header(HOST, &config.upstream_authority)
        .header(ACCEPT, accept)
        .header(ACCEPT_ENCODING, "identity");
    if let Some(auth) = authorization().await {
        req = req.header(AUTHORIZATION, auth);
    }
    let req = req.body(Empty::<Bytes>::new()).map_err(|_| UpstreamError::BadRequest)?;
    let res = sender.send_request(req).await.map_err(|_| UpstreamError::Unreachable)?;
    if res.status().is_success() { Ok(res) } else { Err(UpstreamError::Refused(res.status())) }
}

pub async fn get_json(config: &ProxyConfig, path: &str) -> Result<Bytes, UpstreamError> {
    let res = open(config, path, "application/json").await?;
    Ok(res.into_body().collect().await.map_err(|_| UpstreamError::Unreachable)?.to_bytes())
}

pub async fn post_json(config: &ProxyConfig, path: &str, body: Vec<u8>) -> Result<Bytes, UpstreamError> {
    let stream = TcpStream::connect(config.upstream_addr).await.map_err(|_| UpstreamError::Unreachable)?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| UpstreamError::Unreachable)?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut req = Request::post(path)
        .header(HOST, &config.upstream_authority)
        .header(ACCEPT, "application/json")
        .header(ACCEPT_ENCODING, "identity")
        .header(CONTENT_TYPE, "application/json");
    if let Some(auth) = authorization().await {
        req = req.header(AUTHORIZATION, auth);
    }
    let req = req.body(Full::new(Bytes::from(body))).map_err(|_| UpstreamError::BadRequest)?;
    let res = sender.send_request(req).await.map_err(|_| UpstreamError::Unreachable)?;
    if res.status().is_success() {
        Ok(res.into_body().collect().await.map_err(|_| UpstreamError::Unreachable)?.to_bytes())
    } else {
        Err(UpstreamError::Refused(res.status()))
    }
}
