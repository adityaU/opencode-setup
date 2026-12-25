//! JSON lines exchanged with the Neovim plugin over the job's stdio.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::diff::Hunk;
use crate::ids::{Activity, Direction, SessionId};

/// One line from Neovim: a request id and what to do.
#[derive(Debug, Deserialize)]
pub struct Envelope {
    pub id: u64,
    #[serde(flatten)]
    pub request: Request,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    /// Attach `path` (optionally a line range) to the session's Desktop message box.
    Mention {
        path: String,
        from: Option<u32>,
        to: Option<u32>,
        preview: Option<String>,
    },
    /// Send a prompt to the session.
    Ask { text: String },
    /// Stop the running turn.
    Interrupt,
    /// The cursor left Neovim's edge split in `dir`: `OpenCode` takes the keyboard.
    Navigate { dir: Direction },
    /// The pane Neovim is in should get wider, or else narrower.
    Resize { wider: bool },
    /// Neovim's current location, for the Desktop pill and the agent's default target.
    Focus { file: Option<String>, line: Option<u32> },
    /// The answer to an agent tool request.
    Respond { request: String, result: Value },
    /// Recent sessions for the picker.
    Sessions,
    /// Talk to another session from now on.
    Bind { session: SessionId },
}

/// One line to Neovim.
#[derive(Debug, Serialize)]
#[serde(tag = "ev", rename_all = "snake_case")]
pub enum Event<'a> {
    Reply { id: u64, ok: bool, data: Value },
    Connected { session: Option<&'a SessionId>, server: &'a str, instance: &'a str },
    Status { state: Activity },
    Edited { files: Vec<String> },
    Turn { hunks: Vec<Hunk> },
    Notice { level: Level, message: String },
    /// The agent called an `nvim_*` tool.
    Request { request: &'a str, method: &'a str, args: &'a Value },
    /// `OpenCode` moved the keyboard into Neovim from `from`.
    Enter { from: Direction },
    Error { message: String },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Info,
    Warn,
}

#[cfg(test)]
mod tests {
    use super::{Envelope, Request};
    use crate::ids::Direction;

    #[test]
    fn requests_decode_from_neovim_lines() -> Result<(), serde_json::Error> {
        let line = r#"{"id":3,"op":"mention","path":"src/a.rs","from":4,"to":9}"#;
        let envelope: Envelope = serde_json::from_str(line)?;
        assert_eq!(envelope.id, 3);
        assert!(matches!(envelope.request, Request::Mention { from: Some(4), to: Some(9), .. }));
        let nav: Envelope = serde_json::from_str(r#"{"id":4,"op":"navigate","dir":"h"}"#)?;
        assert!(matches!(nav.request, Request::Navigate { dir: Direction::H }));
        let wider: Envelope = serde_json::from_str(r#"{"id":6,"op":"resize","wider":true}"#)?;
        assert!(matches!(wider.request, Request::Resize { wider: true }));
        assert!(serde_json::from_str::<Envelope>(r#"{"id":5,"op":"bind","session":"nope"}"#).is_err());
        Ok(())
    }
}
