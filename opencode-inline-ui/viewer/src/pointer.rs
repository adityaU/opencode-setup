//! Mouse input for the page. Chrome answers each event once it has handled it, so moves and wheel steps
//! that pile up meanwhile are merged: the page follows the hand instead of catching up with it.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::input::{Button, Mods};
use crate::keys::modifiers;

/// Clicks waiting beyond this many are dropped.
const MAX_WAITING: usize = 64;
const DOUBLE_CLICK: Duration = Duration::from_millis(400);
const DOUBLE_CLICK_REACH: u32 = 5;

/// `Input.dispatchMouseEvent`.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PointerEvent {
    #[serde(rename = "type")]
    kind: Kind,
    x: u32,
    y: u32,
    modifiers: u8,
    button: &'static str,
    buttons: u8,
    click_count: u8,
    delta_x: i32,
    delta_y: i32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
enum Kind {
    #[serde(rename = "mouseMoved")]
    Moved,
    #[serde(rename = "mousePressed")]
    Pressed,
    #[serde(rename = "mouseReleased")]
    Released,
    #[serde(rename = "mouseWheel")]
    Wheel,
}

const fn button_name(button: Option<Button>) -> (&'static str, u8) {
    match button {
        Some(Button::Left) => ("left", 1),
        Some(Button::Right) => ("right", 2),
        Some(Button::Middle) => ("middle", 4),
        None => ("none", 0),
    }
}

struct Click {
    at: Instant,
    x: u32,
    y: u32,
    count: u8,
}

#[derive(Default)]
pub struct Pointer {
    waiting: VecDeque<PointerEvent>,
    /// The command Chrome hasn't answered yet.
    sent: Option<u64>,
    held: Option<Button>,
    last_click: Option<Click>,
}

impl Pointer {
    pub fn press(&mut self, button: Button, x: u32, y: u32, mods: Mods, now: Instant) {
        let count = match &self.last_click {
            Some(last)
                if now.duration_since(last.at) < DOUBLE_CLICK
                    && last.x.abs_diff(x) < DOUBLE_CLICK_REACH
                    && last.y.abs_diff(y) < DOUBLE_CLICK_REACH =>
            {
                last.count % 3 + 1
            }
            Some(_) | None => 1,
        };
        self.last_click = Some(Click { at: now, x, y, count });
        self.held = Some(button);
        self.push(Kind::Pressed, Some(button), x, y, mods, (0, 0));
    }

    /// Only for a button that went down on the page.
    pub fn release(&mut self, button: Button, x: u32, y: u32, mods: Mods) {
        if self.held.take().is_some() {
            self.push(Kind::Released, Some(button), x, y, mods, (0, 0));
        }
    }

    pub fn is_held(&self) -> bool {
        self.held.is_some()
    }

    pub fn hover(&mut self, x: u32, y: u32, mods: Mods) {
        self.push(Kind::Moved, self.held, x, y, mods, (0, 0));
    }

    pub fn wheel(&mut self, x: u32, y: u32, mods: Mods, delta: (i32, i32)) {
        self.push(Kind::Wheel, None, x, y, mods, delta);
    }

    fn push(&mut self, kind: Kind, button: Option<Button>, x: u32, y: u32, mods: Mods, delta: (i32, i32)) {
        let (name, bit) = button_name(button);
        let count = match kind {
            Kind::Pressed | Kind::Released => self.last_click.as_ref().map_or(1, |click| click.count),
            Kind::Moved | Kind::Wheel => 0,
        };
        let mut event = PointerEvent {
            kind,
            x,
            y,
            modifiers: modifiers(mods),
            button: name,
            buttons: if kind == Kind::Released { 0 } else { bit },
            click_count: count,
            delta_x: delta.0,
            delta_y: delta.1,
        };
        if let Some(last) = self.waiting.back_mut()
            && last.kind == kind
            && last.modifiers == event.modifiers
            && matches!(kind, Kind::Moved | Kind::Wheel)
        {
            event.delta_x = event.delta_x.saturating_add(last.delta_x);
            event.delta_y = event.delta_y.saturating_add(last.delta_y);
            *last = event;
        } else if self.waiting.len() < MAX_WAITING {
            self.waiting.push_back(event);
        }
    }

    /// The next event, unless Chrome is still busy with one.
    pub fn take(&mut self) -> Option<PointerEvent> {
        if self.sent.is_some() { None } else { self.waiting.pop_front() }
    }

    pub fn sent(&mut self, id: u64) {
        self.sent = Some(id);
    }

    pub fn answered(&mut self, id: u64) {
        if self.sent == Some(id) {
            self.sent = None;
        }
    }

    /// Forgets everything, for a new page.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_what_piles_up_but_keeps_clicks_in_order() {
        let mut pointer = Pointer::default();
        pointer.hover(1, 1, Mods::NONE);
        assert!(pointer.take().is_some());
        pointer.sent(1);
        pointer.hover(2, 2, Mods::NONE);
        pointer.hover(3, 3, Mods::NONE);
        pointer.press(Button::Left, 3, 3, Mods::NONE, Instant::now());
        pointer.hover(4, 4, Mods::NONE);
        pointer.release(Button::Left, 4, 4, Mods::NONE);
        pointer.wheel(4, 4, Mods::NONE, (0, 10));
        pointer.wheel(5, 5, Mods::NONE, (0, 10));
        assert!(pointer.take().is_none(), "Chrome is busy");
        pointer.answered(1);
        let events: Vec<_> = std::iter::from_fn(|| pointer.take()).map(|e| (e.kind, e.x, e.buttons, e.delta_y)).collect();
        assert_eq!(
            events,
            [(Kind::Moved, 3, 0, 0), (Kind::Pressed, 3, 1, 0), (Kind::Moved, 4, 1, 0), (Kind::Released, 4, 0, 0), (Kind::Wheel, 5, 0, 20)]
        );
    }

    #[test]
    fn counts_quick_clicks_in_one_place() {
        let mut pointer = Pointer::default();
        let start = Instant::now();
        let mut click = |x, ms| {
            pointer.press(Button::Left, x, 0, Mods::NONE, start + Duration::from_millis(ms));
            pointer.take().map(|e| e.click_count)
        };
        assert_eq!([click(10, 0), click(11, 100), click(90, 200), click(90, 900)], [Some(1), Some(2), Some(1), Some(1)]);
    }
}
