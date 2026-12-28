//! Short-lived tokens for the preview routes. The Web app loads previews from a page that isn't
//! this proxy's (another server's Web, or a phone), so it can't rely on loopback trust or on the
//! browser sending the app's credentials. A client the upstream server accepts asks for a token
//! (`/_inline-ui/preview-token?path=…`) and puts it in the file's URLs (`t=`), which also lets
//! media and embedded views that take only a URL load them.
//!
//! A file's token opens that file and nothing else, so an address that ends up in a browser's
//! history or is passed on gives away one file. A token asked for without a file opens the routes
//! that aren't about one, and no files.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, Read as _};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use std::path::Path;

use crate::preview::percent_decode;

/// How long a token is good for. The Web plugins ask again well before it runs out.
pub const TOKEN_TTL: Duration = Duration::from_hours(24);
/// Tokens kept at once; past this the ones closest to running out go first.
const MAX_TOKENS: usize = 1024;
const TOKEN_LEN: usize = 24;

/// A token as issued: random bytes, written as lowercase hex in URLs.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct PreviewToken([u8; TOKEN_LEN]);

impl PreviewToken {
    fn generate() -> io::Result<Self> {
        let mut bytes = [0u8; TOKEN_LEN];
        std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
        Ok(Self(bytes))
    }

    /// Reads a token from its hex form, or `None` when it isn't one.
    pub fn parse(hex: &str) -> Option<Self> {
        let raw = hex.as_bytes();
        if raw.len() != TOKEN_LEN * 2 {
            return None;
        }
        let mut bytes = [0u8; TOKEN_LEN];
        let (pairs, _) = raw.as_chunks::<2>();
        for (byte, &[hi, lo]) in bytes.iter_mut().zip(pairs) {
            *byte = (hex_digit(hi)? << 4) | hex_digit(lo)?;
        }
        Some(Self(bytes))
    }

    pub fn to_hex(self) -> String {
        self.0.iter().fold(String::with_capacity(TOKEN_LEN * 2), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
    }
}

fn hex_digit(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

/// The file a request names, as its absolute path. Only made from a query that names one file: with
/// two, a token could be checked against the first and the second be served.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct NamedFile(Box<str>);

/// Why a query names no file.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NamedFileError {
    Missing,
    Ambiguous,
}

impl NamedFile {
    /// # Errors
    /// The query has no `path`, a relative one without a folder, or either of them twice.
    pub fn from_query(query: &str) -> Result<Self, NamedFileError> {
        let (mut path, mut dir) = (None, None);
        for pair in query.split('&') {
            // Any spelling a route could read as the same name counts
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let slot = match &*percent_decode(key) {
                "path" => &mut path,
                "dir" | "directory" => &mut dir,
                _ => continue,
            };
            if slot.replace(percent_decode(value)).is_some() {
                return Err(NamedFileError::Ambiguous);
            }
        }
        let path = path.as_deref().map(str::trim).filter(|p| !p.is_empty()).ok_or(NamedFileError::Missing)?;
        if path.starts_with('/') {
            return Ok(Self(path.into()));
        }
        let dir = dir.as_deref().map(str::trim).filter(|d| d.starts_with('/')).ok_or(NamedFileError::Missing)?;
        Path::new(dir).join(path).to_str().map(|joined| Self(joined.into())).ok_or(NamedFileError::Missing)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// What a token opens.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum TokenScope {
    /// The routes that aren't about a file on disk.
    App,
    /// One file, in every form the preview routes serve it.
    File(NamedFile),
}

struct Issued {
    scope: TokenScope,
    until: Instant,
}

/// The tokens handed out.
#[derive(Default)]
pub struct PreviewTokens {
    issued: Mutex<HashMap<PreviewToken, Issued>>,
}

impl PreviewTokens {
    /// A token for `scope`: one handed out for it before while that has most of its time left, so a
    /// page that asks often doesn't push out the others'.
    pub fn issue(&self, scope: TokenScope) -> io::Result<PreviewToken> {
        let token = PreviewToken::generate()?;
        let now = Instant::now();
        let mut issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        issued.retain(|_, held| held.until > now);
        if let Some((token, _)) = issued.iter().find(|(_, held)| held.scope == scope && held.until > now + TOKEN_TTL * 3 / 4) {
            return Ok(*token);
        }
        while issued.len() >= MAX_TOKENS {
            let Some(soonest) = issued.iter().min_by_key(|(_, held)| held.until).map(|(t, _)| *t) else {
                break;
            };
            issued.remove(&soonest);
        }
        issued.insert(token, Issued { scope, until: now + TOKEN_TTL });
        Ok(token)
    }

