//! The page the terminal's preview block (`viewer/`) opens for a file: `/_inline-ui/file/view?path=…`. The
//! file itself comes from the preview route, which checks who asks; nothing here is private.

use std::io;
use std::path::Path;

use bytes::Bytes;

const PAGE: &str = include_str!("../web/file-view.html");
/// The page runs only the proxy's own scripts, and shows documents in frames that run none.
pub const PAGE_POLICY: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; \
connect-src 'self'; img-src 'self' blob: data:; media-src 'self'; font-src 'self' data:; style-src 'self' 'unsafe-inline'; \
frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/// What `/_inline-ui/file/…` asks for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FileRoute {
    Page,
    Script,
    Style,
}

impl FileRoute {
    pub fn parse(path: &str) -> Option<Self> {
        match path.strip_prefix("/_inline-ui/file/")? {
            "view" => Some(Self::Page),
            "view.js" => Some(Self::Script),
            "view.css" => Some(Self::Style),
            _ => None,
        }
    }

    pub const fn content_type(self) -> &'static str {
        match self {
            Self::Page => "text/html; charset=utf-8",
            Self::Script => "application/javascript; charset=utf-8",
            Self::Style => "text/css; charset=utf-8",
        }
    }

    /// Reads it from the built web assets; the page itself is part of the proxy.
    pub async fn read(self, root: &Path) -> io::Result<Bytes> {
        let name = match self {
            Self::Page => return Ok(Bytes::from_static(PAGE.as_bytes())),
            Self::Script => "view.js",
            Self::Style => "view.css",
        };
        tokio::fs::read(root.join(name)).await.map(Bytes::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_only_its_own_files() {
        assert_eq!(FileRoute::parse("/_inline-ui/file/view"), Some(FileRoute::Page));
        assert_eq!(FileRoute::parse("/_inline-ui/file/view.js"), Some(FileRoute::Script));
        for other in ["/_inline-ui/file/", "/_inline-ui/file/../widget.js", "/_inline-ui/file/view.map", "/_inline-ui/pdf/view"] {
            assert_eq!(FileRoute::parse(other), None, "{other}");
        }
    }
}
