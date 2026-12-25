//! Notices Escape where the app keeps it from plugins: in the message box, and after a click elsewhere
//! during a selection. It asks macOS about that one key, and only then; no other key is ever looked at.

use crate::session::in_front;
use axuielement::AXUIElement;
use objc2_core_graphics::{CGEventSource, CGEventSourceStateID};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

const ESCAPE: u16 = 53;
/// Short enough for the brief taps key remappers send.
const POLL: Duration = Duration::from_millis(3);

pub struct Watch(Sender<bool>);

impl Watch {
    /// `pressed` runs for each press while the watch is on and the app is in front.
    pub fn start(app: AXUIElement, pressed: impl Fn() + Send + 'static) -> Self {
        let (switch, inbox) = channel();
        std::thread::spawn(move || {
            poll(&inbox, || is_down(ESCAPE), || if in_front(&app) { pressed() });
        });
        Self(switch)
    }

    pub fn set(&self, on: bool) {
        // Fails only once the thread is gone, as the helper stops.
        let _ = self.0.send(on);
    }
}

fn is_down(key: u16) -> bool {
    CGEventSource::key_state(CGEventSourceStateID::CombinedSessionState, key)
}

fn poll(inbox: &Receiver<bool>, down: impl Fn() -> bool, pressed: impl Fn()) {
    let mut on = false;
    let mut held = false;
    loop {
        if on {
            match inbox.recv_timeout(POLL) {
                Ok(next) => on = next,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            let now = down();
            if on && now && !held {
                pressed();
            }
            held = now;
        } else {
            let Ok(next) = inbox.recv() else { return };
            on = next;
            // A key already down when the box gets the keyboard belongs to what had it before.
            held = down();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::poll;
    use std::cell::Cell;
    use std::sync::mpsc::channel;

    #[test]
    fn one_press_is_told_once() {
        let (switch, inbox) = channel();
        // Down as the watch starts, then up, then down for two looks.
        let looks = [true, true, false, true, true, false];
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
                look.unwrap_or(false)
            },
            || told.set(told.get() + 1),
        );
        assert_eq!(told.get(), 1);
    }
}
