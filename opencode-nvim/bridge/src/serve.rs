//! `oc-nvim serve`: one bridge per Neovim, started as its job. Neovim's requests arrive on
//! stdin; the session's live events and the agent's `nvim_*` tool calls leave on stdout.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Stdout};

use crate::api::{Error, Server};
use crate::complete::Completer;
use crate::diff;
use crate::ids::{Activity, Direction, SessionId};
use crate::protocol::{Envelope, Event, Level, Request};
use crate::rex::{self, Pane};
use crate::session;
use crate::sse::Frames;

const HEARTBEAT: Duration = Duration::from_secs(20);
/// How often the terminal apps in Rex are looked at, for one that opened, closed or changed its session.
const FOLLOW: Duration = Duration::from_secs(1);

const EDIT_TOOLS: [&str; 7] = ["edit", "write", "multiedit", "apply_patch", "patch", "acp_edit_file", "acp_write_file"];

pub struct Options {
    pub pid: u32,
    pub cwd: String,
}

/// Follows the terminal app in Neovim's own Rex tab. Off when Neovim runs in one of `OpenCode`'s
/// terminals, or the user picked a session.
struct Follow {
    pane: Pane,
    /// The block of the app it is linked to.
    app: Option<String>,
    /// What the apps' files said last.
    known: u64,
}

struct Bridge {
    server: Arc<Server>,
    completer: Completer,
    session: Option<SessionId>,
    /// The pty id of the session's terminal tab this Neovim runs in.
    terminal: Option<String>,
    follow: Option<Follow>,
    /// The session's workspace folder: which plugin instance answers its RPCs.
    directory: Option<String>,
    pid: u32,
    instance: String,
    cwd: String,
    out: Stdout,
    /// Tool call id → (tool name, files its input names).
    calls: HashMap<String, (String, Vec<String>)>,
    /// Hunks the turn's edit tools reported, oldest first.
    turn_hunks: Vec<diff::Hunk>,
}

pub async fn run(options: Options) -> Result<(), Error> {
    let server = Arc::new(Server::discover().await?);
    let found = session::discover(&server, options.pid).await;
    let (session, terminal) = found.map_or((None, None), |found| (Some(found.session), found.terminal));
    let mut bridge = Bridge {
        completer: Completer::new(Arc::clone(&server)),
        server,
        session,
        terminal,
        follow: None,
        pid: options.pid,
        directory: None,
        instance: options.pid.to_string(),
        cwd: options.cwd,
        out: tokio::io::stdout(),
        calls: HashMap::new(),
        turn_hunks: Vec::new(),
    };
    if let Some(session) = &bridge.session {
        bridge.directory = bridge.server.directory(session).await;
    } else {
        bridge.follow = Pane::of(options.pid).await.map(|pane| Follow { pane, app: None, known: 0 });
    }
    bridge.announce().await;
    bridge.locate(true).await;

    let mut stdin = BufReader::new(tokio::io::stdin()).lines();
    let mut backoff = Duration::from_millis(500);
    loop {
        let mut stream = match bridge.server.events().await {
            Ok(response) => {
                backoff = Duration::from_millis(500);
                Some(response.bytes_stream())
            }
            Err(err) => {
                bridge.emit(&Event::Error { message: err.to_string() }).await;
                None
            }
        };
        let mut frames = Frames::default();
        let retry = tokio::time::sleep(backoff);
        tokio::pin!(retry);
        // Re-attach now and then: a reloaded server plugin forgets who is attached.
        let mut heartbeat = tokio::time::interval(HEARTBEAT);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        heartbeat.tick().await;
        let mut following = tokio::time::interval(FOLLOW);
        following.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                line = stdin.next_line() => if let Ok(Some(line)) = line {
                    bridge.handle_line(&line).await;
                } else {
                    bridge.detach().await;
                    return Ok(());
                },
                chunk = async {
                    match stream.as_mut() {
                        Some(stream) => stream.next().await,
                        None => std::future::pending().await,
                    }
                } => match chunk {
                    Some(Ok(bytes)) => {
                        for frame in frames.push(&bytes) {
                            bridge.handle_event(&frame).await;
                        }
                    }
                    _ => break,
                },
                () = &mut retry, if stream.is_none() => break,
                _ = heartbeat.tick(), if stream.is_some() => {
                    bridge.attach().await;
                    // Panes also move between tabs
                    bridge.locate(true).await;
                },
                done = bridge.completer.next() => bridge.reply(done.id, done.result).await,
                _ = following.tick(), if bridge.follow.is_some() => bridge.locate(false).await,
            }
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(10));
        bridge.attach().await;
    }
}

