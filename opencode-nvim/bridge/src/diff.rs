//! Turns `OpenCode`'s per-file unified patches into quickfix entries, one per hunk.

use serde::Serialize;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Hunk {
    pub file: String,
    pub line: u32,
    pub text: String,
}

/// The first changed line of each hunk in `patch`, labelled with its first added or removed line.
pub fn hunks(file: &str, patch: &str) -> Vec<Hunk> {
    let mut out = Vec::new();
    let mut lines = patch.lines().peekable();
    while let Some(line) = lines.next() {
        let Some(start) = new_start(line) else {
            continue;
        };
        let mut offset = 0u32;
        let mut label = None;
        while let Some(body) = lines.peek().filter(|body| !body.starts_with("@@")) {
            match body.as_bytes().first() {
                Some(b'+' | b'-') if !body.starts_with("+++") && !body.starts_with("---") => {
                    label = body.get(1..).map(str::trim);
                    break;
                }
                Some(b' ') => offset = offset.saturating_add(1),
                _ => {}
            }
            lines.next();
        }
        out.push(Hunk {
            file: file.to_owned(),
            line: start.saturating_add(offset).max(1),
            text: label.unwrap_or_default().chars().take(120).collect(),
        });
    }
    out
}

/// `+c` from a `@@ -a,b +c,d @@` header.
fn new_start(header: &str) -> Option<u32> {
    let rest = header.strip_prefix("@@ -")?;
    let (_, after) = rest.split_once(" +")?;
    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::{Hunk, hunks};

    #[test]
    fn one_entry_per_hunk_at_its_first_change() {
        let patch = "--- a/x.rs\n+++ b/x.rs\n@@ -1,3 +1,4 @@\n fn a() {}\n fn b() {}\n+fn c() {}\n fn d() {}\n@@ -40 +41,2 @@\n-old\n+new\n";
        assert_eq!(hunks("x.rs", patch), vec![
            Hunk { file: "x.rs".to_owned(), line: 3, text: "fn c() {}".to_owned() },
            Hunk { file: "x.rs".to_owned(), line: 41, text: "old".to_owned() },
        ]);
        assert_eq!(hunks("x.rs", "not a patch"), Vec::new());
    }
}
