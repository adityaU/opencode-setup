//! Suggestions while typing: gathers what the model should see, asks it through `OpenCode`, and cleans up its answer.

use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::num::NonZeroU8;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::task::{AbortHandle, JoinSet};

use crate::api::{Error, Server};
use crate::ids::ModelRef;
use crate::index::{self, Lines, Project, Query};

/// Two, so that the answer to what was typed a moment ago can still arrive: often it still fits.
const MAX_RUNNING: usize = 2;
const MAX_OPTIONS: u8 = 5;
/// The line a model puts between two options.
const BETWEEN: &str = "=====";
const MAX_PROJECTS: usize = 4;
const TIMEOUT: Duration = Duration::from_secs(6);
/// How long a model that failed, for example at its usage limit, is left alone.
const REST: Duration = Duration::from_secs(120);

/// Between tries while the server is still loading its models.
const LOADING: Duration = Duration::from_millis(400);
const LOADING_TRIES: usize = 12;

const MAX_BEFORE: usize = 14_000;
const MAX_AFTER: usize = 4_000;
const MAX_EXCERPTS: usize = 8;
const MAX_EXCERPT_BYTES: usize = 14_000;

const RULES: &str = "You are the autocomplete of a code editor. <CURSOR/> marks where the user is typing. \
Predict what they type next. Use the names, signatures and habits of the project's own code, and never make up functions.";

/// What Neovim sends to get a suggestion.
#[derive(Debug, Deserialize)]
pub struct Ask {
    path: PathBuf,
    language: String,
    /// The file from line `first` up to the cursor.
    before: String,
    /// The lines after the cursor.
    after: String,
    first: u32,
    /// The cursor's line is a suggestion's end, so it is complete.
    #[serde(default)]
    complete: bool,
    /// How many different suggestions to ask for, at most.
    options: NonZeroU8,
    #[serde(default)]
    recent: Vec<PathBuf>,
    /// The models to use, in this order: the next one when one fails.
    models: Vec<ModelRef>,
}

/// What is missing at the cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Goal {
    /// Something for an empty line.
    Statement,
    /// The rest of the line.
    Line,
    /// Something in the middle of the line.
    Middle,
    /// What comes after a line that is complete.
    Next,
}

impl Goal {
    fn of(before: &str, after: &str, complete: bool) -> Self {
        let line = current_line(before).trim();
        if !after.split('\n').next().unwrap_or_default().trim().is_empty() {
            Self::Middle
        } else if line.is_empty() {
            Self::Statement
        } else if complete || line.ends_with([';', '{', '}']) {
            Self::Next
        } else {
            Self::Line
        }
    }
}

/// What a model replies when nothing is missing.
const NOTHING: &str = "<END/>";

/// The outcome of one request.
pub struct Done {
    pub id: u64,
    pub result: Result<Value, String>,
    failed: Vec<ModelRef>,
}

struct Running {
    id: u64,
    abort: AbortHandle,
}

pub struct Completer {
    server: Arc<Server>,
    projects: VecDeque<Arc<Project>>,
    tasks: JoinSet<Option<Done>>,
    running: VecDeque<Running>,
    resting: HashMap<ModelRef, Instant>,
}

impl Completer {
    pub fn new(server: Arc<Server>) -> Self {
        Self {
            server,
            projects: VecDeque::new(),
            tasks: JoinSet::new(),
            running: VecDeque::new(),
            resting: HashMap::new(),
        }
    }

    /// The project of `path`; a scan is started if its index is new or old.
    fn project(&mut self, path: &Path) -> Option<Arc<Project>> {
        let root = index::root_of(path)?;
        let project = if let Some(known) = self.projects.iter().find(|project| project.root() == root) {
            Arc::clone(known)
        } else {
            let project = Arc::new(Project::new(root));
            self.projects.push_front(Arc::clone(&project));
            self.projects.truncate(MAX_PROJECTS);
            project
        };
        if project.claim_scan() {
            let project = Arc::clone(&project);
            let near = path.to_path_buf();
            self.tasks.spawn_blocking(move || {
                project.scan(&near);
                None
            });
        }
        Some(project)
    }

