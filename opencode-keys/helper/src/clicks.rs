//! The last click of the mouse, and where the pointer is.

use crate::geometry::Rect;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource as Source, CGEventSourceStateID as State};
use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGEventType};

/// What a click does happens within this many seconds.
const FRESH: f64 = 0.6;

pub fn is_fresh() -> bool {
    CGEventSource::seconds_since_last_event_type(CGEventSourceStateID::CombinedSessionState, CGEventType::LeftMouseDown) < FRESH
}

pub fn was_in(area: Rect) -> bool {
    pointer().is_some_and(|at| area.contains(at))
}

pub fn pointer() -> Option<(f64, f64)> {
    let at = Source::new(State::CombinedSessionState).and_then(CGEvent::new).ok()?.location();
    Some((at.x, at.y))
}