    pub fn opens(&self, token: PreviewToken, wanted: &TokenScope) -> bool {
        let issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        issued.get(&token).is_some_and(|held| held.scope == *wanted && held.until > Instant::now())
    }
}

/// The `t=` token in a query string, when it has one in the right form.
pub fn query_token(query: &str) -> Option<PreviewToken> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == "t")
        .and_then(|(_, value)| PreviewToken::parse(&value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trip() -> io::Result<()> {
        let token = PreviewToken::generate()?;
        assert!(PreviewToken::parse(&token.to_hex()) == Some(token));
        assert!(PreviewToken::parse("abc").is_none());
        assert!(PreviewToken::parse(&"zz".repeat(TOKEN_LEN)).is_none());
        Ok(())
    }

    fn file(query: &str) -> TokenScope {
        NamedFile::from_query(query).map_or(TokenScope::App, TokenScope::File)
    }

    #[test]
    fn a_token_opens_its_own_file_only() -> io::Result<()> {
        let tokens = PreviewTokens::default();
        let token = tokens.issue(file("path=%2Ftmp%2Fa.png"))?;
        assert!(tokens.opens(token, &file("path=/tmp/a.png&bins=600")));
        assert!(tokens.opens(token, &file("dir=/tmp&path=a.png")));
        assert!(!tokens.opens(token, &file("path=/tmp/b.png")));
        assert!(!tokens.opens(token, &TokenScope::App));
        let app = tokens.issue(TokenScope::App)?;
        assert!(tokens.opens(app, &TokenScope::App));
        assert!(!tokens.opens(app, &file("path=/tmp/a.png")));
        assert!(!tokens.opens(PreviewToken::generate()?, &TokenScope::App));
        let query = format!("path=%2Ftmp%2Fa.png&t={}", token.to_hex());
        assert!(query_token(&query).is_some_and(|t| tokens.opens(t, &file(&query))));
        assert!(query_token("path=%2Ftmp%2Fa.png").is_none());
        Ok(())
    }

    #[test]
    fn a_query_names_one_file() {
        let read = |query| NamedFile::from_query(query);
        assert!(read("path=/tmp/a+b.png").is_ok_and(|f| f.as_str() == "/tmp/a b.png"));
        for two in ["path=/tmp/a&path=/tmp/b", "path=/tmp/a&p%61th=/tmp/b", "path=a&dir=/x&directory=/y"] {
            assert_eq!(read(two), Err(NamedFileError::Ambiguous));
        }
        for none in ["", "t=00", "path=", "path=a.png", "path=a.png&dir=x"] {
            assert_eq!(read(none), Err(NamedFileError::Missing));
        }
    }

    #[test]
    fn asking_again_gives_the_same_token() -> io::Result<()> {
        let tokens = PreviewTokens::default();
        let first = tokens.issue(file("path=/tmp/a.png"))?;
        assert!(tokens.issue(file("path=/tmp/a.png"))? == first);
        assert!(tokens.issue(file("path=/tmp/b.png"))? != first);
        Ok(())
    }

    #[test]
    fn keeps_at_most_max_tokens() -> io::Result<()> {
        let tokens = PreviewTokens::default();
        let first = tokens.issue(TokenScope::App)?;
        for n in 0..MAX_TOKENS {
            tokens.issue(file(&format!("path=/tmp/{n}.png")))?;
        }
        assert!(!tokens.opens(first, &TokenScope::App));
        Ok(())
    }
}
