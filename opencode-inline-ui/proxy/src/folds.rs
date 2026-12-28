//! Replies folded to their end, as Vim folds text (`za`, `zo` and `zc` in the chat).
//!
//! A turn is everything between two prompts. Folded, it shows one line for its steps and the text after
//! the last of them; while it runs, only the line. Clients read a reply as text parts, so a fold is those
//! parts with other text: the first one holds the line, a ```` ```turn-fold ```` block Tool UI draws, and
//! the hidden ones are empty. Nothing stored changes.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::assistant_widgets;

const MAX_SESSIONS: usize = 200;
/// Turns of a session that differ from the rest of it.
const MAX_EXCEPTIONS: usize = 4_000;
/// Changes a slow event stream may fall behind by; past that it misses the oldest.
const MAX_WAITING: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FoldOp {
    Toggle,
    Open,
    Close,
}

/// The body of `POST /_inline-ui/folds`.
#[derive(Debug, Deserialize)]
pub struct FoldRequest {
    pub session: String,
    pub op: FoldOp,
    /// Any message of the turn; without one, every turn.
    pub message: Option<String>,
    /// The oldest message the client has.
    pub oldest: Option<String>,
}

impl FoldRequest {
    /// Reads a request whose ids can go in an address.
    pub fn parse(body: &[u8]) -> Option<Self> {
        let request: Self = serde_json::from_slice(body).ok()?;
        let is_id = |id: &str| !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        let ids = [Some(&request.session), request.message.as_ref(), request.oldest.as_ref()];
        let valid = ids.into_iter().flatten().all(|id| is_id(id));
        valid.then_some(request)
    }
}

/// Which turns of a session are folded.
#[derive(Debug, Default, Clone)]
pub struct SessionFolds {
    all: bool,
    except: HashSet<String>,
}

impl SessionFolds {
    pub fn is_closed(&self, turn: &str) -> bool {
        self.all != self.except.contains(turn)
    }

    fn is_plain(&self) -> bool {
        !self.all && self.except.is_empty()
    }
}

#[derive(Debug)]
pub struct Change {
    pub session: String,
    /// The one turn it is about.
    pub turn: Option<String>,
    /// How far back the client goes that asked.
    pub oldest: Option<String>,
    pub before: Arc<SessionFolds>,
    pub after: Arc<SessionFolds>,
}

#[derive(Default)]
struct Known {
    sessions: HashMap<String, Arc<SessionFolds>>,
    order: VecDeque<String>,
}

/// The folds of every session, shared by all clients of this proxy.
pub struct Folds {
    known: Mutex<Known>,
    changes: broadcast::Sender<Arc<Change>>,
}

impl Default for Folds {
    fn default() -> Self {
        Self { known: Mutex::default(), changes: broadcast::Sender::new(MAX_WAITING) }
    }
}

impl Folds {
    /// `None` when nothing in the session is folded.
    pub fn of(&self, session: &str) -> Option<Arc<SessionFolds>> {
        let known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        known.sessions.get(session).filter(|folds| !folds.is_plain()).map(Arc::clone)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Change>> {
        self.changes.subscribe()
    }

    /// Folds or unfolds one turn, or all of them without one, and tells the event streams.
    /// Returns whether it is folded now.
    pub fn change(&self, session: String, turn: Option<String>, oldest: Option<String>, op: FoldOp) -> bool {
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        let before = known.sessions.get(&session).map(Arc::clone).unwrap_or_default();
        let was = turn.as_deref().map_or(before.all, |turn| before.is_closed(turn));
        let closed = match op {
            FoldOp::Toggle => !was,
            FoldOp::Open => false,
            FoldOp::Close => true,
        };
        let after = Arc::new(match &turn {
            None => SessionFolds { all: closed, except: HashSet::new() },
            Some(turn) => {
                let mut next = SessionFolds::clone(&before);
                if closed == next.all {
                    next.except.remove(turn);
                } else if next.except.len() < MAX_EXCEPTIONS {
                    next.except.insert(turn.to_owned());
                }
                next
            }
        });
        if known.sessions.insert(session.clone(), Arc::clone(&after)).is_none() {
            known.order.push_back(session.clone());
            if known.order.len() > MAX_SESSIONS
                && let Some(oldest) = known.order.pop_front()
            {
                known.sessions.remove(&oldest);
            }
        }
        drop(known);
        // Fails only when no client listens
        let _ = self.changes.send(Arc::new(Change { session, turn, oldest, before, after }));
        closed
    }
}

/// Where a turn stands, as its line says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnState {
    Working,
    Done,
    Failed,
    Stopped,
}

