//! `/_inline-ui/outline?session=<id>`: a session as a list of turns, each with the files it
//! changed and what failed. The Tool UI plugin draws its end-of-turn summary and its jump list from
//! this. A long session's messages run to tens of megabytes, more than Web's 64 MB plugin heap can
//! read, so they are read here and only the outline is sent.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt::{self, Write as _};
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::config::ProxyConfig;
use crate::upstream::{self, UpstreamError};

const PAGE: usize = 200;
/// Pages read at most: 40 000 messages.
const MAX_PAGES: usize = 200;
const MAX_SESSIONS: usize = 12;
const MAX_TEXT_CHARS: usize = 200;
const MAX_FAILURES: usize = 20;
const MAX_CHANGE_MESSAGES: usize = 24;

/// A session id as it may go into an upstream path.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct SessionId(Box<str>);

impl SessionId {
    pub fn parse(raw: &str) -> Option<Self> {
        let tail = raw.strip_prefix("ses_")?;
        let ok = !tail.is_empty() && tail.len() <= 64 && tail.bytes().all(|b| b.is_ascii_alphanumeric());
        ok.then(|| Self(raw.into()))
    }

    pub fn from_query(query: &str) -> Option<Self> {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == "session")
            .and_then(|(_, value)| Self::parse(&value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug)]
pub enum OutlineError {
    Upstream(UpstreamError),
    Unreadable(serde_json::Error),
}

impl fmt::Display for OutlineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Upstream(err) => err.fmt(f),
            Self::Unreadable(err) => write!(f, "unreadable messages: {err}"),
        }
    }
}

impl std::error::Error for OutlineError {}

impl From<UpstreamError> for OutlineError {
    fn from(err: UpstreamError) -> Self {
        Self::Upstream(err)
    }
}

impl From<serde_json::Error> for OutlineError {
    fn from(err: serde_json::Error) -> Self {
        Self::Unreadable(err)
    }
}

// ── The messages, as far as the outline reads them ──

#[derive(Deserialize)]
struct Page<'a> {
    #[serde(borrow)]
    data: Vec<Message<'a>>,
    cursor: Option<Cursor>,
}

#[derive(Deserialize)]
struct Cursor {
    next: Option<String>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(rename = "type", borrow, default)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    outcome: Option<Cow<'a, str>>,
    #[serde(default)]
    time: Times,
    #[serde(borrow, default)]
    content: Vec<Part<'a>>,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct Times {
    created: Option<f64>,
    completed: Option<f64>,
}

#[derive(Deserialize)]
struct Part<'a> {
    #[serde(rename = "type", borrow, default)]
    kind: Cow<'a, str>,
    #[serde(borrow, default)]
    name: Cow<'a, str>,
    #[serde(borrow)]
    state: Option<State<'a>>,
}

#[derive(Deserialize)]
struct State<'a> {
    #[serde(borrow, default)]
    status: Cow<'a, str>,
    #[serde(borrow)]
    input: Option<&'a RawValue>,
    #[serde(borrow)]
    metadata: Option<&'a RawValue>,
}

#[derive(Deserialize, Default)]
struct Metadata<'a> {
    exit: Option<i64>,
    #[serde(borrow, default)]
    files: Vec<PatchedFile<'a>>,
    #[serde(borrow, default, rename = "toolCalls")]
    calls: Vec<ScriptCall<'a>>,
}

#[derive(Deserialize)]
struct PatchedFile<'a> {
    #[serde(borrow)]
    file: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "diff")]
    patch: Option<Cow<'a, str>>,
}

/// A call a Code Mode script made.
#[derive(Deserialize)]
struct ScriptCall<'a> {
    #[serde(borrow, default)]
    tool: Cow<'a, str>,
    #[serde(borrow, default)]
    status: Cow<'a, str>,
    #[serde(borrow)]
    input: Option<&'a RawValue>,
}

/// The parts of an edit, write, patch or shell call's input that say what it did.
#[derive(Deserialize, Default)]
struct Input<'a> {
    #[serde(borrow, alias = "filePath", alias = "file_path", alias = "Path", alias = "TargetFile")]
    path: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "old_string", alias = "Target")]
    #[serde(rename = "oldString")]
    old: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "new_string", alias = "Replacement")]
    #[serde(rename = "newString")]
    new: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "Content")]
    content: Option<Cow<'a, str>>,
    #[serde(borrow, rename = "patchText", alias = "patch")]
    patch: Option<Cow<'a, str>>,
    #[serde(borrow, default, alias = "Edits")]
    edits: Vec<EditPair<'a>>,
    #[serde(borrow, alias = "CommandLine", alias = "cmd")]
    command: Option<Cow<'a, str>>,
    #[serde(borrow, alias = "toolSummary")]
    description: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct EditPair<'a> {
    #[serde(borrow, rename = "oldString", alias = "old_string", alias = "Target")]
    old: Option<Cow<'a, str>>,
    #[serde(borrow, rename = "newString", alias = "new_string", alias = "Replacement")]
    new: Option<Cow<'a, str>>,
}

