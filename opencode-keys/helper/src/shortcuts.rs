//! Which shortcuts go on with what is held, and where each belongs on screen.

use crate::chord::{Chord, Modifiers};
use crate::geometry::Rect;
use crate::protocol::{Area, Chip, Command, Event, Pane, Row};
use crate::scan::Scan;

pub struct Wanted {
    pub held: Modifiers,
    pub tabs: Vec<String>,
    pub commands: Vec<Command>,
    pub neovim: Vec<Command>,
    pub left: Option<String>,
    pub right: Option<String>,
}

impl Wanted {
    /// Each shortcut once: on its button when that shows, else in the list. `here` has the keyboard.
    pub fn find(self, found: &Scan, here: Pane, area: impl Fn(Rect) -> Area) -> Event {
        let held = self.held;
        let mut chips: Vec<Chip> = Vec::new();
        let mut put = |at: Rect, keys: String| {
            // One shortcut can show twice, such as in a menu that is open over its button
            if !chips.iter().any(|chip| chip.keys == keys) {
                chips.push(Chip { at: area(at), keys });
            }
        };

        for button in &found.buttons {
            let own = button.help.as_deref().and_then(|help| after(held, help));
            let named = || {
                let id = button.id.as_deref()?;
                let command = self.commands.iter().find(|command| command.button.as_deref() == Some(id))?;
                after(held, &command.keys)
            };
            if let Some(keys) = own.or_else(named) {
                put(button.area, keys);
            }
        }
        for (tab, keys) in found.tabs.iter().zip(&self.tabs) {
            if let (Some(tab), Some(keys)) = (tab, after(held, keys)) {
                put(*tab, keys);
            }
        }
        for (to, keys) in [(beside(found, here, true), &self.left), (beside(found, here, false), &self.right)] {
            if let (Some(to), Some(keys)) = (to, keys.as_deref().and_then(|keys| after(held, keys))) {
                put(to, keys);
            }
        }

        let mut rows: Vec<Row> = Vec::new();
        for command in self.commands {
            if let Some(keys) = after(held, &command.keys)
                && !chips.iter().any(|chip| chip.keys == keys)
                && !rows.iter().any(|row| row.keys == keys)
            {
                rows.push(Row { keys, title: command.title });
            }
        }
        let mut neovim: Vec<Row> = self
            .neovim
            .into_iter()
            .filter_map(|key| Some(Row { keys: Chord::from_vim(&key.keys)?.after(held)?, title: key.title }))
            .collect();
        neovim.sort_by_cached_key(|row| row.keys.to_lowercase());
        neovim.dedup_by(|a, b| a.keys == b.keys);
        Event::Shortcuts { chips, rows, neovim, pane: neovim_area(found).map(area) }
    }

}

/// What is left of a shortcut the app wrote.
fn after(held: Modifiers, keys: &str) -> Option<String> {
    Chord::at_end(keys)?.after(held)
}

/// Neovim's own pane, or else the side panel with its terminal.
fn neovim_area(found: &Scan) -> Option<Rect> {
    let side = || found.panes.iter().find(|column| column.pane == Pane::Side).map(|column| column.area);
    found.neovim.or_else(side)
}

/// The middle of the column that is next to `here`.
fn beside(found: &Scan, here: Pane, left: bool) -> Option<Rect> {
    const SIDE: f64 = 40.0;
    let column = |pane| found.panes.iter().find(|column| column.pane == pane).map(|column| column.area);
    let main = || {
        let start = column(Pane::Sidebar).map_or(found.window.x, Rect::right);
        let end = column(Pane::Side).or(found.neovim).map_or(found.window.right(), |side| side.x);
        Rect { x: start, w: end - start, ..found.window }
    };
    let to = match (here, left) {
        (Pane::Side, true) | (Pane::Sidebar, false) => Some(main()),
        (Pane::Main, true) => column(Pane::Sidebar),
        (Pane::Main, false) => column(Pane::Side).or(found.neovim),
        (Pane::Side, false) | (Pane::Sidebar, true) => None,
    }?;
    let (x, y) = to.center();
    Some(Rect { x: x - SIDE / 2.0, y: y - SIDE / 2.0, w: SIDE, h: SIDE })
}

#[cfg(test)]
mod tests {
    use super::Wanted;
    use crate::chord::{Modifier, Modifiers};
    use crate::geometry::Rect;
    use crate::protocol::{Command, Event, Pane};
    use crate::scan::{Button, Column, Scan};

    fn command(keys: &str, title: &str, button: Option<&str>) -> Command {
        Command { keys: keys.to_owned(), title: title.to_owned(), button: button.map(str::to_owned) }
    }

    fn at(x: f64) -> Rect {
        Rect { x, y: 0.0, w: 20.0, h: 20.0 }
    }

    /// The keys on screen with where they are, those in the list, and Neovim's.
    fn found(held: Modifier) -> (Vec<(f64, String)>, Vec<String>, Vec<String>) {
        let button = |x, id: &str, help: &str| Button { area: at(x), id: Some(id.to_owned()), help: Some(help.to_owned()) };
        let scan = Scan {
            window: Rect { x: 0.0, y: 0.0, w: 1000.0, h: 800.0 },
            buttons: vec![button(1.0, "side-toggle", "⌥ ⌘ B"), button(2.0, "home", ""), button(3.0, "send", "⏎")],
            tabs: vec![None, Some(at(12.0))],
            panes: vec![Column { area: Rect { x: 0.0, y: 0.0, w: 200.0, h: 800.0 }, pane: Pane::Sidebar }],
            neovim: Some(Rect { x: 700.0, y: 0.0, w: 300.0, h: 800.0 }),
            ..Scan::default()
        };
        let wanted = Wanted {
            held: Modifiers::default().with(held),
            tabs: vec!["⌘ 1".to_owned(), "⌘ 2".to_owned(), "⌘ 3".to_owned()],
            commands: vec![
                command("⌘ B", "Home", Some("home")),
                command("⌥ ⌘ B", "Review", None),
                command("⌘ K", "Commands", None),
                command("⌃ `", "Terminal", None),
            ],
            neovim: vec![command("<C-x>", "Actions", None), command("<C-A>", "Ask", None), command("gd", "Go", None)],
            left: Some("⌃ H".to_owned()),
            right: Some("⌃ L".to_owned()),
        };
        let Event::Shortcuts { chips, rows, neovim, .. } = wanted.find(&scan, Pane::Main, |area| [area.x, area.y, area.w, area.h])
        else {
            return Default::default();
        };
        let place = |[x, ..]: [f64; 4]| x;
        (
            chips.into_iter().map(|chip| (place(chip.at), chip.keys)).collect(),
            rows.into_iter().map(|row| row.keys).collect(),
            neovim.into_iter().map(|row| row.keys).collect(),
        )
    }

    #[test]
    fn each_shortcut_once() {
        let (chips, rows, neovim) = found(Modifier::Cmd);
        assert_eq!(chips, [(1.0, "⌥ B".to_owned()), (2.0, "B".to_owned()), (12.0, "2".to_owned())]);
        assert_eq!(rows, ["K"]);
        assert!(neovim.is_empty());

        let (chips, rows, neovim) = found(Modifier::Ctrl);
        assert_eq!(chips, [(80.0, "H".to_owned()), (830.0, "L".to_owned())]);
        assert_eq!(rows, ["`"]);
        assert_eq!(neovim, ["A", "X"]);
    }
}
