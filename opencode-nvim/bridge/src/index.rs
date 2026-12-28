//! A search index of a project's source, for the excerpts a completion gets to see besides its own file.
//!
//! None of the subscriptions offers embeddings, so this ranks by names instead (BM25): code near the
//! cursor uses names that are defined or used elsewhere, and those places are the ones worth showing.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, Instant, SystemTime};

use ignore::WalkBuilder;

const MAX_FILES: usize = 6000;
/// Also counts what the walk skips, so that a huge folder ends too.
const MAX_ENTRIES: usize = 60_000;
const MAX_BYTES: u64 = 200_000;
/// How long a scan stays good; saved files are read again at once.
const FRESH: Duration = Duration::from_secs(60);

const CHUNK_MIN: usize = 15;
const CHUNK_MAX: usize = 45;
const PER_FILE: usize = 3;

const ROOT_MARKS: [&str; 8] =
    [".git", "Cargo.toml", "package.json", "pyproject.toml", "go.mod", "mix.exs", "platformio.ini", "Makefile"];

/// Words after which a name is being defined.
const DEFINING: [&str; 17] = [
    "fn", "struct", "enum", "trait", "type", "class", "def", "function", "const", "interface", "func", "module",
    "defmodule", "defp", "static", "macro_rules", "namespace",
];

/// Whether a file may hold passwords or keys. Such files are never read or sent.
pub fn is_secret(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return true;
    };
    let name = name.to_ascii_lowercase();
    let extension = Path::new(&name).extension().and_then(|extension| extension.to_str()).unwrap_or_default();
    name.starts_with(".env")
        || name.starts_with("id_")
        || ["secret", "credential", "creds", "password", ".private."].iter().any(|word| name.contains(word))
        || ["pem", "key", "p12", "pfx", "kdbx", "env", "keystore"].contains(&extension)
        || [".netrc", ".npmrc", ".pypirc", ".pgpass"].contains(&name.as_str())
}

/// Files that only add noise.
fn is_noise(path: &Path) -> bool {
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or_default();
    name.contains(".min.")
        || name.contains("-lock.")
        || ["lock", "log", "csv", "svg", "map", "jsonl", "sum", "patch", "diff", "ipynb", "gcode", "stl", "step"]
            .contains(&extension)
}

/// The folder of the project `path` is in: the repository, else the nearest one with a manifest.
pub fn root_of(path: &Path) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let above = || path.ancestors().skip(1).take_while(|dir| Some(*dir) != home.as_deref() && dir.parent().is_some());
    let repository = above().find(|dir| dir.join(".git").exists());
    let marked = || above().find(|dir| ROOT_MARKS.iter().any(|mark| dir.join(mark).exists()));
    repository.or_else(marked).or_else(|| above().next()).map(Path::to_path_buf)
}

/// A name, whatever its case: the hash of its lowercase letters.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct Token(u64);

impl Token {
    fn of(word: &str) -> Self {
        // FNV-1a
        let hash = word.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte.to_ascii_lowercase())).wrapping_mul(0x0100_0000_01b3)
        });
        Self(hash)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    /// The name where it is defined.
    Defined,
    Used,
    /// A word inside a longer name, such as `file` in `open_file`.
    Part,
}

/// Goes through the names in a line of code.
fn names(line: &str, mut each: impl FnMut(Token, Role)) {
    let mut previous = "";
    for word in line.split(|c: char| !c.is_alphanumeric() && c != '_').filter(|word| !word.is_empty()) {
        if word.len() > 1 && !word.starts_with(|c: char| c.is_ascii_digit()) {
            each(Token::of(word), if DEFINING.contains(&previous) { Role::Defined } else { Role::Used });
            let mut start = 0;
            let mut lower = false;
            let mut part = |piece: &str| {
                if piece.len() > 2 && piece.len() < word.len() {
                    each(Token::of(piece), Role::Part);
                }
            };
            for (at, c) in word.char_indices() {
                if c == '_' || (lower && c.is_uppercase()) {
                    part(word.get(start..at).unwrap_or_default());
                    start = if c == '_' { at + 1 } else { at };
                }
                lower = c.is_lowercase();
            }
            part(word.get(start..).unwrap_or_default());
        }
        previous = word;
    }
}

/// Lines `first..=last` of a file, counted from 1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lines {
    pub first: u32,
    pub last: u32,
}

impl Lines {
    fn overlaps(self, other: Self) -> bool {
        self.first <= other.last && other.first <= self.last
    }
}