impl Bridge {
    async fn emit(&mut self, event: &Event<'_>) {
        let Ok(mut line) = serde_json::to_vec(event) else {
            return;
        };
        line.push(b'\n');
        // A closed stdout means Neovim is gone; stdin's EOF ends the loop.
        let _ = self.out.write_all(&line).await;
        let _ = self.out.flush().await;
    }

    async fn announce(&mut self) {
        let event = Event::Connected {
            session: self.session.as_ref(),
            server: self.server.base(),
            instance: &self.instance,
            tui: self.tui(),
        };
        let Ok(mut line) = serde_json::to_vec(&event) else {
            return;
        };
        line.push(b'\n');
        let _ = self.out.write_all(&line).await;
        let _ = self.out.flush().await;
        self.attach().await;
    }

    /// The Rex block of the terminal app this Neovim is linked to.
    fn tui(&self) -> Option<&str> {
        self.follow.as_ref()?.app.as_deref()
    }

    /// Links to the session of the terminal app in this Rex tab. Rex is only asked when an app's file
    /// changed, or with `force`.
    async fn locate(&mut self, force: bool) {
        let Some(follow) = &mut self.follow else {
            return;
        };
        let apps = rex::apps().await;
        let mut hasher = DefaultHasher::new();
        apps.hash(&mut hasher);
        let known = hasher.finish();
        if known == follow.known && !force {
            return;
        }
        follow.known = known;
        let (app, session, directory) = match follow.pane.beside(apps).await {
            Some(app) => (Some(app.block), app.session, app.directory),
            None => (None, None, None),
        };
        if app == follow.app && session == self.session {
            return;
        }
        self.detach().await;
        if let Some(follow) = &mut self.follow {
            follow.app = app;
        }
        self.directory = match &session {
            Some(session) => self.server.directory(session).await.or(directory),
            None => directory,
        };
        self.session = session;
        self.calls.clear();
        self.turn_hunks.clear();
        self.announce().await;
    }

    async fn call(&self, method: &str, input: &Value) -> Result<Value, Error> {
        self.server.rpc(method, self.directory.as_deref(), input).await
    }

    async fn attach(&mut self) {
        let Some(session) = &self.session else {
            return;
        };
        if self.terminal.is_none() && self.follow.is_none() {
            // OpenCode may list a new terminal only after Neovim has started in it
            self.terminal = session::terminal(&self.server, session, self.pid).await;
        }
        let input = json!({
            "sessionID": session, "instance": self.instance, "cwd": self.cwd, "terminal": self.terminal,
            "tui": self.tui(), "block": self.follow.as_ref().map(|follow| &follow.pane.block),
        });
        if let Err(err) = self.call("attach", &input).await {
            let message = format!("attach failed: {err} (is the opencode-nvim server plugin enabled?)");
            self.emit(&Event::Error { message }).await;
        }
    }

    async fn detach(&mut self) {
        if let Some(session) = &self.session {
            let input = json!({ "sessionID": session, "instance": self.instance });
            let _ = self.call("detach", &input).await;
        }
    }

    async fn handle_line(&mut self, line: &str) {
        let envelope: Envelope = match serde_json::from_str(line) {
            Ok(envelope) => envelope,
            Err(err) => {
                self.emit(&Event::Error { message: format!("bad request: {err}") }).await;
                return;
            }
        };
        let id = envelope.id;
        let result = match envelope.request {
            // Answered when the model has: the bridge goes on meanwhile
            Request::Complete(ask) => {
                if let Some(given_up) = self.completer.start(id, ask) {
                    self.reply(given_up, Err("superseded".to_owned())).await;
                }
                return;
            }
            request => self.dispatch(request).await,
        };
        self.reply(id, result).await;
    }

    async fn reply(&mut self, id: u64, result: Result<Value, String>) {
        let event = match result {
            Ok(data) => Event::Reply { id, ok: true, data },
            Err(message) => Event::Reply { id, ok: false, data: Value::String(message) },
        };
        self.emit(&event).await;
    }

    fn bound(&self) -> Result<&SessionId, String> {
        self.session.as_ref().ok_or_else(|| "no OpenCode session for this Neovim; run :OcSession".to_owned())
    }

