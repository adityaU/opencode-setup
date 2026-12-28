use std::env;
use std::fmt;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::html_view::Heights;
use crate::mcp_app::SnapshotCache;
use crate::folds::Folds;
use crate::outline::Outlines;
use crate::preview_token::PreviewTokens;
use crate::push::Push;

#[derive(Debug)]
pub enum ConfigError {
    InvalidBindAddr(String),
    InvalidUpstreamAddr(String),
    MissingAsset { path: PathBuf, source: std::io::Error },
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidBindAddr(raw) => write!(f, "invalid bind address: {raw}"),
            Self::InvalidUpstreamAddr(raw) => write!(f, "invalid upstream address: {raw}"),
            Self::MissingAsset { path, source } => {
                write!(f, "failed to read web widget asset {}: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for ConfigError {}

pub struct StaticAssets {
    pub widget_js: Arc<[u8]>,
    pub widget_css: Arc<[u8]>,
}

impl StaticAssets {
    pub fn load(dir: &Path) -> Result<Self, ConfigError> {
        let js_path = dir.join("widget.js");
        let css_path = dir.join("widget.css");
        let js_bytes = fs::read(&js_path).map_err(|source| ConfigError::MissingAsset {
            path: js_path,
            source,
        })?;
        let css_bytes = fs::read(&css_path).map_err(|source| ConfigError::MissingAsset {
            path: css_path,
            source,
        })?;
        Ok(Self {
            widget_js: Arc::from(js_bytes.into_boxed_slice()),
            widget_css: Arc::from(css_bytes.into_boxed_slice()),
        })
    }
}

pub struct ProxyConfig {
    pub bind_addr: SocketAddr,
    pub upstream_addr: SocketAddr,
    pub upstream_authority: String,
    pub upstream_origin: String,
    pub assets: Arc<StaticAssets>,
    /// The PDF page's files, read as they are asked for.
    pub pdf_assets: PathBuf,
    pub file_assets: PathBuf,
    /// Tokens that open the preview routes to the Web app.
    pub preview_tokens: PreviewTokens,
    /// Session messages read for their outlines.
    pub outlines: Outlines,
    /// Replies folded in the chat.
    pub folds: Arc<Folds>,
    /// How tall the HTML in the chat came out.
    pub html_heights: Heights,
    /// Cached headless PNG snapshots of MCP App views for TUI Kitty previews.
    pub mcp_app_snapshots: SnapshotCache,
    /// Phone notifications.
    pub push: Push,
}

impl ProxyConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        let bind_raw = env::var("OPENCODE_PROXY_BIND").unwrap_or_else(|_| "127.0.0.1:4096".into());
        let bind_addr: SocketAddr = bind_raw
            .parse()
            .map_err(|_| ConfigError::InvalidBindAddr(bind_raw))?;

        let upstream_raw =
            env::var("OPENCODE_UPSTREAM_ADDR").unwrap_or_else(|_| "127.0.0.1:49374".into());
        let upstream_addr: SocketAddr = upstream_raw
            .parse()
            .map_err(|_| ConfigError::InvalidUpstreamAddr(upstream_raw))?;

        let upstream_authority = upstream_addr.to_string();
        let upstream_origin = format!("http://{upstream_authority}");

        let assets_dir = match env::var("OPENCODE_WIDGET_ASSETS_DIR") {
            Ok(dir) => PathBuf::from(dir),
            Err(_) => env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.join("web")))
                .unwrap_or_else(|| PathBuf::from("dist/web")),
        };
        let assets = Arc::new(StaticAssets::load(&assets_dir)?);

        Ok(Self {
            bind_addr,
            upstream_addr,
            upstream_authority,
            upstream_origin,
            assets,
            pdf_assets: assets_dir.join("pdf"),
            file_assets: assets_dir.join("file"),
            preview_tokens: PreviewTokens::default(),
            outlines: Outlines::default(),
            folds: Arc::default(),
            html_heights: Heights::default(),
            mcp_app_snapshots: SnapshotCache::default(),
            push: Push::default(),
        })
    }
}