struct ParsedChunk {
    lines: Lines,
    size: u32,
    counts: HashMap<Token, u16>,
}

/// Splits a file into pieces of a function or so.
fn parse(text: &str) -> Vec<ParsedChunk> {
    let mut chunks = Vec::new();
    let mut lines = (1_u32..).zip(text.lines()).peekable();
    while let Some(&(first, _)) = lines.peek() {
        let mut chunk = ParsedChunk { lines: Lines { first, last: first }, size: 0, counts: HashMap::new() };
        let mut taken = 0;
        while let Some((number, line)) = lines.next() {
            taken += 1;
            chunk.lines.last = number;
            names(line, |token, role| {
                let count = chunk.counts.entry(token).or_default();
                *count = count.saturating_add(if role == Role::Defined { 4 } else { 1 });
                chunk.size = chunk.size.saturating_add(1);
            });
            let next_is_outer = lines.peek().is_some_and(|(_, next)| !next.starts_with([' ', '\t', '}', ')', ']']));
            if taken >= CHUNK_MAX || (taken >= CHUNK_MIN && line.trim().is_empty() && next_is_outer) {
                break;
            }
        }
        if chunk.size > 0 {
            chunks.push(chunk);
        }
    }
    chunks
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Stamp {
    changed: Option<SystemTime>,
    size: u64,
}

struct Posting {
    chunk: usize,
    count: u16,
}

struct Chunk {
    file: Arc<Path>,
    lines: Lines,
    size: u32,
    /// The file has changed since, or is gone.
    dead: bool,
}

struct Entry {
    stamp: Stamp,
    chunks: std::ops::Range<usize>,
}

/// What a completion looks for.
pub struct Query<'a> {
    pub path: &'a Path,
    pub before: &'a str,
    pub after: &'a str,
    /// The lines of the file that the model sees anyway.
    pub shown: Lines,
    /// Files the user was in lately.
    pub recent: &'a [PathBuf],
}

pub struct Hit {
    pub path: Arc<Path>,
    pub lines: Lines,
}

#[derive(Default)]
pub struct Index {
    files: HashMap<Arc<Path>, Entry>,
    chunks: Vec<Chunk>,
    postings: HashMap<Token, Vec<Posting>>,
    live: u32,
    /// Names in all live chunks together.
    size: u64,
}

impl Index {
    fn remove(&mut self, path: &Path) {
        let Some(entry) = self.files.remove(path) else {
            return;
        };
        for chunk in self.chunks.get_mut(entry.chunks).unwrap_or_default() {
            chunk.dead = true;
            self.live = self.live.saturating_sub(1);
            self.size = self.size.saturating_sub(u64::from(chunk.size));
        }
    }

    fn insert(&mut self, path: &Arc<Path>, stamp: Stamp, parsed: Vec<ParsedChunk>) {
        self.remove(path);
        let start = self.chunks.len();
        for part in parsed {
            let chunk = self.chunks.len();
            for (token, count) in part.counts {
                self.postings.entry(token).or_default().push(Posting { chunk, count });
            }
            self.live = self.live.saturating_add(1);
            self.size = self.size.saturating_add(u64::from(part.size));
            self.chunks.push(Chunk { file: Arc::clone(path), lines: part.lines, size: part.size, dead: false });
        }
        self.files.insert(Arc::clone(path), Entry { stamp, chunks: start..self.chunks.len() });
    }

