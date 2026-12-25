//! The theme `OpenCode` Desktop has on, as the CSS variables the model's HTML uses.

use serde::Deserialize;
use std::collections::BTreeMap;
use std::fmt::Write;
use std::hash::{DefaultHasher, Hash, Hasher};

/// Told to the model with their values; the other variables only by name.
const TOLD: [&str; 16] = [
    "bg",
    "surface",
    "raised",
    "strong",
    "text",
    "muted",
    "faint",
    "border",
    "accent",
    "on-accent",
    "link",
    "success",
    "warning",
    "danger",
    "info",
    "hover",
];

/// `OpenCode`'s own colours, until Desktop has told which theme is on.
const FALLBACK: &str = ":root{color-scheme:light dark;--bg:light-dark(#fcfcfc,#151515);--surface:light-dark(#fff,#191919);--raised:light-dark(#ededed,#282828);--hover:light-dark(#e6e6e6,#303030);--strong:light-dark(#171717,#ededed);--text:light-dark(#4a4a4a,#c4c4c4);--muted:light-dark(#6f6f6f,#a0a0a0);--faint:light-dark(#8f8f8f,#707070);--border:light-dark(#e5e5e5,#2b2b2b);--border-strong:light-dark(#d4d4d4,#3a3a3a);--accent:light-dark(#054dfd,#1456f7);--accent-bg:light-dark(#e5edff,#0d2358);--on-accent:#fff;--link:light-dark(#054dfd,#6b95ff);--success:light-dark(#198b43,#6bd586);--warning:light-dark(#a86400,#e0a82e);--danger:light-dark(#b82d35,#f17471);--info:light-dark(#054dfd,#6b95ff);--success-bg:light-dark(#e2f6e8,#12301b);--warning-bg:light-dark(#fdf0da,#362706);--danger-bg:light-dark(#fce6e7,#3a1516);--info-bg:light-dark(#e5edff,#0d2358);--c1:#3b82f6;--c2:#f08c3a;--c3:#38a86b;--c4:#9068e8;--c5:#2ba8b8;--c6:#e0609a;--font:system-ui;--mono:ui-monospace}";

/// `#RRGGBB`, or `#RRGGBBAA` when it is see-through.
#[derive(Debug, Deserialize)]
#[serde(try_from = "String")]
struct Color(String);

impl TryFrom<String> for Color {
    type Error = &'static str;

    fn try_from(mut text: String) -> Result<Self, Self::Error> {
        let digits = text.strip_prefix('#').ok_or("a color starts with #")?;
        if !matches!(digits.len(), 6 | 8) || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("a color has 6 or 8 hex digits");
        }
        if digits.len() == 8 && digits.ends_with("ff") {
            text.truncate(7);
        }
        Ok(Self(text))
    }
}

/// The part of a CSS variable's name after `--`.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(try_from = "String")]
struct Variable(String);

impl TryFrom<String> for Variable {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
        if text.bytes().all(plain) { Ok(Self(text)) } else { Err("a variable has only a-z, 0-9 and -") }
    }
}

/// A font family that can't end the CSS string it goes in.
#[derive(Debug, Deserialize)]
#[serde(try_from = "String")]
struct Font(String);

impl TryFrom<String> for Font {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let plain = |c: char| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.');
        if text.chars().all(plain) { Ok(Self(text)) } else { Err("not a font's name") }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Scheme {
    Light,
    Dark,
}

#[derive(Debug, Deserialize)]
struct Reported {
    scheme: Scheme,
    colors: BTreeMap<Variable, Color>,
    sans: Font,
    mono: Font,
}

#[derive(Debug)]
pub struct Theme {
    /// Different for different themes.
    pub rev: String,
    pub css: String,
    /// For the model: the variables, with their values where known.
    pub brief: String,
}

impl Theme {
    fn new(css: String, brief: String) -> Self {
        let mut hasher = DefaultHasher::new();
        css.hash(&mut hasher);
        Self { rev: format!("{:x}", hasher.finish()), css, brief }
    }

    pub fn fallback() -> Self {
        let names: Vec<String> = TOLD.iter().map(|name| format!("--{name}")).collect();
        Self::new(FALLBACK.to_owned(), names.join(" "))
    }

    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        let theme: Reported = serde_json::from_str(json)?;
        let scheme = match theme.scheme {
            Scheme::Light => "light",
            Scheme::Dark => "dark",
        };
        let mut css = format!(":root{{color-scheme:{scheme}");
        for (Variable(name), Color(color)) in &theme.colors {
            // Writing to a String can't fail.
            let _ = write!(css, ";--{name}:{color}");
        }
        let _ = write!(css, ";--font:\"{}\";--mono:\"{}\"}}", theme.sans.0, theme.mono.0);

        let mut brief = format!("({scheme} theme) ");
        for (index, name) in TOLD.iter().enumerate() {
            let Some((_, Color(color))) = theme.colors.iter().find(|(Variable(known), _)| known == name) else {
                continue;
            };
            let _ = write!(brief, "{}--{name} {color}", if index == 0 { "" } else { ", " });
        }
        Ok(Self::new(css, brief))
    }
}

#[cfg(test)]
mod tests {
    use super::Theme;

    const ORNG: &str = r##"{"name":"Orng","scheme":"dark","colors":{"bg":"#0a0a0aff","accent":"#c43c0080"},"sans":"Poppins","mono":"Open Mono"}"##;

    #[test]
    fn becomes_variables() -> Result<(), serde_json::Error> {
        let theme = Theme::parse(ORNG)?;
        assert_eq!(
            theme.css,
            r#":root{color-scheme:dark;--accent:#c43c0080;--bg:#0a0a0a;--font:"Poppins";--mono:"Open Mono"}"#
        );
        assert_eq!(theme.brief, "(dark theme) --bg #0a0a0a, --accent #c43c0080");
        assert_ne!(theme.rev, Theme::fallback().rev);
        Ok(())
    }

    #[test]
    fn nothing_escapes_into_the_css() {
        for bad in ["#0a0a0aff", "Poppins", "bg"] {
            let json = ORNG.replacen(bad, "red}</style>", 1);
            assert!(Theme::parse(&json).is_err(), "{bad}");
        }
    }
}