    /// Gets the index ready for a file the user opened.
    pub fn warm(&mut self, path: &Path) {
        self.project(path);
        let server = Arc::clone(&self.server);
        self.tasks.spawn(async move {
            // Only so that the server loads its models; a completion reports what goes wrong
            let _ = server.get("/api/model").await;
            None
        });
    }

    /// Reads a file again that was just saved.
    pub fn saved(&mut self, path: PathBuf) {
        if let Some(project) = self.project(&path) {
            self.tasks.spawn_blocking(move || {
                project.refresh(&path);
                None
            });
        }
    }

    /// Starts a request. Returns the ID of the one that was given up for it, if any.
    #[must_use]
    pub fn start(&mut self, id: u64, ask: Ask) -> Option<u64> {
        let given_up = if self.running.len() >= MAX_RUNNING { self.running.pop_front() } else { None };
        if let Some(old) = &given_up {
            old.abort.abort();
        }
        self.resting.retain(|_, since| since.elapsed() < REST);
        let project = self.project(&ask.path);
        let server = Arc::clone(&self.server);
        // If all of them rest, trying is still better than nothing
        let all_rest = ask.models.iter().all(|model| self.resting.contains_key(model));
        let resting: Vec<bool> =
            ask.models.iter().map(|model| !all_rest && self.resting.contains_key(model)).collect();
        let abort = self.tasks.spawn(async move { Some(complete(&server, project, id, ask, &resting).await) });
        self.running.push_back(Running { id, abort });
        given_up.map(|old| old.id)
    }

    /// Waits for the next finished request; pending when there is none.
    pub async fn next(&mut self) -> Done {
        loop {
            match self.tasks.join_next().await {
                Some(Ok(Some(done))) => {
                    self.running.retain(|running| running.id != done.id);
                    self.resting.extend(done.failed.iter().map(|model| (model.clone(), Instant::now())));
                    return done;
                }
                // A scan ended, or a request was given up
                Some(Ok(None) | Err(_)) => {}
                None => std::future::pending().await,
            }
        }
    }
}

async fn complete(server: &Server, project: Option<Arc<Project>>, id: u64, mut ask: Ask, resting: &[bool]) -> Done {
    let mut failed = Vec::new();
    if index::is_secret(&ask.path) {
        return Done { id, result: Err("this file may hold secrets".to_owned()), failed };
    }
    let models = std::mem::take(&mut ask.models);
    let prepared = tokio::task::spawn_blocking(move || {
        let (prompt, used) = prompt(project.as_deref(), &ask);
        (prompt, used, ask)
    });
    let Ok((prompt, used, ask)) = prepared.await else {
        return Done { id, result: Err("could not read the project".to_owned()), failed };
    };
    let mut error = "no model to ask".to_owned();
    for (model, _) in models.into_iter().zip(resting).filter(|(_, rests)| !**rests) {
        let started = Instant::now();
        match tokio::time::timeout(TIMEOUT, generate(server, &model, &prompt)).await {
            Ok(Ok(raw)) => {
                let texts = options(&raw, &ask);
                let took = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let result = Ok(json!({ "texts": texts, "model": model, "ms": took, "used": used }));
                return Done { id, result, failed };
            }
            // This prompt was refused; the model is fine, and the next one isn't asked the same thing
            Ok(Err(Error::Model(message))) if message.starts_with("invalid_prompt") => {
                return Done { id, result: Err(format!("{model}: {message}")), failed };
            }
            Ok(Err(err)) => error = format!("{model}: {err}"),
            Err(_) => error = format!("{model} took too long"),
        }
        failed.push(model);
    }
    Done { id, result: Err(error), failed }
}

