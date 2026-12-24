//! Validated identifiers and small closed sets shared by every module.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};

/// An `OpenCode` session id (`ses_…`), checked once where it enters the bridge.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct SessionId(String);

impl SessionId {
    pub fn parse(raw: &str) -> Option<Self> {
        let rest = raw.strip_prefix("ses_")?;
        let valid = !rest.is_empty()
            && rest.len() <= 64
            && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        valid.then(|| Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SessionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SessionId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = std::borrow::Cow::<'de, str>::deserialize(deserializer)?;
        Self::parse(&raw).ok_or_else(|| serde::de::Error::custom("expected a ses_… session id"))
    }
}

/// A `Ctrl-h/j/k/l` move between Neovim splits and `OpenCode` panes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    H,
    J,
    K,
    L,
}

/// What the session is doing, as the statusline shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Activity {
    Idle,
    Busy,
    Waiting,
}

#[cfg(test)]
mod tests {
    use super::SessionId;

    #[test]
    fn session_ids_are_checked_once() {
        assert!(SessionId::parse("ses_d60864991ffdy5m5dG3SkK2qEb").is_some());
        assert!(SessionId::parse("ses_").is_none());
        assert!(SessionId::parse("msg_abc").is_none());
        assert!(SessionId::parse("ses_../etc").is_none());
    }
}