    /// The `limit` places that share the most telling names with the code around the cursor, best first.
    pub fn search(&self, query: &Query<'_>, limit: usize) -> Vec<Hit> {
        let mut wanted: HashMap<Token, f64> = HashMap::new();
        // Names count for more the closer they are to the cursor
        let above = query.before.lines().rev().take(30).zip(0_u32..).map(|(line, far)| (line, 4.0 / f64::from(far + 1)));
        let below = query.after.lines().take(10).zip(0_u32..).map(|(line, far)| (line, 1.5 / f64::from(far + 1)));
        for (line, near) in above.chain(below) {
            names(line, |token, role| {
                let weight = (near + 0.15) * if role == Role::Part { 0.35 } else { 1.0 };
                let known = wanted.entry(token).or_default();
                *known = known.max(weight);
            });
        }
        let count = f64::from(self.live.max(1));
        let average = f64::from(u32::try_from(self.size / u64::from(self.live.max(1))).unwrap_or(u32::MAX)).max(1.0);
        let mut scores = vec![0.0_f64; self.chunks.len()];
        for (token, weight) in wanted {
            let Some(postings) = self.postings.get(&token) else {
                continue;
            };
            let found = f64::from(u32::try_from(postings.len()).unwrap_or(u32::MAX));
            let rarity = (1.0 + ((count - found).max(0.0) + 0.5) / (found + 0.5)).ln();
            for posting in postings {
                if let (Some(score), Some(chunk)) = (scores.get_mut(posting.chunk), self.chunks.get(posting.chunk)) {
                    let often = f64::from(posting.count);
                    let length = 0.25 + 0.75 * f64::from(chunk.size) / average;
                    *score += weight * rarity * often * 2.2 / (often + 1.2 * length);
                }
            }
        }
        let extension = query.path.extension();
        let mut ranked: Vec<(f64, &Chunk)> = scores
            .into_iter()
            .zip(&self.chunks)
            .filter(|(score, chunk)| {
                *score > 0.0 && !chunk.dead && !(*chunk.file == *query.path && chunk.lines.overlaps(query.shown))
            })
            .map(|(score, chunk)| {
                let same_language = if chunk.file.extension() == extension { 1.4 } else { 1.0 };
                let lately = if query.recent.iter().any(|path| **path == *chunk.file) { 1.5 } else { 1.0 };
                (score * same_language * lately, chunk)
            })
            .collect();
        ranked.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
        let best = ranked.first().map_or(0.0, |(score, _)| *score);
        let mut per_file: HashMap<&Path, usize> = HashMap::new();
        ranked
            .into_iter()
            .take_while(|(score, _)| *score > best * 0.25)
            .filter(|(_, chunk)| {
                let used = per_file.entry(&chunk.file).or_default();
                *used += 1;
                *used <= PER_FILE
            })
            .take(limit)
            .map(|(_, chunk)| Hit { path: Arc::clone(&chunk.file), lines: chunk.lines })
            .collect()
    }
}

/// A project folder and its index. Scans run in the background; searches use what is there.
pub struct Project {
    root: PathBuf,
    index: RwLock<Index>,
    /// When the last scan began. Held only to look at it or set it.
    scanned: Mutex<Option<Instant>>,
}