/// The line a folded turn shows.
#[derive(Debug, Serialize)]
pub struct Line<'a> {
    /// A message of the turn.
    pub id: &'a str,
    pub st: TurnState,
    pub tools: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub t0: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub t1: Option<i64>,
}

impl Line<'_> {
    pub fn text(&self) -> String {
        let json = serde_json::to_string(self).unwrap_or_default();
        format!("\n```turn-fold\n{json}\n```\n\n")
    }
}

/// One text part of a reply, by its message and its number among that message's texts.
pub struct Slot<'a> {
    pub message: &'a str,
    pub ordinal: u64,
    pub text: &'a str,
    at: (usize, usize),
}

/// What the tool cards in a text leave of it.
struct Cards<'a> {
    /// The text after the last card.
    tail: &'a str,
    /// The last text that is no card.
    prose: Option<&'a str>,
}

impl<'a> Cards<'a> {
    /// Adds the calls' ids to `calls`. `None` for a text without cards.
    fn read(text: &'a str, calls: &mut HashSet<String>) -> Option<Self> {
        #[derive(Deserialize)]
        struct Call<'a> {
            #[serde(borrow)]
            id: Cow<'a, str>,
        }
        if !text.contains("tool-cards") {
            return None;
        }
        let mut end = None;
        let mut prose = None;
        assistant_widgets::visit_fences(text, |fence| {
            if fence.info != "tool-cards" {
                return;
            }
            let lines = fence.body.lines().filter(|line| line.contains("\"k\":\"tc\""));
            calls.extend(lines.filter_map(|line| Some(serde_json::from_str::<Call<'_>>(line).ok()?.id.into_owned())));
            let opening = fence.info_start.saturating_sub(3);
            let before = text.get(end.unwrap_or(0)..opening).filter(|before| !before.trim().is_empty());
            prose = before.or(prose);
            let close = fence.body_start.saturating_add(fence.body.len());
            let line = text.get(close..).map_or(0, |rest| rest.find('\n').map_or(rest.len(), |at| at.saturating_add(1)));
            end = Some(close.saturating_add(line));
        });
        end.map(|end| Self { tail: text.get(end..).unwrap_or_default(), prose })
    }
}

pub struct Turn<'a> {
    /// The prompt's id, or the first message's where the prompt isn't known.
    pub key: &'a str,
    pub slots: Vec<Slot<'a>>,
    pub state: TurnState,
    pub start: Option<i64>,
    end: Option<i64>,
    messages: Vec<&'a str>,
}

/// A folded turn: the text each of its parts shows.
pub type Texts<'a> = Vec<Cow<'a, str>>;

impl<'a> Turn<'a> {
    pub fn has(&self, message: &str) -> bool {
        self.key == message || self.messages.contains(&message)
    }

    pub fn calls(&self) -> HashSet<String> {
        let mut calls = HashSet::new();
        for slot in &self.slots {
            let _ = Cards::read(slot.text, &mut calls);
        }
        calls
    }

    /// `None` when folding would hide nothing.
    pub fn folded(&self) -> Option<Texts<'a>> {
        let mut calls = HashSet::new();
        let cards: Vec<Option<Cards<'a>>> = self.slots.iter().map(|slot| Cards::read(slot.text, &mut calls)).collect();
        let mut texts: Texts<'a> = vec![Cow::Borrowed(""); self.slots.len()];
        if self.state != TurnState::Working {
            // The end of the reply: what comes after its last step
            let mut found = false;
            for ((text, slot), cards) in texts.iter_mut().zip(&self.slots).zip(&cards).rev() {
                let shown = cards.as_ref().map_or(slot.text, |cards| cards.tail);
                if !shown.trim().is_empty() {
                    found = true;
                    *text = Cow::Borrowed(shown);
                }
                if cards.is_some() {
                    break;
                }
            }
            // It ended on a step, so the last thing said before that
            if !found {
                let said = |(slot, cards): (&Slot<'a>, &Option<Cards<'a>>)| match cards {
                    Some(cards) => cards.prose,
                    None => Some(slot.text).filter(|text| !text.trim().is_empty()),
                };
                let last = self.slots.iter().zip(&cards).enumerate().rev().find_map(|(at, pair)| Some((at, said(pair)?)));
                if let Some((at, said)) = last
                    && let Some(text) = texts.get_mut(at)
                {
                    *text = Cow::Borrowed(said);
                }
            }
            let hides = self.slots.iter().zip(&texts).any(|(slot, text)| slot.text.trim() != text.trim());
            if !hides {
                return None;
            }
        }
        let id = self.slots.first()?.message;
        let ended = (self.state != TurnState::Working).then_some(self.end).flatten();
        let line = Line { id, st: self.state, tools: calls.len(), t0: self.start, t1: ended };
        if let Some(first) = texts.first_mut() {
            *first = Cow::Owned(line.text() + first);
        }
        Some(texts)
    }
}