    async fn dispatch(&mut self, request: Request) -> Result<Value, String> {
        let text = |err: Error| err.to_string();
        match request {
            Request::Sessions => {
                let sessions = session::recent(&self.server, 30).await;
                Ok(sessions.iter().map(|(id, title)| json!({ "id": id, "title": title })).collect())
            }
            Request::Bind { session } => {
                self.detach().await;
                self.follow = None;
                self.terminal = session::terminal(&self.server, &session, self.pid).await;
                self.directory = self.server.directory(&session).await;
                self.session = Some(session);
                self.announce().await;
                Ok(Value::Null)
            }
            Request::Mention { path, from, to, preview } => {
                // A terminal app has a message box on its home screen too, before there is a session
                let session = match (&self.session, self.tui()) {
                    (None, Some(_)) => "",
                    _ => self.bound()?.as_str(),
                };
                let input = json!({
                    "sessionID": session, "instance": self.instance, "tui": self.tui(),
                    "path": path, "from": from, "to": to, "preview": preview,
                });
                self.call("mention", &input).await.map_err(text)
            }
            Request::Ask { text: prompt } => {
                let session = self.bound()?;
                self.server.prompt(session, &prompt).await.map_err(text)
            }
            Request::Interrupt => {
                let session = self.bound()?;
                self.server.interrupt(session).await.map_err(text)
            }
            Request::Navigate { dir } => {
                let session = self.bound()?;
                let input = json!({ "sessionID": session, "instance": self.instance, "dir": dir });
                self.call("navigate", &input).await.map_err(text)
            }
            Request::Resize { wider } => {
                if let Some(follow) = &self.follow {
                    return Ok(Value::Bool(follow.pane.resize(wider).await));
                }
                let session = self.bound()?;
                let input = json!({ "sessionID": session, "instance": self.instance, "wider": wider });
                self.call("resize", &input).await.map_err(text)
            }
            Request::Focus { file, line } => {
                let session = self.bound()?;
                let input = json!({ "sessionID": session, "instance": self.instance, "file": file, "line": line });
                self.call("focus", &input).await.map_err(text)
            }
            Request::Warm { path } => {
                self.completer.warm(&path);
                Ok(Value::Null)
            }
            Request::Saved { path } => {
                self.completer.saved(path);
                Ok(Value::Null)
            }
            Request::Complete(_) => Err("completions are answered later".to_owned()),
            Request::Locate => {
                self.locate(true).await;
                Ok(Value::Null)
            }
            Request::Respond { request, result } => {
                let input = json!({ "request": request, "result": result });
                self.call("respond", &input).await.map_err(text)
            }
        }
    }

    async fn handle_event(&mut self, frame: &str) {
        let Ok(event) = serde_json::from_str::<Value>(frame) else {
            return;
        };
        let kind = event.get("type").and_then(Value::as_str).unwrap_or_default();
        let data = event.get("data").unwrap_or(&Value::Null);
        let ours = self.session.as_ref().is_some_and(|session| {
            data.get("sessionID").and_then(Value::as_str) == Some(session.as_str())
        });
        if !ours {
            return;
        }
        match kind {
            "rpc.ocnvim.request" => {
                if data.get("instance").and_then(Value::as_str) != Some(self.instance.as_str()) {
                    return;
                }
                let request = data.get("request").and_then(Value::as_str).unwrap_or_default();
                let method = data.get("method").and_then(Value::as_str).unwrap_or_default();
                let args = data.get("args").unwrap_or(&Value::Null);
                let line = Event::Request { request, method, args };
                self.emit(&line).await;
            }
            "rpc.ocnvim.enter" => {
                if data.get("instance").and_then(Value::as_str) != Some(self.instance.as_str()) {
                    return;
                }
                let from = data.get("from").and_then(|from| Direction::deserialize(from).ok());
                self.emit(&Event::Enter { from: from.unwrap_or(Direction::H) }).await;
            }
            "session.execution.started" => {
                self.turn_hunks.clear();
                self.emit(&Event::Status { state: Activity::Busy }).await;
            }
            "permission.replied" | "form.replied" | "form.cancelled" => {
                self.emit(&Event::Status { state: Activity::Busy }).await;
            }
            "permission.asked" => self.waiting("OpenCode needs your permission").await,
            "form.created" => self.waiting("OpenCode asked you a question").await,
            "session.execution.succeeded" => self.turn_ended("OpenCode finished", Level::Info).await,
            "session.execution.failed" => self.turn_ended("OpenCode turn failed", Level::Warn).await,
            "session.execution.interrupted" => self.turn_ended("OpenCode stopped", Level::Info).await,
            "session.tool.input.started" => {
                if let (Some(id), Some(name)) = (
                    data.get("id").and_then(Value::as_str),
                    data.get("name").and_then(Value::as_str),
                ) {
                    self.calls.insert(id.to_owned(), (name.to_owned(), Vec::new()));
                }
                // Covers turns that started before this bridge connected.
                if self.calls.len() == 1 {
                    self.emit(&Event::Status { state: Activity::Busy }).await;
                }
            }
            "session.tool.called" => {
                if let Some(id) = data.get("id").and_then(Value::as_str)
                    && let Some((_, files)) = self.calls.get_mut(id)
                {
                    *files = input_files(data.get("input"));
                }
            }
            "session.tool.success" | "session.tool.failed" => {
                let Some(id) = data.get("id").and_then(Value::as_str) else {
                    return;
                };
                let (name, mut files) = self.calls.remove(id).unwrap_or_default();
                if kind != "session.tool.success" {
                    return;
                }
                // Edit tools report each file's patch in their metadata; that is the turn's
                // review list even where the server's turn diff is empty (no git, or files
                // outside the session's folder).
                let patched = patched_files(data.get("metadata"));
                for (file, unified) in &patched {
                    self.turn_hunks.extend(diff::hunks(file, unified));
                    if !files.iter().any(|known| known == file) {
                        files.push((*file).to_owned());
                    }
                }
                let edited = !patched.is_empty() || EDIT_TOOLS.contains(&name.to_ascii_lowercase().as_str());
                if edited && !files.is_empty() {
                    self.emit(&Event::Edited { files }).await;
                }
            }
            _ => {}
        }
    }

