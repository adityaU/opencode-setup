//! Notices ⌘ or ⌃ held down by itself, which plugins aren't told of. It asks macOS which modifiers are
//! down and how many keys and clicks there have been; never which keys.

use crate::chord::{Modifier, Modifiers};
use crate::session::in_front;
use axuielement::AXUIElement;
use objc2_core_graphics::{CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventType};
use std::time::{Duration, Instant};

/// Longer than it takes to press a known shortcut.
const DELAY: Duration = Duration::from_millis(350);
const IDLE: Duration = Duration::from_millis(50);
const HELD: Duration = Duration::from_millis(16);
const STATE: CGEventSourceStateID = CGEventSourceStateID::CombinedSessionState;

/// `tell` runs with what is held, again as that changes, and with nothing once it is over.
pub fn watch(app: AXUIElement, tell: impl Fn(Modifiers) + Send + 'static) {
    std::thread::spawn(move || {
        let mut hold = Hold::Up;
        loop {
            if let Some(held) = hold.look(Instant::now(), modifiers(), presses(), || in_front(&app)) {
                tell(held);
            }
            std::thread::sleep(if matches!(hold, Hold::Up) { IDLE } else { HELD });
        }
    });
}

fn modifiers() -> Modifiers {
    let flags = CGEventSource::flags_state(STATE);
    [
        (CGEventFlags::MaskCommand, Modifier::Cmd),
        (CGEventFlags::MaskControl, Modifier::Ctrl),
        (CGEventFlags::MaskAlternate, Modifier::Alt),
        (CGEventFlags::MaskShift, Modifier::Shift),
    ]
    .into_iter()
    .filter_map(|(flag, modifier)| flags.contains(flag).then_some(modifier))
    .collect()
}

/// Keys and clicks so far.
fn presses() -> u32 {
    [CGEventType::KeyDown, CGEventType::LeftMouseDown, CGEventType::RightMouseDown]
        .into_iter()
        .fold(0, |sum, kind| sum.wrapping_add(CGEventSource::counter_for_event_type(STATE, kind)))
}

#[derive(Debug, PartialEq, Eq)]
enum Hold {
    Up,
    /// Down, but maybe on the way to a shortcut.
    Waiting {
        since: Instant,
        presses: u32,
    },
    Shown {
        held: Modifiers,
        presses: u32,
    },
    /// A key or click came, so nothing more until all is up.
    Used,
}

impl Hold {
    /// One look at the keyboard; returns what to tell, if that changed.
    fn look(&mut self, now: Instant, held: Modifiers, count: u32, front: impl FnOnce() -> bool) -> Option<Modifiers> {
        let (next, told) = match *self {
            Self::Shown { .. } if !held.leads() => (Self::Up, Some(Modifiers::default())),
            _ if !held.leads() => (Self::Up, None),
            Self::Up => (Self::Waiting { since: now, presses: count }, None),
            Self::Waiting { presses, .. } if presses != count => (Self::Used, None),
            Self::Waiting { since, .. } if now.duration_since(since) < DELAY => return None,
            Self::Waiting { .. } if !front() => (Self::Used, None),
            Self::Waiting { presses, .. } => (Self::Shown { held, presses }, Some(held)),
            Self::Shown { presses, .. } if presses != count => (Self::Used, Some(Modifiers::default())),
            Self::Shown { held: before, .. } if before == held => return None,
            Self::Shown { presses, .. } => (Self::Shown { held, presses }, Some(held)),
            Self::Used => return None,
        };
        *self = next;
        told
    }
}

#[cfg(test)]
mod tests {
    use super::{DELAY, Hold};
    use crate::chord::{Modifier, Modifiers};
    use std::time::{Duration, Instant};

    /// What is told for looks at `(ms, held, presses)`.
    fn told(front: bool, looks: &[(u64, Modifiers, u32)]) -> Vec<Modifiers> {
        let (start, mut hold) = (Instant::now(), Hold::Up);
        looks
            .iter()
            .filter_map(|&(ms, held, count)| hold.look(start + Duration::from_millis(ms), held, count, || front))
            .collect()
    }

    #[test]
    fn holding() {
        let none = Modifiers::default();
        let cmd = none.with(Modifier::Cmd);
        let both = cmd.with(Modifier::Shift);
        let late = u64::try_from(DELAY.as_millis()).unwrap_or(u64::MAX);
        // Held, then ⇧ too, then let go
        let looks = [(0, cmd, 5), (100, cmd, 5), (late, cmd, 5), (late + 16, both, 5), (late + 32, none, 5)];
        assert_eq!(told(true, &looks), [cmd, both, none]);
        assert_eq!(told(false, &looks), []);
        // A quick ⌘C, still held after it
        assert_eq!(told(true, &[(0, cmd, 5), (90, cmd, 6), (late * 2, cmd, 6), (late * 3, none, 6)]), []);
        // A key ends it at once, and only once
        assert_eq!(told(true, &[(0, cmd, 5), (late, cmd, 5), (late + 16, cmd, 6), (late + 32, cmd, 6), (late + 48, none, 6)]), [cmd, none]);
    }
}