async fn generate(server: &Server, model: &ModelRef, prompt: &str) -> Result<String, Error> {
    for _ in 0..LOADING_TRIES {
        match server.generate(model, prompt).await {
            Err(Error::UnknownModel(_)) => tokio::time::sleep(LOADING).await,
            answer => return answer,
        }
    }
    server.generate(model, prompt).await
}

/// The end of `text`, at most `limit` bytes of it.
fn tail(text: &str, limit: usize) -> &str {
    text.get(text.ceil_char_boundary(text.len().saturating_sub(limit))..).unwrap_or_default()
}

fn head(text: &str, limit: usize) -> &str {
    text.get(..text.floor_char_boundary(limit)).unwrap_or_default()
}

/// The prompt, and the project files it quotes. Blocks.
fn prompt(project: Option<&Project>, ask: &Ask) -> (String, Vec<String>) {
    let before = tail(&ask.before, MAX_BEFORE);
    let after = head(&ask.after, MAX_AFTER);
    let count = |text: &str| u32::try_from(text.lines().count()).unwrap_or(u32::MAX);
    let cursor = ask.first.saturating_add(count(&ask.before));
    let shown = Lines { first: cursor.saturating_sub(count(before)), last: cursor.saturating_add(count(after)) };
    let root = project.map(Project::root);
    let relative = |path: &Path| root.and_then(|root| path.strip_prefix(root).ok()).unwrap_or(path).display().to_string();
    let excerpts = project.map_or_else(Vec::new, |project| {
        let query = Query { path: &ask.path, before, after, shown, recent: &ask.recent };
        project.excerpts(&query, MAX_EXCERPTS, MAX_EXCERPT_BYTES)
    });
    let mut prompt = String::with_capacity(before.len() + after.len() + MAX_EXCERPT_BYTES + 2_000);
    prompt.push_str(RULES);
    let mut used = Vec::with_capacity(excerpts.len());
    if !excerpts.is_empty() {
        prompt.push_str("\n\n<project>\n");
        // The best one last, nearest to the code
        for (hit, text) in excerpts.iter().rev() {
            let name = relative(&hit.path);
            // Writing to a string can't fail
            let _ = writeln!(prompt, "<excerpt file=\"{name}\" line=\"{}\">\n{text}</excerpt>", hit.lines.first);
            used.push(name);
        }
        prompt.push_str("</project>");
    }
    let _ = write!(
        prompt,
        "\n\n<file path=\"{}\" language=\"{}\">\n{before}<CURSOR/>{after}\n</file>",
        relative(&ask.path),
        ask.language
    );
    // A model without time to think goes wrong in the middle of a word, so it writes the line from its start
    let line = current_line(before);
    let rest = after.split('\n').next().unwrap_or_default();
    let _ = match Goal::of(before, after, ask.complete) {
        Goal::Statement => {
            write!(prompt, "\n\nReply with only the code for the empty line at the cursor: the next statement, 1 to 5 lines.")
        }
        Goal::Line => write!(
            prompt,
            "\n\nReply with only the completed line. It begins with exactly this:\n{}\n\
             Stop at the end of that line, or go on for up to 4 more lines if they clearly belong to it. \
             Put each statement on a line of its own.",
            line.trim()
        ),
        Goal::Middle => write!(
            prompt,
            "\n\nReply with only this one line, with what is missing at the cursor filled in:\n{}<CURSOR/>{}",
            line.trim_start(),
            rest.trim_end()
        ),
        Goal::Next => write!(
            prompt,
            "\n\nThis line is complete:\n{}\nReply with only the code on the lines after it, 1 to 5 lines, each \
             statement on a line of its own. If nothing is missing between it and the code that follows, reply {NOTHING}.",
            line.trim()
        ),
    };
    prompt.push_str(" No explanation, no code fence.");
    let options = ask.options.get().min(MAX_OPTIONS);
    if options > 1 {
        let _ = write!(
            prompt,
            "\nGive {options} different replies in a row, as the choices of a completion menu: first the one the user \
             most likely wants, then what else they may mean, such as another name, call or value, or more lines. Each \
             one is whole by itself and follows the rules above. Write a line with only {BETWEEN} between two of them."
        );
    }
    (prompt, used)
}

