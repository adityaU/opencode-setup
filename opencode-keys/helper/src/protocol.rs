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
    /// The message box lost the keyboard: shows the cursor, unless another text field got it.
    /// `width` as above.
    Normal {
        width: f64,
    },
    /// The message box has the keyboard: shows nothing, and tells when Escape is pressed.
    Insert,
    /// Goes to the column beside this one. The sidebar starts at `session`, the open one.
    Pane {
        toward: Toward,
        width: f64,
        session: Option<String>,
    },
}

/// A text field with the keyboard, other than the message box.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Field {
    Text,
    /// `id` is the server's, for one in a tab of the side panel.
    Terminal {
        id: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Hint {
    pub label: String,
    pub x: f64,
    pub y: f64,
}

/// `[x, y, width, height]` in the overlay.
pub type Area = [f64; 4];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "ev", rename_all = "lowercase")]
pub enum Event {
    /// Nothing is shown, and the plugin takes the keyboard back.
    Idle,
    /// The cursor, and the text `y` would copy.
    Read {
        caret: Option<Area>,
        block: Option<Area>,
    },
    /// The row of the sidebar Enter would open.
    List {
        row: Area,
    },
    /// The keyboard is in some other text field.
    Away {
        field: Field,
    },
    /// The side panel shows this terminal, which should get the keyboard.
    Terminal {
        id: String,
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
    /// Escape went down while the message box had the keyboard.
    Escape,
    Note {
        message: String,
    },
}
