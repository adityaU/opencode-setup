//! What to show. The TUI plugin sends it as JSON: the first as an argument, later ones on the socket.

use std::path::Path;

use serde::Deserialize;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Dark,
    Light,
}

impl Theme {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}

/// An address Chrome may open: a web page or a file.
#[derive(Debug, Deserialize)]
#[serde(try_from = "Box<str>")]
pub struct PageUrl(Box<str>);

impl PageUrl {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<Box<str>> for PageUrl {
    type Error = &'static str;

    fn try_from(value: Box<str>) -> Result<Self, Self::Error> {
        let known = ["http://", "https://", "file:///"].iter().any(|scheme| value.starts_with(scheme));
        if known && !value.chars().any(char::is_control) { Ok(Self(value)) } else { Err("not a web or file address") }
    }
}

#[derive(Debug, Deserialize)]
pub struct Request {
    pub url: PageUrl,
    pub title: Box<str>,
    /// What "Open outside" opens: the file itself, or the page.
    pub outside: Box<str>,
    /// Reload when this file changes.
    #[serde(default)]
    pub watch: Option<Box<Path>>,
    #[serde(default)]
    pub theme: Theme,
}

impl Request {
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_pages_and_files_only() {
        let parse = |url: &str| Request::parse(&format!(r#"{{"url":"{url}","title":"t","outside":"o"}}"#));
        assert!(parse("file:///tmp/a.html").is_ok_and(|r| r.theme == Theme::Dark && r.watch.is_none()));
        assert!(parse("http://127.0.0.1:4096/x").is_ok());
        for bad in ["javascript:alert(1)", "chrome://settings", "/tmp/a.html", "file://host/a", "http://a\\nb"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