/// The turns of a history page as its client gets it, oldest first. `last` is where the last turn stands
/// if the page doesn't tell.
pub fn turns(messages: &[Value], last: TurnState) -> Vec<Turn<'_>> {
    let created = |message: &Value| message.pointer("/time/created").and_then(Value::as_i64);
    let newest_first = matches!((messages.first().and_then(created), messages.last().and_then(created)), (Some(a), Some(b)) if a > b);
    let mut turns: Vec<Turn<'_>> = Vec::new();
    // Whether the last message ended its turn
    let mut ended = false;
    for step in 0..messages.len() {
        let index = if newest_first { messages.len().saturating_sub(step.saturating_add(1)) } else { step };
        let Some(message) = messages.get(index) else { continue };
        let Some(id) = message.get("id").and_then(Value::as_str) else { continue };
        let kind = message.get("type").and_then(Value::as_str);
        if kind == Some("user") || turns.is_empty() {
            let start = created(message);
            turns.push(Turn { key: id, slots: Vec::new(), state: TurnState::Done, start, end: None, messages: Vec::new() });
            ended = false;
        }
        let Some(turn) = turns.last_mut() else { continue };
        match kind {
            Some("idle") => {
                ended = true;
                turn.state = match message.get("outcome").and_then(Value::as_str) {
                    Some("failed") => TurnState::Failed,
                    Some("interrupted") => TurnState::Stopped,
                    _ => TurnState::Done,
                };
            }
            Some("assistant") => {
                ended = false;
                turn.messages.push(id);
                turn.end = message.pointer("/time/completed").and_then(Value::as_i64).or(turn.end);
                let parts = message.get("content").and_then(Value::as_array).into_iter().flatten().enumerate();
                let texts = parts.filter_map(|(part, value)| Some((part, value.get("text")?.as_str()?)));
                turn.slots.extend(texts.zip(0..).map(|((part, text), ordinal)| Slot { message: id, ordinal, text, at: (index, part) }));
            }
            _ => {}
        }
    }
    if !ended && let Some(turn) = turns.last_mut() {
        turn.state = last;
    }
    turns
}

/// Whether a page's oldest message starts a turn.
pub fn starts_turn(message: &Value) -> bool {
    message.get("type").and_then(Value::as_str) == Some("user")
}