/// What a tool does, by its name across providers.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ToolKind {
    Edit,
    Write,
    Shell,
    Other,
}

impl ToolKind {
    fn of(name: &str) -> Self {
        let name = name.rsplit(['.', ':']).next().unwrap_or(name);
        let name = name.strip_prefix("acp_").or_else(|| name.strip_prefix("oc_")).unwrap_or(name);
        match name {
            "edit" | "edit_file" | "patch" | "apply_patch" | "multi_edit" | "multiedit" | "replace_file_content"
            | "multi_replace_file_content" | "notebookedit" | "notebook_edit" => Self::Edit,
            "write" | "write_file" | "write_to_file" => Self::Write,
            "shell" | "bash" | "run_command" | "execute_command" | "exec_command" => Self::Shell,
            _ => Self::Other,
        }
    }
}

// ── What is kept of each message ──

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Serialize)]
struct Lines {
    add: u32,
    del: u32,
}

impl Lines {
    fn of_patch(patch: &str) -> Self {
        patch.lines().fold(Self::default(), |n, line| match line.as_bytes() {
            [b'+', b'+', b'+', ..] | [b'-', b'-', b'-', ..] => n,
            [b'+', ..] => Self { add: n.add.saturating_add(1), ..n },
            [b'-', ..] => Self { del: n.del.saturating_add(1), ..n },
            _ => n,
        })
    }

    fn of_pair(old: Option<&str>, new: Option<&str>) -> Self {
        let count = |text: Option<&str>| {
            text.filter(|t| !t.is_empty()).map_or(0, |t| u32::try_from(t.lines().count()).unwrap_or(u32::MAX))
        };
        Self { add: count(new), del: count(old) }
    }

    fn plus(self, other: Self) -> Self {
        Self { add: self.add.saturating_add(other.add), del: self.del.saturating_add(other.del) }
    }
}

struct FileChange {
    path: Box<str>,
    lines: Lines,
}

#[derive(Default)]
struct Work {
    files: Vec<FileChange>,
    failures: Vec<Box<str>>,
    commands: u32,
}

enum Fact {
    User { text: Box<str>, at: u64 },
    Reply { work: Work, end: Option<u64> },
    Idle { at: u64, ok: bool },
    Compacted,
    Other,
}

struct Entry {
    id: Box<str>,
    fact: Fact,
    /// Nothing about it can change any more.
    settled: bool,
}

fn millis(time: Option<f64>) -> Option<u64> {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // a float to integer cast saturates
    time.map(|t| t as u64)
}

/// Files in temporary folders are scratch work, not changes to show.
fn is_scratch(path: &str) -> bool {
    ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"].iter().any(|dir| path.starts_with(dir))
}

fn clip(text: &str) -> Box<str> {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(MAX_TEXT_CHARS) {
        Some((at, _)) => format!("{}…", line.get(..at).unwrap_or(&line)).into(),
        None => line.into(),
    }
}

/// A widget reply is sent as "The user made the following comment regarding X: Y": just Y.
fn prompt_text(text: &str) -> &str {
    text.strip_prefix("The user made the following comment regarding ")
        .and_then(|rest| rest.split_once(": "))
        .map_or(text, |(_, said)| said)
}

impl Work {
    fn change(&mut self, path: &str, lines: Lines) {
        if path.is_empty() || is_scratch(path) {
            return;
        }
        if let Some(known) = self.files.iter_mut().find(|f| *f.path == *path) {
            known.lines = known.lines.plus(lines);
        } else {
            self.files.push(FileChange { path: path.into(), lines });
        }
    }

    fn change_from_input(&mut self, kind: ToolKind, input: &Input<'_>) {
        if kind == ToolKind::Write {
            if let Some(path) = &input.path {
                self.change(path, Lines::of_pair(None, input.content.as_deref()));
            }
            return;
        }
        if let Some(patch) = &input.patch {
            self.change_from_patch_text(patch);
            return;
        }
        let Some(path) = &input.path else { return };
        let pairs = input.edits.iter().map(|e| Lines::of_pair(e.old.as_deref(), e.new.as_deref()));
        let lines = pairs.fold(Lines::of_pair(input.old.as_deref(), input.new.as_deref()), Lines::plus);
        self.change(path, lines);
    }

