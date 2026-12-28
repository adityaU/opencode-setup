//! JSON lines between the plugin (stdin) and this helper (stdout).

use crate::chord::Modifier;
use serde::{Deserialize, Serialize};

/// What picking a letter does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pick {
    /// Clicks it.
    Press,
    /// Copies its whole text.
    Copy,
    /// Puts the cursor at its first character.
    Cursor,
    /// Puts the cursor in that scrolling part.
    Region,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Toward {
    Left,
    Right,
}

/// What z and the key after it ask for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Fold {
    Toggle,
    Open,
    Close,
}

const fn yes() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    /// Shows letters. `width` is the overlay's, to match the app's zoom.
    Hints {
        pick: Pick,
        width: f64,
    },
    Key {
        key: String,
    },
    /// Asks what the cursor is on, to fold it.
    Fold {
        how: Fold,
    },
    /// That was folded: the step with this name, or else the reply to `prompt`.
    Folded {
        steps: Vec<String>,
        prompt: Option<String>,
    },
    /// Presses a shortcut in the app, written as its menus do.
    Press {
        keys: String,
    },
    /// The message box lost the keyboard: shows the cursor, unless another text field got it.
    /// `width` as above.
    Normal {
        width: f64,
    },
    /// The message box has the keyboard: shows nothing, and tells when Escape is pressed. Unless it was `asked`
    /// for, also tells whether a click put it there.
    Insert {
        #[serde(default = "yes")]
        asked: bool,
    },
    /// The window lost the keyboard, or has it again.
    Blur,
    Return,
    /// Goes to the column beside this one. The sidebar starts at `session`, the open one.
    Pane {
        toward: Toward,
        width: f64,
        session: Option<String>,
    },
    /// Finds what the shortcuts that start with `held` do. `width` as above.
    Shortcuts {
        held: Vec<Modifier>,
        width: f64,
        /// The shortcuts of the open tabs, in their order.
        tabs: Vec<String>,
        /// The app's commands.
        commands: Vec<Command>,
        /// Neovim's keys, while the session has one.
        neovim: Vec<Command>,
        /// Going one column left and right.
        left: Option<String>,
        right: Option<String>,
    },
}

/// Something with a shortcut.
#[derive(Debug, Deserialize)]
pub struct Command {
    pub keys: String,
    pub title: String,
    /// Its button, by identifier, where the button doesn't tell its shortcut.
    pub button: Option<String>,
}

/// The keys left to press for what is at `at`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Chip {
    pub at: Area,
    pub keys: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Row {
    pub keys: String,
    pub title: String,
}

/// What has the keyboard and keeps its keys, other than the message box.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Field {
    Text,
    /// `id` is the server's, for one in a tab of the side panel.
    Terminal {
        id: Option<String>,
    },
    /// A web page in the app's browser.
    Page,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Hint {
    pub label: String,
    pub x: f64,
    pub y: f64,
}

/// The window's columns, left to right.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Pane {
    Sidebar,
    /// The conversation, and any page without columns.
    Main,
    Side,
}

/// `[x, y, width, height]` in the overlay.
pub type Area = [f64; 4];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "ev", rename_all = "lowercase")]
pub enum Event {
    /// Nothing is shown, and the plugin takes the keyboard back.
    Idle,
    /// The cursor.
    Read {
        caret: Option<Area>,
    },
    /// Something was clicked with Enter, and the keyboard is still free for the plugin to take back.
    Clicked,
    /// The row of the sidebar Enter would open.
    List {
        row: Area,
    },
    /// The keyboard is with something that keeps its keys.
    Away {
        field: Field,
    },
    /// The side panel shows this terminal, which should get the keyboard.
    Terminal {
        id: String,
    },
    /// The side panel shows a web page, which should get the keyboard.
    Page,
    /// The column the keys are in should get wider, or else narrower.
    Resize {
        pane: Pane,
        wider: bool,
    },
    /// There is no column that way.
    Edge {
        toward: Toward,
    },
    Hints {
        typed: String,
        hints: Vec<Hint>,
    },
    Select {
        lines: bool,
        areas: Vec<Area>,
        caret: Option<Area>,
    },
    Copy {
        text: String,
    },
    /// The message box got the keyboard by itself, or its window came back from another app.
    Focus {
        /// By a click in the box.
        clicked: bool,
    },
    /// Space was the first key after a click, which the app keeps from plugins.
    Space,
    /// ⌘ or ⌃ is held by itself, or no longer when empty.
    Held {
        keys: Vec<Modifier>,
    },
    /// The keys left to press: on what they do, and as a list for what has no place on screen.
    Shortcuts {
        chips: Vec<Chip>,
        rows: Vec<Row>,
        neovim: Vec<Row>,
        /// Where Neovim shows.
        pane: Option<Area>,
    },
    /// What the cursor is on: the steps around it, inner first, and a message of its turn.
    Fold {
        how: Fold,
        steps: Vec<String>,
        message: Option<String>,
        /// The start of the reply is in view.
        seen: bool,
    },
    /// Escape went down in the message box, or while there was a selection or letters.
    Escape,
    /// A click or a scroll beside the message box while the keyboard was in it.
    Outside {
        /// Where the box lists commands and files.
        above: bool,
    },
    Note {
        message: String,
    },
}
