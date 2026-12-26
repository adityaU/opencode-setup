use std::io;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("usage: oc-view --socket PATH '{{\"url\": …}}'")]
    Usage,
    #[error("that isn't something oc-view can open: {0}")]
    Request(#[from] serde_json::Error),
    #[error("Chrome isn't installed")]
    NoBrowser,
    #[error("Chrome closed")]
    BrowserClosed,
    #[error("Chrome sent more than fits in memory")]
    TooLarge,
    #[error("Chrome refused {method}: {detail}")]
    Refused { method: &'static str, detail: Box<str> },
    #[error(transparent)]
    Io(#[from] io::Error),
}