    /// `*** Update File: <path>` sections, each with its own lines.
    fn change_from_patch_text(&mut self, patch: &str) {
        let header = |line: &str| {
            ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
                .iter()
                .find_map(|h| line.strip_prefix(h).map(|p| p.trim().to_owned()))
        };
        let mut current: Option<(String, Lines)> = None;
        for line in patch.lines() {
            if let Some(path) = header(line) {
                if let Some((done, lines)) = current.replace((path, Lines::default())) {
                    self.change(&done, lines);
                }
            } else if let Some((_, lines)) = &mut current {
                *lines = lines.plus(Lines::of_patch(line));
            }
        }
        if let Some((done, lines)) = current {
            self.change(&done, lines);
        }
    }

    fn read_tool(&mut self, name: &str, state: &State<'_>) {
        let kind = ToolKind::of(name);
        let failed = state.status == "error";
        let settled = failed || state.status == "completed";
        if kind == ToolKind::Shell {
            self.commands = self.commands.saturating_add(1);
        }
        // Most calls (reads, searches) that worked have nothing to say here: skip their metadata
        let script = name.ends_with("execute");
        if !settled || (kind == ToolKind::Other && !failed && !script) {
            return;
        }
        let meta: Metadata<'_> = state.metadata.and_then(|m| serde_json::from_str(m.get()).ok()).unwrap_or_default();
        let input: Input<'_> = state.input.and_then(|i| serde_json::from_str(i.get()).ok()).unwrap_or_default();
        if failed || (kind == ToolKind::Shell && meta.exit.is_some_and(|code| code != 0)) {
            if self.failures.len() < MAX_FAILURES {
                let what = input.description.as_deref().or(input.command.as_deref()).or(input.path.as_deref());
                self.failures.push(what.map_or_else(|| clip(name), clip));
            }
            return;
        }
        if matches!(kind, ToolKind::Edit | ToolKind::Write) {
            let patched = meta.files.iter().filter_map(|f| Some((f.file.as_deref()?, f.patch.as_deref()?)));
            let mut any = false;
            for (path, patch) in patched {
                any = true;
                self.change(path, Lines::of_patch(patch));
            }
            if !any {
                self.change_from_input(kind, &input);
            }
        }
        for call in meta.calls.iter().filter(|_| script) {
            let kind = ToolKind::of(&call.tool);
            if matches!(kind, ToolKind::Edit | ToolKind::Write)
                && call.status != "error"
                && let Some(input) = call.input.and_then(|i| serde_json::from_str::<Input<'_>>(i.get()).ok())
            {
                self.change_from_input(kind, &input);
            }
        }
    }
}

impl Entry {
    fn read(message: &Message<'_>) -> Self {
        let at = millis(message.time.created).unwrap_or_default();
        let end = millis(message.time.completed);
        let (fact, settled) = match message.kind.as_ref() {
            "user" => (Fact::User { text: clip(prompt_text(message.text.as_deref().unwrap_or_default())), at }, true),
            "assistant" => {
                let mut work = Work::default();
                for part in message.content.iter().filter(|p| p.kind == "tool") {
                    if let Some(state) = &part.state {
                        work.read_tool(&part.name, state);
                    }
                }
                (Fact::Reply { work, end }, end.is_some())
            }
            "idle" => (Fact::Idle { at, ok: message.outcome.as_deref() == Some("succeeded") }, true),
            "compaction" => (Fact::Compacted, true),
            _ => (Fact::Other, true),
        };
        Self { id: message.id.as_ref().into(), fact, settled }
    }
}

// ── The outline ──

#[derive(Serialize)]
struct File<'a> {
    path: &'a str,
    #[serde(flatten)]
    lines: Lines,
    /// The messages that changed it, oldest first.
    msgs: Vec<&'a str>,
}

#[derive(Serialize)]
struct Failure<'a> {
    what: &'a str,
    msg: &'a str,
}

#[derive(Serialize)]
pub struct Turn<'a> {
    /// The prompt's message.
    id: &'a str,
    text: &'a str,
    at: u64,
    /// When its last reply finished.
    end: Option<u64>,
    /// The message the app hangs the turn's footer on: the first reply, or the first one since the
    /// session was last compacted.
    foot: Option<&'a str>,
    /// The run is over.
    done: bool,
    /// It ended without an error or an interruption.
    ok: bool,
    commands: u32,
    files: Vec<File<'a>>,
    failures: Vec<Failure<'a>>,
}