impl Project {
    pub fn new(root: PathBuf) -> Self {
        Self { root, index: RwLock::default(), scanned: Mutex::default() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether it is time for a scan. Answers yes to one caller only.
    pub fn claim_scan(&self) -> bool {
        let mut scanned = self.scanned.lock().unwrap_or_else(PoisonError::into_inner);
        let due = scanned.is_none_or(|at| at.elapsed() > FRESH);
        if due {
            *scanned = Some(Instant::now());
        }
        due
    }

    /// Reads what is new or changed, beginning with the files next to `near`. Blocks.
    pub fn scan(&self, near: &Path) {
        let mut seen: HashSet<PathBuf> = HashSet::new();
        let mut entries = 0;
        let folders = [near.parent().filter(|dir| dir.starts_with(&self.root)), Some(self.root.as_path())];
        for folder in folders.into_iter().flatten() {
            let walk = WalkBuilder::new(folder).require_git(false).max_filesize(Some(MAX_BYTES)).build();
            for entry in walk.flatten() {
                entries += 1;
                if seen.len() >= MAX_FILES || entries >= MAX_ENTRIES {
                    break;
                }
                if entry.file_type().is_some_and(|kind| kind.is_file()) {
                    let path = entry.into_path();
                    if !is_secret(&path) && !is_noise(&path) && seen.insert(path.clone()) {
                        self.refresh(&path);
                    }
                }
            }
        }
        let mut index = self.index.write().unwrap_or_else(PoisonError::into_inner);
        let gone: Vec<Arc<Path>> = index.files.keys().filter(|path| !seen.contains(&***path)).map(Arc::clone).collect();
        for path in gone {
            index.remove(&path);
        }
        let live = usize::try_from(index.live).unwrap_or(usize::MAX);
        if index.chunks.len() > live.saturating_mul(2).saturating_add(1000) {
            // Mostly leftovers by now: start over with the next scan
            *index = Index::default();
            *self.scanned.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
    }

    /// Reads one file again if it has changed. Blocks.
    pub fn refresh(&self, path: &Path) {
        if is_secret(path) || is_noise(path) {
            return;
        }
        let Ok(meta) = fs::metadata(path) else {
            return self.index.write().unwrap_or_else(PoisonError::into_inner).remove(path);
        };
        let stamp = Stamp { changed: meta.modified().ok(), size: meta.len() };
        let known = self.index.read().unwrap_or_else(PoisonError::into_inner).files.get(path).map(|entry| entry.stamp);
        if known == Some(stamp) {
            return;
        }
        // Not text: remembered as empty, so that it isn't read again
        let parsed = read_text(path).map(|text| parse(&text)).unwrap_or_default();
        self.index.write().unwrap_or_else(PoisonError::into_inner).insert(&Arc::from(path), stamp, parsed);
    }

    /// What `Index::search` finds, with the text from the disk, at most `budget` bytes of it. Blocks.
    pub fn excerpts(&self, query: &Query<'_>, limit: usize, budget: usize) -> Vec<(Hit, String)> {
        let hits = self.index.read().unwrap_or_else(PoisonError::into_inner).search(query, limit);
        let mut left = budget;
        let mut excerpts = Vec::with_capacity(hits.len());
        for hit in hits {
            let Some(text) = read_text(&hit.path) else {
                continue;
            };
            let excerpt = (1_u32..)
                .zip(text.lines())
                .skip_while(|(number, _)| *number < hit.lines.first)
                .take_while(|(number, _)| *number <= hit.lines.last)
                .fold(String::new(), |mut all, (_, line)| {
                    all.push_str(line);
                    all.push('\n');
                    all
                });
            if excerpt.len() <= left {
                left -= excerpt.len();
                excerpts.push((hit, excerpt));
            }
        }
        excerpts
    }
}

fn read_text(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path).ok()?.take(MAX_BYTES).read_to_string(&mut text).ok()?;
    (!text.contains('\0')).then_some(text)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use super::{Index, Lines, Query, Role, Stamp, Token, is_secret, names, parse};

    const NOWHERE: Lines = Lines { first: 0, last: 0 };

    fn index(files: &[(&str, &str)]) -> Index {
        let mut index = Index::default();
        for (path, text) in files {
            index.insert(&Arc::from(Path::new(path)), Stamp { changed: None, size: 0 }, parse(text));
        }
        index
    }

    fn query<'a>(path: &'a str, before: &'a str) -> Query<'a> {
        Query { path: Path::new(path), before, after: "", shown: NOWHERE, recent: &[] }
    }

    #[test]
    fn names_come_with_their_parts() {
        let mut found = Vec::new();
        names("fn openFile_now(x: 3d)", |token, role| found.push((token, role == Role::Defined)));
        assert!(found.contains(&(Token::of("openfile_now"), true)));
        assert!(found.contains(&(Token::of("open"), false)));
        assert!(found.contains(&(Token::of("File"), false)));
        assert!(!found.contains(&(Token::of("3d"), false)));
    }

    #[test]
    fn the_definition_comes_first() {
        let index = index(&[
            ("/p/other.rs", "fn unrelated() {\n    let total = 1;\n}\n"),
            ("/p/user.rs", "fn main() {\n    load_config();\n}\n"),
            ("/p/config.rs", "fn load_config(path: &Path) -> Config {\n    read(path)\n}\n"),
        ]);
        let hits = index.search(&query("/p/new.rs", "load_config("), 5);
        assert_eq!(hits.first().map(|hit| &*hit.path), Some(Path::new("/p/config.rs")));
        assert!(hits.iter().all(|hit| *hit.path != *Path::new("/p/other.rs")));
    }

    #[test]
    fn shown_lines_and_old_versions_are_left_out() {
        let mut index = index(&[("/p/a.rs", "fn load_config() {}\n")]);
        let mut query = query("/p/a.rs", "load_config(");
        assert_eq!(index.search(&query, 5).len(), 1);
        query.shown = Lines { first: 1, last: 1 };
        assert!(index.search(&query, 5).is_empty());
        query.shown = NOWHERE;
        index.insert(&Arc::from(Path::new("/p/a.rs")), Stamp { changed: None, size: 1 }, parse("fn other() {}\n"));
        assert!(index.search(&query, 5).is_empty());
        assert_eq!(index.live, 1);
    }

    #[test]
    fn secrets_are_known_by_name() {
        for name in [".env", ".env.local", "secrets.yaml", "server.key", "id_ed25519", "chat.private.jsonl"] {
            assert!(is_secret(Path::new(name)), "{name}");
        }
        for name in ["main.rs", "keys.ts", "environment.ts", "idle.lua"] {
            assert!(!is_secret(Path::new(name)), "{name}");
        }
    }
}