/// Folds the turns of a history page, already in the form its client draws.
pub fn fold_page(page: &mut Value, folds: &SessionFolds, last: TurnState) {
    let Some(messages) = page.get_mut("data").and_then(Value::as_array_mut) else { return };
    let mut changed: Vec<((usize, usize), String)> = Vec::new();
    for turn in turns(messages, last).iter().filter(|turn| folds.is_closed(turn.key)) {
        let Some(texts) = turn.folded() else { continue };
        changed.extend(turn.slots.iter().zip(texts).filter(|(slot, text)| slot.text != text).map(|(slot, text)| (slot.at, text.into_owned())));
    }
    for ((message, part), text) in changed {
        let part = messages.get_mut(message).and_then(|m| m.get_mut("content")).and_then(|content| content.get_mut(part));
        if let Some(shown) = part.and_then(|part| part.get_mut("text")) {
            *shown = Value::String(text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CARD: &str = "\n```tool-cards\n{\"id\":\"b\",\"k\":\"block\"}\n{\"id\":\"c1\",\"in\":{},\"k\":\"tc\"}\n```\n\n";

    fn say(id: &str, at: i64, texts: &[&str]) -> Value {
        let content: Vec<Value> = texts.iter().map(|text| json!({ "type": "text", "text": text })).collect();
        json!({ "id": id, "type": "assistant", "time": { "created": at, "completed": at + 1 }, "content": content })
    }

    fn page(tail: Vec<Value>) -> Value {
        let mut data = vec![json!({ "id": "u1", "type": "user", "time": { "created": 1 } })];
        data.extend(tail);
        json!({ "data": data })
    }

    fn texts(page: &Value) -> Vec<&str> {
        let messages = page.get("data").and_then(Value::as_array).into_iter().flatten();
        let parts = messages.filter_map(|m| m.get("content")?.as_array()).flatten();
        parts.filter_map(|part| part.get("text")?.as_str()).collect()
    }

    fn all_closed() -> SessionFolds {
        SessionFolds { all: true, except: HashSet::new() }
    }

    #[test]
    fn a_folded_reply_keeps_its_line_and_its_end() {
        let steps = || vec![say("m1", 2, &["First", CARD]), say("m2", 3, &["Next", CARD]), say("m3", 4, &["The end", "```ui\n{}\n```"])];
        let mut done = page(steps());
        fold_page(&mut done, &all_closed(), TurnState::Done);
        let shown = texts(&done);
        assert!(shown.first().is_some_and(|line| line.contains(r#"{"id":"m1","st":"done","tools":1,"t0":1,"t1":5}"#)), "{shown:?}");
        assert_eq!(shown.get(1..), Some(["", "", "", "The end", "```ui\n{}\n```"].as_slice()));

        // While it runs, only the line; newest first makes no difference
        let mut messages = steps();
        messages.insert(0, json!({ "id": "u1", "type": "user", "time": { "created": 1 } }));
        messages.reverse();
        let mut running = json!({ "data": messages });
        fold_page(&mut running, &all_closed(), TurnState::Working);
        let shown = texts(&running);
        assert_eq!(shown.iter().filter(|text| !text.is_empty()).count(), 1);
        assert!(shown.iter().any(|text| text.contains(r#""st":"working""#)), "{shown:?}");
    }

    #[test]
    fn a_reply_without_steps_has_nothing_to_fold() {
        let mut plain = page(vec![say("m1", 2, &["Hello"]), json!({ "id": "i", "type": "idle", "time": { "created": 3 }, "outcome": "succeeded" })]);
        let before = plain.clone();
        fold_page(&mut plain, &all_closed(), TurnState::Working);
        assert_eq!(plain, before);
    }

    #[test]
    fn a_reply_that_ends_on_a_step_shows_what_was_said_last() {
        let mut cut = page(vec![say("m1", 2, &["First", CARD]), say("m2", 3, &["Trying", CARD])]);
        fold_page(&mut cut, &all_closed(), TurnState::Stopped);
        assert_eq!(texts(&cut).get(1..), Some(["", "Trying", ""].as_slice()));
        // Cards some providers write into the text itself
        let whole = format!("Start\n{CARD}Middle\n{CARD}The end");
        let mut embedded = page(vec![say("m1", 2, &[&whole])]);
        fold_page(&mut embedded, &all_closed(), TurnState::Done);
        let shown = texts(&embedded);
        assert!(shown.first().is_some_and(|text| text.contains("turn-fold") && text.trim_end().ends_with("The end") && !text.contains("Middle")), "{shown:?}");
    }

    #[test]
    fn turns_fold_one_by_one_and_all_at_once() {
        let folds = Folds::default();
        let change = |turn: Option<&str>, op| folds.change("s".to_owned(), turn.map(str::to_owned), None, op);
        let closed = |turn: &str| folds.of("s").is_some_and(|folds| folds.is_closed(turn));
        assert!(change(Some("u1"), FoldOp::Toggle));
        assert!(closed("u1") && !closed("u2"));
        assert!(change(None, FoldOp::Close));
        assert!(!change(Some("u2"), FoldOp::Toggle));
        assert!(closed("u1") && !closed("u2") && closed("u3"));
        assert!(!change(None, FoldOp::Open));
        assert!(folds.of("s").is_none());
    }

    #[test]
    fn ids_stay_ids() {
        assert!(FoldRequest::parse(br#"{"session":"ses_1","op":"toggle","message":"msg_1"}"#).is_some());
        assert!(FoldRequest::parse(br#"{"session":"../x","op":"toggle"}"#).is_none());
        assert!(FoldRequest::parse(br#"{"session":"ses_1","op":"fold"}"#).is_none());
    }
}