    async fn waiting(&mut self, message: &str) {
        self.emit(&Event::Status { state: Activity::Waiting }).await;
        self.emit(&Event::Notice { level: Level::Warn, message: message.to_owned() }).await;
    }

    async fn turn_ended(&mut self, message: &str, level: Level) {
        self.calls.clear();
        let reported = std::mem::take(&mut self.turn_hunks);
        self.emit(&Event::Status { state: Activity::Idle }).await;
        self.emit(&Event::Notice { level, message: message.to_owned() }).await;
        let Some(session) = &self.session else {
            return;
        };
        // The server's snapshot diff also catches changes made by shell commands; the
        // tools' own patches cover everything it cannot see.
        let listing = self.server.diff(session).await.unwrap_or(Value::Null);
        let mut hunks: Vec<diff::Hunk> = listing
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .flat_map(|file| {
                let path = file.get("file").and_then(Value::as_str).unwrap_or_default();
                let unified = file.get("patch").and_then(Value::as_str).unwrap_or_default();
                diff::hunks(path, unified)
            })
            .collect();
        if hunks.is_empty() {
            hunks = reported;
        }
        hunks.dedup();
        if !hunks.is_empty() {
            self.emit(&Event::Turn { hunks }).await;
        }
    }
}

/// `(file, patch)` pairs from a tool result's `metadata.files`.
fn patched_files(metadata: Option<&Value>) -> Vec<(&str, &str)> {
    metadata
        .and_then(|metadata| metadata.get("files"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| Some((entry.get("file")?.as_str()?, entry.get("patch")?.as_str()?)))
        .collect()
}

/// Files a tool's input names: `filePath`/`path`/`file_path`, or `apply_patch` file headers.
fn input_files(input: Option<&Value>) -> Vec<String> {
    let parsed;
    let input = match input {
        Some(Value::String(raw)) => {
            parsed = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
            &parsed
        }
        Some(value) => value,
        None => return Vec::new(),
    };
    let direct = ["filePath", "path", "file_path", "TargetFile", "file"]
        .iter()
        .find_map(|key| input.get(key).and_then(Value::as_str));
    if let Some(path) = direct {
        return vec![path.to_owned()];
    }
    let patch = ["patchText", "patch", "input"].iter().find_map(|key| input.get(key).and_then(Value::as_str));
    patch
        .into_iter()
        .flat_map(str::lines)
        .filter_map(|line| {
            ["*** Update File: ", "*** Add File: ", "*** Move to: "]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
        })
        .map(|path| path.trim().to_owned())
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{input_files, patched_files};

    #[test]
    fn edit_inputs_name_their_files() {
        assert_eq!(input_files(Some(&json!({"filePath": "/a/b.rs"}))), vec!["/a/b.rs"]);
        let patch = json!({"patchText": "*** Begin Patch\n*** Update File: src/x.ts\n@@\n*** Add File: y.md\n*** End Patch"});
        assert_eq!(input_files(Some(&patch)), vec!["src/x.ts", "y.md"]);
        assert_eq!(input_files(Some(&json!("{\"path\":\"z\"}"))), vec!["z"]);
        assert_eq!(input_files(None), Vec::<String>::new());
    }

    #[test]
    fn tool_results_carry_their_patches() {
        let metadata = json!({"files": [{"file": "/a.txt", "patch": "@@ -1 +1 @@\n-a\n+b\n"}, {"file": "/b"}]});
        assert_eq!(patched_files(Some(&metadata)), vec![("/a.txt", "@@ -1 +1 @@\n-a\n+b\n")]);
        assert_eq!(patched_files(None), Vec::new());
    }
}