/// What stands on the cursor's line before it.
fn current_line(before: &str) -> &str {
    before.rsplit('\n').next().unwrap_or_default()
}

/// The different things to insert, from the model's answer, the likeliest first.
fn options(raw: &str, ask: &Ask) -> Vec<String> {
    let goal = Goal::of(&ask.before, &ask.after, ask.complete);
    let mut texts: Vec<String> = Vec::with_capacity(usize::from(ask.options.get()));
    let mut part = String::with_capacity(raw.len());
    for line in raw.lines().chain([BETWEEN]) {
        if line.trim() != BETWEEN {
            part.push_str(line);
            part.push('\n');
            continue;
        }
        let text = clean(&part, &ask.before, &ask.after, goal);
        part.clear();
        if !text.trim().is_empty() && !texts.contains(&text) {
            texts.push(text);
        }
    }
    texts
}

/// What to insert, from the model's answer, which has the whole line. Empty if it doesn't fit what was typed.
fn clean(raw: &str, before: &str, after: &str, goal: Goal) -> String {
    // Now and then a model without time to think lets marks of its own format slip in; nothing after them is code
    let raw = ["<|", "</commentary", "</final", "</analysis"].iter().filter_map(|mark| raw.find(mark)).min().map_or(raw, |at| {
        let good = raw.get(..at).unwrap_or_default();
        good.rsplit_once('\n').map_or(good, |(lines, _)| lines)
    });
    // The first line's indentation counts when it is a line of its own
    let fenced = raw.trim_end().trim_start_matches('\n');
    let answer = match fenced.strip_prefix("```").and_then(|rest| rest.split_once('\n')) {
        Some((_, code)) => code.trim_end().strip_suffix("```").unwrap_or(code),
        None => fenced,
    };
    let answer = answer.replace("<CURSOR/>", "");
    if answer.contains(NOTHING) {
        return String::new();
    }
    let typed = current_line(before).trim_start();
    let answer = if goal == Goal::Next { answer.trim_end().trim_start_matches('\n') } else { answer.trim() };
    let next;
    let start = if goal == Goal::Next {
        let after_typed = answer.trim_start().strip_prefix(typed.trim_end()).filter(|rest| rest.starts_with('\n'));
        next = after_typed.map_or_else(|| format!("\n{}{answer}", lost_margin(answer, before)), str::to_owned);
        next.as_str()
    } else if typed.is_empty() {
        answer
    } else if let Some(rest) = answer.strip_prefix(typed) {
        rest
    } else if let Some(rest) = answer.strip_prefix(typed.trim_end()) {
        rest.trim_start_matches([' ', '\t'])
    } else {
        return String::new();
    };
    let mut end = start.trim_end();

    let (rest, below) = after.split_once('\n').unwrap_or((after, ""));
    let rest = rest.trim();
    if !rest.is_empty() {
        end = end.lines().next().unwrap_or_default();
        // The longest end of the text that is the start of what follows, such as a closing bracket
        let overlap = rest.char_indices().map(|(at, c)| at + c.len_utf8()).rev().find(|&size| {
            rest.get(..size).is_some_and(|shared| end.ends_with(shared) && closes_or_all(end, shared, rest))
        });
        if let Some(size) = overlap {
            end = end.get(..end.len() - size).unwrap_or(end);
        }
    }
    // Lines that are there already, below the cursor or as the completed line itself
    let completed = end.lines().next().unwrap_or_default().trim_end();
    let next = below.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default();
    let mut at = 0;
    for line in end.split_inclusive('\n') {
        let again = at > 0 && !typed.is_empty() && line.trim().len() > 8 && line.trim().strip_prefix(typed) == Some(completed);
        let repeated = at > 0 && !next.is_empty() && line.trim() == next;
        if again || repeated && (next.len() > 3 || surplus(end.get(..at + line.len()).unwrap_or(end)) > surplus(end.get(..at).unwrap_or(end))) {
            end = end.get(..at).unwrap_or(end).trim_end();
            break;
        }
        at += line.len();
    }
    indent(end, before)
}