impl Turn<'_> {
    /// Its result in a few words: "Finished in 4 min · 3 files changed · 1 failed".
    pub fn headline(&self) -> String {
        let mut out = String::from(if self.ok { "Finished" } else { "Stopped" });
        let minutes = self.end.map(|end| end.saturating_sub(self.at) / 60_000).filter(|m| *m > 0);
        if let Some(minutes) = minutes {
            let _ = write!(out, " in {minutes} min");
        }
        match self.files.len() {
            0 => {}
            1 => out.push_str(" · 1 file changed"),
            n => {
                let _ = write!(out, " · {n} files changed");
            }
        }
        if !self.failures.is_empty() {
            let _ = write!(out, " · {} failed", self.failures.len());
        }
        out
    }
}

#[derive(Serialize)]
pub struct Outline<'a> {
    pub turns: Vec<Turn<'a>>,
}

impl<'a> Outline<'a> {
    fn new(entries: &'a [Arc<Entry>]) -> Self {
        let mut turns: Vec<Turn<'a>> = Vec::new();
        for Entry { id, fact, .. } in entries.iter().map(Arc::as_ref) {
            if let Fact::User { text, at } = fact {
                turns.push(Turn {
                    id,
                    text,
                    at: *at,
                    end: None,
                    foot: None,
                    done: false,
                    ok: true,
                    commands: 0,
                    files: Vec::new(),
                    failures: Vec::new(),
                });
                continue;
            }
            let Some(turn) = turns.last_mut() else { continue };
            match fact {
                Fact::Reply { work, end } => {
                    turn.foot.get_or_insert(id);
                    turn.end = *end;
                    turn.done = false;
                    turn.commands = turn.commands.saturating_add(work.commands);
                    for change in &work.files {
                        if let Some(known) = turn.files.iter_mut().find(|f| f.path == &*change.path) {
                            known.lines = known.lines.plus(change.lines);
                            if known.msgs.len() < MAX_CHANGE_MESSAGES {
                                known.msgs.push(id);
                            }
                        } else {
                            turn.files.push(File { path: &change.path, lines: change.lines, msgs: vec![&**id] });
                        }
                    }
                    turn.failures.extend(work.failures.iter().map(|what| Failure { what, msg: id }));
                    turn.failures.truncate(MAX_FAILURES);
                }
                Fact::Idle { at, ok } => {
                    turn.done = true;
                    turn.ok = *ok;
                    turn.end = turn.end.or(Some(*at));
                }
                Fact::Compacted => turn.foot = None,
                Fact::User { .. } | Fact::Other => {}
            }
        }
        // A prompt sent into a running turn ends the one before it
        if let Some((_, earlier)) = turns.split_last_mut() {
            for turn in earlier {
                turn.done = true;
            }
        }
        Self { turns }
    }
}

/// A session's messages, oldest first. A later read shares the ones that were already known.
type Entries = Arc<[Arc<Entry>]>;

/// The messages read so far, by session.
#[derive(Default)]
pub struct Outlines {
    sessions: Mutex<HashMap<SessionId, Entries>>,
}

pub struct SessionOutline(Entries);

impl SessionOutline {
    pub fn outline(&self) -> Outline<'_> {
        Outline::new(&self.0)
    }
}

impl Outlines {
    /// Reads the session's messages from the newest back to one already known.
    pub async fn read(&self, config: &ProxyConfig, session: &SessionId) -> Result<SessionOutline, OutlineError> {
        let known = self.lock().get(session).map(Arc::clone);
        let known_at: HashMap<&str, usize> = known
            .iter()
            .flat_map(|entries| entries.iter().enumerate())
            .filter(|(_, e)| e.settled)
            .map(|(i, e)| (&*e.id, i))
            .collect();

        let mut fresh: Vec<Arc<Entry>> = Vec::new();
        let mut keep = 0;
        let mut cursor: Option<String> = None;
        'pages: for _ in 0..MAX_PAGES {
            let base = format!("/api/session/{}/message?limit={PAGE}", session.as_str());
            let path = match &cursor {
                Some(next) => {
                    let next: String = url::form_urlencoded::byte_serialize(next.as_bytes()).collect();
                    format!("{base}&cursor={next}")
                }
                None => format!("{base}&order=desc"),
            };
            let bytes = upstream::get_json(config, &path).await?;
            let page: Page<'_> = serde_json::from_slice(&bytes)?;
            for message in &page.data {
                if let Some(at) = known_at.get(message.id.as_ref()) {
                    keep = at.saturating_add(1);
                    break 'pages;
                }
                fresh.push(Arc::new(Entry::read(message)));
            }
            let last = page.data.is_empty();
            match page.cursor.and_then(|c| c.next) {
                Some(next) if !last => cursor = Some(next),
                _ => break,
            }
        }

