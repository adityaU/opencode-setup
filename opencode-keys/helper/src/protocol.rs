//! JSON lines between the plugin (stdin) and this helper (stdout).

use serde::{Deserialize, Serialize};

/// What picking a letter does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pick {
    /// Clicks it.
    Press,
    /// Copies its whole text.
    Copy,
    /// Starts selecting at its first character.
    Select,
    /// Makes it the part j and k scroll.
    Region,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Distance {
    Line,
    Half,
    Edge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Toward {
    Up,
    Down,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    /// Shows letters. `width` is the overlay's, to match the app's zoom.
    Hints { pick: Pick, width: f64 },
    Key { key: String },
    Scroll { by: Distance, toward: Toward },
    /// The message box got (or lost) the keyboard: tell when Escape is pressed.
    Watch { on: bool },
    Stop,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Hint {
    pub label: String,
    pub x: f64,
    pub y: f64,
}

/// `[x, y, width, height]` in the overlay.
pub type Area = [f64; 4];

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "ev", rename_all = "lowercase")]
pub enum Event {
    /// Nothing is shown; keys go back to normal.
    Idle,
    Hints { typed: String, hints: Vec<Hint> },
    Select { lines: bool, areas: Vec<Area>, caret: Option<Area> },
    Copy { text: String },
    /// Escape went down while the message box had the keyboard.
    Escape,
    Note { message: String },
}
