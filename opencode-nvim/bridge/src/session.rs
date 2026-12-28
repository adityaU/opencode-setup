//! Which session this Neovim belongs to: the terminal tab's session when it runs in one.

use std::collections::{HashMap, HashSet};

use futures_util::future::join_all;
use serde_json::Value;
use tokio::process::Command;

use crate::api::Server;
use crate::ids::SessionId;

/// The session a Neovim belongs to, and the terminal tab it runs in when known.
pub struct Found {
    pub session: SessionId,
    pub terminal: Option<String>,
}

/// `OPENCODE_SESSION_ID`, else the session whose terminal tab is an ancestor of `pid`.
pub async fn discover(server: &Server, pid: u32) -> Option<Found> {
    let ancestors = Processes::read().await.ancestors(pid);
    if let Some(session) = std::env::var("OPENCODE_SESSION_ID").ok().as_deref().and_then(SessionId::parse) {
        let terminal = terminal_of(&terminals(server, &session).await, &ancestors);
        return Some(Found { session, terminal });
    }
    if ancestors.is_empty() {
        return None;
    }
    let sessions = recent(server, 100).await;
    let lookups = sessions.iter().map(|(session, _)| terminals(server, session));
    let found = join_all(lookups).await;
    sessions.into_iter().zip(found).find_map(|((session, _), listed)| {
        terminal_of(&listed, &ancestors).map(|terminal| Found { session, terminal: Some(terminal) })
    })
}

/// The pty id of `session`'s terminal tab that `pid` runs in.
pub async fn terminal(server: &Server, session: &SessionId, pid: u32) -> Option<String> {
    terminal_of(&terminals(server, session).await, &Processes::read().await.ancestors(pid))
}

fn terminal_of(listed: &[(String, u32)], ancestors: &HashSet<u32>) -> Option<String> {
    listed.iter().find(|(_, pid)| ancestors.contains(pid)).map(|(id, _)| id.to_owned())
}

/// Recent sessions, newest first, with their titles.
pub async fn recent(server: &Server, limit: u32) -> Vec<(SessionId, String)> {
    let Ok(listing) = server.get(&format!("/api/session?limit={limit}&order=desc")).await else {
        return Vec::new();
    };
    listing
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|session| {
            let id = session.get("id").and_then(Value::as_str).and_then(SessionId::parse)?;
            let title = session.get("title").and_then(Value::as_str).unwrap_or_default();
            Some((id, title.to_owned()))
        })
        .collect()
}

/// The session's terminal tabs as (pty id, shell pid).
async fn terminals(server: &Server, session: &SessionId) -> Vec<(String, u32)> {
    let Ok(listing) = server.get(&format!("/api/experimental/session/{session}/terminal")).await else {
        return Vec::new();
    };
    listing
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|terminal| {
            let id = terminal.get("id").and_then(Value::as_str)?;
            let pid = terminal.get("pid").and_then(Value::as_u64).and_then(|pid| u32::try_from(pid).ok())?;
            Some((id.to_owned(), pid))
        })
        .collect()
}

/// Every running process's parent.
pub struct Processes(HashMap<u32, u32>);

impl Processes {
    pub async fn read() -> Self {
        let Ok(output) = Command::new("ps").args(["-A", "-o", "pid=,ppid="]).output().await else {
            return Self(HashMap::new());
        };
        let parents = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace().map(str::parse::<u32>);
                Some((fields.next()?.ok()?, fields.next()?.ok()?))
            })
            .collect();
        Self(parents)
    }

    /// `pid` and every parent above it; nothing when it isn't running.
    pub fn ancestors(&self, pid: u32) -> HashSet<u32> {
        let mut chain = HashSet::new();
        let mut current = pid;
        while let Some(&parent) = self.0.get(&current) {
            if current <= 1 || !chain.insert(current) {
                break;
            }
            current = parent;
        }
        chain
    }
}