        let entries: Entries = match (&known, fresh.is_empty()) {
            (Some(known), true) if known.len() == keep => Arc::clone(known),
            (known, _) => {
                let before = known.as_deref().and_then(|k| k.get(..keep)).unwrap_or_default();
                before.iter().map(Arc::clone).chain(fresh.into_iter().rev()).collect()
            }
        };
        let mut sessions = self.lock();
        if sessions.len() >= MAX_SESSIONS && !sessions.contains_key(session) {
            sessions.clear();
        }
        sessions.insert(SessionId(session.0.as_ref().into()), Arc::clone(&entries));
        drop(sessions);
        Ok(SessionOutline(entries))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<SessionId, Entries>> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries(page: &str) -> Result<Vec<Arc<Entry>>, serde_json::Error> {
        let page: Page<'_> = serde_json::from_str(page)?;
        Ok(page.data.iter().map(|m| Arc::new(Entry::read(m))).collect())
    }

    #[test]
    fn a_turn_lists_its_changes_and_failures() -> Result<(), serde_json::Error> {
        let read = entries(
            r#"{"data":[
            {"id":"msg_1","type":"user","text":"fix  it\nplease","time":{"created":1000}},
            {"id":"msg_2","type":"assistant","time":{"created":2000,"completed":3000},"content":[
                {"type":"reasoning","text":"hm"},
                {"type":"tool","name":"edit","state":{"status":"completed","input":{"path":"/p/a.ts"},"metadata":{"files":[{"file":"/p/a.ts","patch":"--- a\n+++ b\n@@\n-x\n+y\n+z"}]}}},
                {"type":"tool","name":"shell","state":{"status":"completed","input":{"command":"npm test"},"metadata":{"exit":1}}},
                {"type":"tool","name":"write","state":{"status":"completed","input":{"path":"/tmp/x","content":"a"}}}]},
            {"id":"msg_3","type":"assistant","time":{"created":3000,"completed":124000},"content":[
                {"type":"tool","name":"execute","state":{"status":"completed","input":{"code":"x"},"metadata":{"toolCalls":[
                    {"tool":"edit","status":"completed","input":{"path":"/p/a.ts","oldString":"q","newString":"r"}},
                    {"tool":"read","status":"completed","input":{"path":"/p/b.ts"}}]}}},
                {"type":"tool","name":"acp_edit_file","state":{"status":"error","input":{"Path":"/p/c.ts","Edits":[]}}}]},
            {"id":"msg_4","type":"idle","outcome":"succeeded","time":{"created":124001}}]}"#,
        )?;
        let outline = Outline::new(&read);
        let [turn] = outline.turns.as_slice() else {
            return Err(serde::de::Error::custom("one turn expected"));
        };
        assert_eq!((turn.id, turn.text, turn.foot), ("msg_1", "fix it please", Some("msg_2")));
        assert!(turn.done && turn.ok);
        let files: Vec<_> = turn.files.iter().map(|f| (f.path, f.lines, f.msgs.as_slice())).collect();
        assert_eq!(files, [("/p/a.ts", Lines { add: 3, del: 2 }, ["msg_2", "msg_3"].as_slice())]);
        let failures: Vec<_> = turn.failures.iter().map(|f| (f.what, f.msg)).collect();
        assert_eq!(failures, [("npm test", "msg_2"), ("/p/c.ts", "msg_3")]);
        assert_eq!(turn.headline(), "Finished in 2 min · 1 file changed · 2 failed");
        Ok(())
    }

    #[test]
    fn patch_text_counts_each_file() {
        let mut work = Work::default();
        work.change_from_patch_text("*** Begin Patch\n*** Update File: /p/a\n@@\n-1\n+2\n*** Add File: /p/b\n+1\n+2\n*** End Patch");
        let files: Vec<_> = work.files.iter().map(|f| (&*f.path, f.lines)).collect();
        assert_eq!(files, [("/p/a", Lines { add: 1, del: 1 }), ("/p/b", Lines { add: 2, del: 0 })]);
    }

    #[test]
    fn widget_replies_read_as_what_was_said() {
        assert_eq!(prompt_text("The user made the following comment regarding Push: Push"), "Push");
        assert_eq!(prompt_text("hello: there"), "hello: there");
    }

    #[test]
    fn session_ids_are_checked() {
        assert!(SessionId::parse("ses_d60864991ffdy5m5").is_some());
        for bad in ["ses_", "ses_a/b", "ses_a?x", "msg_1", "ses_../x"] {
            assert!(SessionId::parse(bad).is_none(), "{bad}");
        }
    }
}
