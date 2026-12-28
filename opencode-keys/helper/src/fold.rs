//! What a fold takes in: the steps and the reply around the cursor, by the names and identifiers the app
//! gives them. The plugin does the folding; here the cursor is put on what is left once that shows.

use crate::geometry::Rect;
use crate::scan;
use axuielement::{AXCopyMultipleAttributeOptions, AXUIElement};
use std::time::{Duration, Instant};

/// The step cards, whose steps are groups with a name.
const CARDS: &str = "tool-cards";
const TIMELINE: &str = "timeline";
/// The cursor's text is far less deep in the conversation than this.
const LEVELS: usize = 60;
/// Nothing was folded if the conversation is as high as before by then.
const LONGEST: Duration = Duration::from_millis(1500);
/// It has settled after so many looks in one place.
const STILL: u8 = 4;

struct Node {
    id: String,
    title: String,
    frame: Rect,
    is_group: bool,
}

impl Node {
    fn read(element: &AXUIElement) -> Option<Self> {
        let names = ["AXIdentifier", "AXTitle", "AXFrame", "AXRole"];
        let values = element.copy_multiple_attribute_values(&names, AXCopyMultipleAttributeOptions::NONE).ok()?;
        let [id, title, frame, role] = values.as_slice() else { return None };
        Some(Self {
            id: id.as_string().unwrap_or_default(),
            title: title.as_string().unwrap_or_default(),
            frame: frame.as_rect().map(scan::rect).unwrap_or_default(),
            is_group: role.as_string().as_deref() == Some("AXGroup"),
        })
    }
}

/// A child of the conversation: `u-msg_…` is a prompt, `t-msg_…-0` a text of a reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Part<'a> {
    Prompt(&'a str),
    Reply(&'a str),
}

impl<'a> Part<'a> {
    fn parse(id: &'a str) -> Option<Self> {
        let message = |rest: &'a str| rest.split('-').next().filter(|id| id.starts_with("msg_"));
        match id.split_at_checked(2)? {
            ("u-", rest) => message(rest).map(Self::Prompt),
            ("t-", rest) => message(rest).map(Self::Reply),
            _ => None,
        }
    }

    fn message(self) -> &'a str {
        match self {
            Self::Prompt(message) | Self::Reply(message) => message,
        }
    }
}

struct Step {
    name: String,
    element: AXUIElement,
}

/// What is around the cursor.
pub struct Around {
    steps: Vec<Step>,
    /// A message of the turn, which is the prompt where that is near.
    pub message: Option<String>,
    /// Whether the start of the reply is in view.
    pub seen: bool,
    timeline: AXUIElement,
    height: f64,
}

impl Around {
    /// `None` outside of a conversation. `top` is where its view starts.
    pub fn read(text: &AXUIElement, top: f64) -> Option<Self> {
        let mut steps = Vec::new();
        let mut in_cards = false;
        let mut below = Rect::default();
        let mut element = text.element_attribute("AXParent").ok()??;
        for _ in 0..LEVELS {
            let node = Node::read(&element)?;
            let around = element.element_attribute("AXParent").ok()??;
            if node.id == TIMELINE {
                if !in_cards {
                    steps.clear();
                }
                let (message, seen) = turn_at(&element, below.y, top);
                return Some(Self { steps, message, seen, timeline: element, height: node.frame.h });
            }
            if node.title == CARDS {
                in_cards = true;
            } else if !in_cards && node.is_group && !node.title.is_empty() {
                steps.push(Step { name: node.title, element });
            }
            below = node.frame;
            element = around;
        }
        None
    }

    /// The names of the steps, inner first.
    pub fn names(&self) -> Vec<String> {
        self.steps.iter().map(|step| step.name.clone()).collect()
    }

    /// Waits for a fold: of the step with this name, or of the reply to `prompt`.
    pub fn expect(self, step: Option<&str>, prompt: Option<String>) -> Option<Awaited> {
        let goal = match step {
            Some(name) => Goal::Step(self.steps.into_iter().find(|step| step.name == name)?.element),
            None => Goal::Reply(prompt?),
        };
        let Self { timeline, height, .. } = self;
        Some(Awaited { goal, timeline, height, has_changed: false, last: None, still: 0, since: Instant::now() })
    }
}

/// The turn at a height of the conversation, and whether its reply starts below `top`.
fn turn_at(timeline: &AXUIElement, y: f64, top: f64) -> (Option<String>, bool) {
    let mut found: Option<(String, bool)> = None;
    for child in timeline.children().unwrap_or_default() {
        let Some(node) = Node::read(&child) else { continue };
        if node.frame.y > y {
            break;
        }
        let Some(part) = Part::parse(&node.id) else { continue };
        if matches!(part, Part::Prompt(_)) || found.is_none() {
            let seen = matches!(part, Part::Prompt(_)) && node.frame.bottom() >= top;
            found = Some((part.message().to_owned(), seen));
        }
    }
    found.map_or((None, false), |(message, seen)| (Some(message), seen))
}

enum Goal {
    Step(AXUIElement),
    /// By its prompt.
    Reply(String),
}

/// A fold that is on its way.
pub struct Awaited {
    goal: Goal,
    timeline: AXUIElement,
    /// Of the conversation, before.
    height: f64,
    has_changed: bool,
    last: Option<f64>,
    still: u8,
    since: Instant,
}

pub enum Progress {
    Waiting,
    /// What was folded starts at this height.
    Done(f64),
    Over,
}

impl Awaited {
    pub fn look(&mut self) -> Progress {
        let late = self.since.elapsed() > LONGEST;
        let height = Node::read(&self.timeline).map_or(self.height, |node| node.frame.h);
        self.has_changed |= (height - self.height).abs() >= 1.0;
        if !self.has_changed {
            return if late { Progress::Over } else { Progress::Waiting };
        }
        let y = self.start();
        self.still = if y.is_some() && y == self.last { self.still.saturating_add(1) } else { 0 };
        self.last = y;
        match y {
            // A running reply keeps the conversation moving
            Some(y) if late || self.still >= STILL => Progress::Done(y),
            None if late => Progress::Over,
            _ => Progress::Waiting,
        }
    }

    fn start(&self) -> Option<f64> {
        match &self.goal {
            Goal::Step(element) => Node::read(element).map(|node| node.frame.y),
            Goal::Reply(prompt) => {
                let nodes = self.timeline.children().ok()?.into_iter().filter_map(|child| Node::read(&child));
                let after = nodes.skip_while(|node| Part::parse(&node.id) != Some(Part::Prompt(prompt)));
                let mut reply = after.filter(|node| matches!(Part::parse(&node.id), Some(Part::Reply(_))) && !node.frame.is_empty());
                reply.next().map(|node| node.frame.y)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Part;

    #[test]
    fn tells_prompts_from_replies() {
        assert_eq!(Part::parse("u-msg_1a"), Some(Part::Prompt("msg_1a")));
        assert_eq!(Part::parse("t-msg_1a-0-markdown"), Some(Part::Reply("msg_1a")));
        for other in ["", "b0", "timeline", "t-", "u-ses_1", "ü-msg_1"] {
            assert_eq!(Part::parse(other), None, "{other}");
        }
    }
}