/// Moves the lines after the first to where they belong, as models often start them at the left edge.
fn indent(text: &str, before: &str) -> String {
    let Some((first, more)) = text.split_once('\n') else {
        return text.to_owned();
    };
    let line = current_line(before);
    let typed = line.get(..margin(line)).unwrap_or_default();
    let has = more.lines().filter(|line| !line.trim().is_empty()).map(margin).min().unwrap_or_default();
    let opens = opens_block(first) || (first.trim().is_empty() && opens_block(line));
    // The closing bracket stands where the line that opens it does
    let closes = more.lines().any(|line| margin(line) == has && line.trim_start().starts_with(['}', ')', ']']));
    // Going back out is fine, to where an earlier line stands
    let outer = has > 0 && has < typed.len() && before.lines().any(|line| !line.trim().is_empty() && margin(line) == has);
    let deeper = opens && !closes && has <= typed.len();
    if (has >= typed.len() && !deeper) || (outer && !deeper) {
        return text.to_owned();
    }
    let unit = if deeper { unit(before) } else { "" };
    let mut all = String::with_capacity(text.len() + 64);
    all.push_str(first);
    for line in more.lines() {
        all.push('\n');
        if !line.trim().is_empty() {
            all.push_str(typed);
            all.push_str(unit);
            all.push_str(line.get(has..).unwrap_or_default());
        }
    }
    all
}

fn margin(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

fn opens_block(line: &str) -> bool {
    line.trim_end().ends_with(['{', '(', '[', ':'])
}

/// The indentation that the first line of `answer` lacks when only the lines after it have theirs.
fn lost_margin<'a>(answer: &'a str, before: &str) -> &'a str {
    let Some((first, more)) = answer.split_once('\n') else {
        return "";
    };
    let lines = || more.lines().filter(|line| !line.trim().is_empty());
    let Some(least) = lines().min_by_key(|line| margin(line)).filter(|_| margin(first) == 0) else {
        return "";
    };
    let has = margin(least);
    let closes = lines().any(|line| margin(line) == has && line.trim_start().starts_with(['}', ')', ']']));
    let inner = if opens_block(first) && !closes { unit(before).len() } else { 0 };
    least.get(..has.saturating_sub(inner)).unwrap_or_default()
}

/// One step of indentation, as the file has it.
fn unit(before: &str) -> &'static str {
    if before.lines().any(|line| line.starts_with('\t')) {
        "\t"
    } else if before.lines().any(|line| line.starts_with("  ") && !line.starts_with("   ")) {
        "  "
    } else {
        "    "
    }
}

/// Whether `shared`, at the end of `text`, is there twice: all of the rest of the line, or a bracket too many.
fn closes_or_all(text: &str, shared: &str, rest: &str) -> bool {
    let only_closing = shared.chars().all(|c| ")]}>\"'`;,".contains(c));
    if only_closing { surplus(text) > 0 || !shared.contains([')', ']', '}']) } else { shared == rest }
}

/// How many brackets `text` closes that it didn't open.
fn surplus(text: &str) -> u32 {
    let mut open = 0_u32;
    let mut extra = 0_u32;
    for c in text.chars() {
        match c {
            '(' | '[' | '{' => open += 1,
            ')' | ']' | '}' if open == 0 => extra += 1,
            ')' | ']' | '}' => open -= 1,
            _ => {}
        }
    }
    extra
}

#[cfg(test)]
mod tests {
    use super::{Ask, Goal, clean, head, options, tail};

    fn check(raw: &str, before: &str, after: &str) -> String {
        clean(raw, before, after, Goal::of(before, after, false))
    }

