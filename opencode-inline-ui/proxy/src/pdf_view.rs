//! The PDF page the file panel embeds (`/_inline-ui/pdf/view`) and the pdf.js files it loads. The
//! PDF itself comes from the preview route, which checks who asks; nothing here is private.

use std::io;
use std::path::{Path, PathBuf};

use bytes::Bytes;

pub const PAGE: &str = include_str!("../web/pdf-view.html");
/// The page runs only the proxy's own scripts, and reaches nothing but the proxy.
pub const PAGE_POLICY: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; \
connect-src 'self'; img-src 'self' blob: data:; font-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; \
base-uri 'none'; form-action 'none'";

const ROUTE: &str = "/_inline-ui/pdf/";

/// How long a browser may keep a file: our own bundle changes with the plugin, pdf.js data doesn't.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lifetime {
    Short,
    Long,
}

/// What `/_inline-ui/pdf/…` asks for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PdfRoute<'a> {
    Page,
    Asset(PdfAsset<'a>),
}

/// A file of the PDF page, named safely: at most one folder, and no name that climbs out of it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PdfAsset<'a> {
    folder: Option<&'a str>,
    name: &'a str,
    content_type: &'static str,
    lifetime: Lifetime,
}

impl<'a> PdfRoute<'a> {
    pub fn parse(path: &'a str) -> Option<Self> {
        let rest = path.strip_prefix(ROUTE)?;
        if rest == "view" {
            return Some(Self::Page);
        }
        PdfAsset::parse(rest).map(Self::Asset)
    }
}

impl<'a> PdfAsset<'a> {
    fn parse(rest: &'a str) -> Option<Self> {
        let (folder, name) = match rest.split_once('/') {
            Some((folder, name)) => (Some(folder), name),
            None => (None, rest),
        };
        if !is_plain_name(name) || !folder.is_none_or(is_plain_name) {
            return None;
        }
        let extension = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or_default();
        let content_type = match extension {
            "js" => "application/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "wasm" => "application/wasm",
            "ttf" => "font/ttf",
            "bcmap" | "pfb" | "icc" => "application/octet-stream",
            _ => return None,
        };
        let lifetime = if folder.is_none() { Lifetime::Short } else { Lifetime::Long };
        Some(Self { folder, name, content_type, lifetime })
    }

    pub const fn content_type(self) -> &'static str {
        self.content_type
    }

    pub const fn cache_control(self) -> &'static str {
        match self.lifetime {
            Lifetime::Short => "private, max-age=300",
            Lifetime::Long => "private, max-age=604800",
        }
    }

    fn path(self, root: &Path) -> PathBuf {
        match self.folder {
            Some(folder) => root.join(folder).join(self.name),
            None => root.join(self.name),
        }
    }

    /// Reads the file from the built web assets.
    pub async fn read(self, root: &Path) -> io::Result<Bytes> {
        tokio::fs::read(self.path(root)).await.map(Bytes::from)
    }
}

/// Letters, digits, `_`, `-` and `.`, and not a hidden file or `..`.
fn is_plain_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_page_and_its_files() {
        assert_eq!(PdfRoute::parse("/_inline-ui/pdf/view"), Some(PdfRoute::Page));
        for (path, content_type) in [
            ("/_inline-ui/pdf/view.js", "application/javascript; charset=utf-8"),
            ("/_inline-ui/pdf/wasm/openjpeg.wasm", "application/wasm"),
            ("/_inline-ui/pdf/cmaps/UniGB-UCS2-H.bcmap", "application/octet-stream"),
        ] {
            assert!(matches!(PdfRoute::parse(path), Some(PdfRoute::Asset(a)) if a.content_type() == content_type), "{path}");
        }
    }

    #[test]
    fn refuses_names_that_leave_the_folder() {
        for path in [
            "/_inline-ui/pdf/",
            "/_inline-ui/pdf/../widget.js",
            "/_inline-ui/pdf/wasm/../../widget.js",
            "/_inline-ui/pdf/%2e%2e/widget.js",
            "/_inline-ui/pdf/a/b/c.js",
            "/_inline-ui/pdf/.hidden.js",
            "/_inline-ui/pdf/wasm/LICENSE_QCMS",
            "/_inline-ui/widget.js",
        ] {
            assert_eq!(PdfRoute::parse(path), None, "{path}");
        }
    }
}
