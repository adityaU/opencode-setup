//! Short-lived tokens for the preview routes. The Web app loads previews from a page that isn't
//! this proxy's (another server's Web, or a phone), so it can't rely on loopback trust or on the
//! browser sending the app's credentials. A client the upstream server accepts asks for a token
//! once (`/_inline-ui/preview-token`) and puts it in the preview URLs (`t=`), which also lets
//! media and embedded views that take only a URL load them.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, Read as _};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// How long a token is good for. The Web plugins ask again well before it runs out.
pub const TOKEN_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// Tokens kept at once; past this the ones closest to running out go first.
const MAX_TOKENS: usize = 256;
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
        for (byte, pair) in bytes.iter_mut().zip(raw.chunks_exact(2)) {
            let [hi, lo] = pair else { return None };
            *byte = (hex_digit(*hi)? << 4) | hex_digit(*lo)?;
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

/// The tokens handed out, each with when it runs out.
#[derive(Default)]
pub struct PreviewTokens {
    issued: Mutex<HashMap<PreviewToken, Instant>>,
}

impl PreviewTokens {
    pub fn issue(&self) -> io::Result<PreviewToken> {
        let token = PreviewToken::generate()?;
        let now = Instant::now();
        let mut issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        issued.retain(|_, until| *until > now);
        while issued.len() >= MAX_TOKENS {
            let Some(soonest) = issued.iter().min_by_key(|(_, until)| **until).map(|(t, _)| *t) else {
                break;
            };
            issued.remove(&soonest);
        }
        issued.insert(token, now + TOKEN_TTL);
        Ok(token)
    }

    pub fn is_valid(&self, token: PreviewToken) -> bool {
        let issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        issued.get(&token).is_some_and(|until| *until > Instant::now())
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

    #[test]
    fn issued_tokens_check_out() -> io::Result<()> {
        let tokens = PreviewTokens::default();
        let token = tokens.issue()?;
        assert!(tokens.is_valid(token));
        assert!(!tokens.is_valid(PreviewToken::generate()?));
        let query = format!("path=%2Ftmp%2Fa.png&t={}", token.to_hex());
        assert!(query_token(&query).is_some_and(|t| tokens.is_valid(t)));
        assert!(query_token("path=%2Ftmp%2Fa.png").is_none());
        Ok(())
    }

    #[test]
    fn keeps_at_most_max_tokens() -> io::Result<()> {
        let tokens = PreviewTokens::default();
        let first = tokens.issue()?;
        for _ in 0..MAX_TOKENS {
            tokens.issue()?;
        }
        assert!(!tokens.is_valid(first));
        Ok(())
    }
}
