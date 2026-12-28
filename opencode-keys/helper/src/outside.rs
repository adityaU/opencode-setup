//! Notices a click or a scroll beside the message box while the keyboard is in it. The app leaves the keyboard
//! there and tells plugins nothing. It asks macOS how many clicks and turns of the wheel there have been, and
//! where the pointer is after one.

use crate::clicks;
use crate::geometry::Rect;
use crate::scan;
use crate::session::in_front;
use axuielement::AXUIElement;
use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGEventType, CGMouseButton};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

const STATE: CGEventSourceStateID = CGEventSourceStateID::CombinedSessionState;
const POLL: Duration = Duration::from_millis(50);
/// A trackpad goes on scrolling after the fingers left it. Only after such a pause is it a new scroll, so that
/// going back to the message box isn't undone by the end of the last one.
const PAUSE: Duration = Duration::from_millis(250);

pub struct Watch(Sender<bool>);

impl Watch {
    /// `left` runs after each such click or at the start of a scroll, while the watch is on and the app is in front.
    /// It is told whether that was right above the box.
    pub fn start(app: AXUIElement, left: impl Fn(bool) + Send + 'static) -> Self {
        let (switch, inbox) = channel();
        std::thread::spawn(move || poll(&inbox, &app, left));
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
    wheel: u32,
}

impl Counts {
    fn now() -> Self {
        let count = |kind| CGEventSource::counter_for_event_type(STATE, kind);
        Self { clicks: count(CGEventType::LeftMouseDown), wheel: count(CGEventType::ScrollWheel) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gesture {
    Click,
    Scroll,
}

struct Gestures {
    last: Counts,
    turned: Option<Instant>,
}

impl Gestures {
    /// `turned` is when the wheel last did.
    const fn new(last: Counts, turned: Option<Instant>) -> Self {
        Self { last, turned }
    }

    /// What began since the last look.
    fn look(&mut self, now: Counts, at: Instant) -> Option<Gesture> {
        let last = std::mem::replace(&mut self.last, now);
        let turned = now.wheel != last.wheel;
        let before = if turned { self.turned.replace(at) } else { self.turned };
        if now.clicks != last.clicks {
            Some(Gesture::Click)
        } else if turned && before.is_none_or(|before| at.saturating_duration_since(before) > PAUSE) {
            Some(Gesture::Scroll)
        } else {
            None
        }
    }
}

fn last_turn() -> Option<Instant> {
    let ago = CGEventSource::seconds_since_last_event_type(STATE, CGEventType::ScrollWheel);
    Instant::now().checked_sub(Duration::try_from_secs_f64(ago).ok()?)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Place {
    /// Where the message box lists commands and files.
    Above,
    Elsewhere,
}

/// Where in the window the pointer is, when it isn't on the message box.
fn beside(app: &AXUIElement) -> Option<Place> {
    /// How high such a list gets.
    const LIST: f64 = 320.0;
    if !in_front(app) {
        return None;
    }
    let at = clicks::pointer()?;
    let composer = scan::composer(app)?;
    if composer.contains(at) || !scan::window_area(app)?.contains(at) {
        return None;
    }
    let list = Rect { y: composer.y - LIST, h: LIST, ..composer };
    Some(if list.contains(at) { Place::Above } else { Place::Elsewhere })
}

fn poll(inbox: &Receiver<bool>, app: &AXUIElement, left: impl Fn(bool)) {
    let mut watched: Option<Gestures> = None;
    // A click counts once the button is up: a drag selects text, and what was clicked may take the keyboard
    let mut clicked: Option<Place> = None;
    loop {
        let next = if watched.is_some() {
            match inbox.recv_timeout(POLL) {
                Ok(next) => Some(next),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            let Ok(next) = inbox.recv() else { return };
            Some(next)
        };
        match next {
            Some(false) => watched = None,
            Some(true) if watched.is_none() => watched = Some(Gestures::new(Counts::now(), last_turn())),
            _ => {}
        }
        let Some(gestures) = &mut watched else {
            clicked = None;
            continue;
        };
        if !CGEventSource::button_state(STATE, CGMouseButton::Left)
            && let Some(place) = clicked.take()
        {
            left(place == Place::Above);
        }
        match gestures.look(Counts::now(), Instant::now()) {
            Some(Gesture::Click) => clicked = beside(app),
            Some(Gesture::Scroll) => {
                if let Some(place) = beside(app) {
                    left(place == Place::Above);
                }
            }
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Counts, Gesture, Gestures};
    use std::time::{Duration, Instant};

    #[test]
    fn the_end_of_a_scroll_is_no_new_one() {
        let start = Instant::now();
        let mut gestures = Gestures::new(Counts { clicks: 0, wheel: 5 }, Some(start));
        let mut look = |ms, clicks, wheel| gestures.look(Counts { clicks, wheel }, start + Duration::from_millis(ms));
        assert_eq!(look(50, 0, 6), None);
        assert_eq!(look(250, 0, 7), None);
        assert_eq!(look(600, 0, 7), None);
        assert_eq!(look(650, 0, 8), Some(Gesture::Scroll));
        assert_eq!(look(700, 0, 9), None);
        assert_eq!(look(750, 1, 9), Some(Gesture::Click));
    }
}
