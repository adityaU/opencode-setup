//! Notices a plain Space as the first key after a click. The app has the keyboard then, and keeps that one
//! key from plugins. It asks macOS how many clicks and keys there have been, and at the first key after a
//! click whether Space is down; no other key is ever looked at.

use crate::scan;
use crate::session::in_front;
use axuielement::AXUIElement;
use objc2_core_graphics::{CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventType};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

const SPACE: u16 = 49;
const STATE: CGEventSourceStateID = CGEventSourceStateID::CombinedSessionState;
/// While nothing was clicked.
const IDLE: Duration = Duration::from_millis(50);
/// Short enough to find the key still down.
const CLICKED: Duration = Duration::from_millis(8);

pub struct Watch(Sender<bool>);

impl Watch {
    /// `pressed` runs for such a press while the watch is on, the app is in front, and nothing that uses Space
    /// itself has the keyboard.
    pub fn start(app: AXUIElement, pressed: impl Fn() + Send + 'static) -> Self {
        let (switch, inbox) = channel();
        std::thread::spawn(move || {
            poll(&inbox, Counts::now, is_down, || {
                if in_front(&app) && !scan::uses_space(&app) {
                    pressed();
                }
            });
        });
        Self(switch)
    }

    pub fn set(&self, on: bool) {
        // Fails only once the thread is gone, as the helper stops.
        let _ = self.0.send(on);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Counts {
    clicks: u32,
    keys: u32,
}

impl Counts {
    fn now() -> Self {
        let count = |kind| CGEventSource::counter_for_event_type(STATE, kind);
        Self { clicks: count(CGEventType::LeftMouseDown), keys: count(CGEventType::KeyDown) }
    }
}

fn is_down() -> bool {
    let others = CGEventFlags::MaskCommand | CGEventFlags::MaskControl | CGEventFlags::MaskAlternate | CGEventFlags::MaskShift;
    CGEventSource::key_state(STATE, SPACE) && !CGEventSource::flags_state(STATE).intersects(others)
}

fn poll(inbox: &Receiver<bool>, counts: impl Fn() -> Counts, down: impl Fn() -> bool, pressed: impl Fn()) {
    let mut on = false;
    let mut last = counts();
    let mut clicked = false;
    loop {
        let next = if on {
            match inbox.recv_timeout(if clicked { CLICKED } else { IDLE }) {
                Ok(next) => Some(next),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            let Ok(next) = inbox.recv() else { return };
            Some(next)
        };
        let now = counts();
        if let Some(next) = next {
            // The click that left the message box counts too
            clicked = next && (clicked || (on != next && now.clicks != last.clicks && now.keys == last.keys));
            on = next;
        }
        if now.keys != last.keys {
            if on && clicked && down() {
                pressed();
            }
            clicked = false;
        } else if on && now.clicks != last.clicks {
            clicked = true;
        }
        last = now;
    }
}

#[cfg(test)]
mod tests {
    use super::{Counts, poll};
    use std::cell::Cell;
    use std::sync::mpsc::channel;

    fn told(looks: &[(u32, u32)]) -> u32 {
        let (switch, inbox) = channel();
        let at = Cell::new(0);
        let told = Cell::new(0);
        assert!(switch.send(true).is_ok());
        let switch = Cell::new(Some(switch));
        poll(
            &inbox,
            || {
                let look = looks.get(at.get()).copied();
                at.set(at.get() + 1);
                if look.is_none() {
                    drop(switch.take());
                }
                let (clicks, keys) = look.or(looks.last().copied()).unwrap_or_default();
                Counts { clicks, keys }
            },
            || true,
            || told.set(told.get() + 1),
        );
        told.get()
    }

    #[test]
    fn only_the_first_key_after_a_click_is_looked_at() {
        assert_eq!(told(&[(0, 0), (0, 0), (0, 1)]), 0);
        assert_eq!(told(&[(0, 0), (0, 0), (1, 1), (2, 1), (2, 2), (2, 3)]), 1);
    }
}