    #[test]
    fn only_what_is_missing_is_left() {
        assert_eq!(check("    let c = a + b;", "    let c = ", ""), "a + b;");
        assert_eq!(check("let c = a + b;", "\tlet c =", ""), " a + b;");
        assert_eq!(check("```rust\nlet c = a + b;\n```", "let c", ""), " = a + b;");
        assert_eq!(check("if a {\n    b();\n}", "if a {", "\nc();"), "\n    b();\n}");
        assert_eq!(check("a();\n    b();", "fn x() {\n    ", "\n}"), "a();\n    b();");
    }

    #[test]
    fn an_answer_to_something_else_is_dropped() {
        assert_eq!(check("Here is the code:", "let c = ", ""), "");
        assert_eq!(check("", "let c = ", ""), "");
        assert_eq!(check("let c = a;\nd();\n</commentary> e", "let c = ", ""), "a;\nd();");
        assert_eq!(check("let c = a + b;\nd();\nlet c = a + b;", "let c = ", ""), "a + b;\nd();");
    }

    #[test]
    fn code_after_the_cursor_is_not_repeated() {
        assert_eq!(check("call(a, b)", "call(", ")"), "a, b");
        assert_eq!(check("call(f(a));", "call(", ");"), "f(a)");
        assert_eq!(check("a();\n}", "fn x() {\n    ", "\n}"), "a();");
        assert_eq!(check("a();\nlet next = 1;\nmore();", "", "\n\nlet next = 1;"), "a();");
        assert_eq!(check("if a {\n        b();\n    }", "fn x() {\n    ", "\n    }\n}"), "if a {\n        b();\n    }");
    }

    #[test]
    fn the_lines_after_a_complete_one_start_on_a_new_line() {
        assert_eq!(check("b();\nc();", "fn x() {\n    a();", "\n}"), "\n    b();\n    c();");
        assert_eq!(check("    b();", "fn x() {\n    a();", "\n}"), "\n    b();");
        assert_eq!(check("a();\n    b();", "fn x() {\n    a();", "\n}"), "\n    b();");
        assert_eq!(check("b();", "    if a {", "\n    }"), "\n        b();");
        assert_eq!(check("b();\n    c();", "fn x() {\n    a();", "\n}"), "\n    b();\n    c();");
        assert_eq!(check("if b {\n        c();\n    }", "fn x() {\n    a();", "\n}"), "\n    if b {\n        c();\n    }");
        assert_eq!(check("if b:\n    c()", "def x():\n    a();", ""), "\n    if b:\n        c()");
        assert_eq!(check("    b();\n    c();\n}", "fn x() {\n    a();", "\n}"), "\n    b();\n    c();");
        assert_eq!(check("<END/>", "    a();", "\n}"), "");
    }

    #[test]
    fn lines_are_moved_to_their_indentation() {
        assert_eq!(check("let a = 1;\n let b = 2;", "    let a =", ""), " 1;\n    let b = 2;");
        assert_eq!(check("let a = if b {\n    1\n} else {\n    2\n};", "    let a =", ""), " if b {\n        1\n    } else {\n        2\n    };");
        assert_eq!(check("a = 1\n    def y():", "class A:\n    def x():\n        a =", ""), " 1\n    def y():");
        assert_eq!(check("a()\nb()", "def x():\n\ta", ""), "()\n\tb()");
    }

    #[test]
    fn options_are_told_apart() -> Result<(), serde_json::Error> {
        let ask: Ask = serde_json::from_value(serde_json::json!({
            "path": "/a.rs", "language": "rust", "before": "let c = ", "after": "", "first": 1, "options": 3, "models": []
        }))?;
        assert_eq!(options("let c = a;\n=====\nlet c = b;\nd();\n=====\nlet c = a;\n", &ask), ["a;", "b;\nd();"]);
        assert_eq!(options("let c = a;", &ask), ["a;"]);
        assert!(options("", &ask).is_empty());
        Ok(())
    }

    #[test]
    fn long_text_is_cut_between_letters() {
        assert_eq!(tail("aéb", 2), "b");
        assert_eq!(head("aéb", 2), "a");
        assert_eq!(tail("ab", 9), "ab");
    }
}
