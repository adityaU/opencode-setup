//! Turns the mouse wheel over a part of the window. The app scrolls by exactly as much, at once.

use crate::geometry::Rect;
use core_graphics::event::{CGEvent, CGEventTapLocation, ScrollEventUnit};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::CGPoint;

/// How far to go, in points; more than zero is towards the end.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Way {
    Down(f64),
    Right(f64),
}

/// How far a turn of `by` really goes: whole points, away from zero so that nothing stays half hidden.
pub fn turned(by: f64) -> f64 {
    f64::from(whole(by))
}

/// Where to turn: under the pointer if that scrolls `area`, and none of the parts `inner` in it.
fn point(area: Rect, inner: &[Rect], pointer: (f64, f64)) -> (f64, f64) {
    /// Clear of the edge, where the window is resized and not scrolled.
    const EDGE: f64 = 24.0;
    /// Room around the inner parts.
    const NEAR: f64 = 4.0;
    const HEIGHTS: [f64; 5] = [0.5, 0.3, 0.7, 0.15, 0.85];
    let is_clear = |at: (f64, f64)| !inner.iter().any(|inner| inner.grown(NEAR, NEAR).contains(at));
    let sides = [area.center().0, area.right() - EDGE, area.x + EDGE];
    let places = sides.into_iter().flat_map(|x| HEIGHTS.map(|share| (x, area.y + area.h * share)));
    Some(pointer)
        .filter(|&at| area.contains(at))
        .into_iter()
        .chain(places)
        .find(|&at| is_clear(at))
        .unwrap_or((area.x + EDGE, area.center().1))
}

/// Scrolls `area`, and none of the parts `inner` in it.
pub fn turn(area: Rect, inner: &[Rect], way: Way) {
    let (down, right) = match way {
        Way::Down(by) => (whole(by), 0),
        Way::Right(by) => (0, whole(by)),
    };
    if (down, right) == (0, 0) {
        return;
    }
    let Ok(source) = CGEventSource::new(CGEventSourceStateID::HIDSystemState) else {
        return;
    };
    let Ok(event) = CGEvent::new_scroll_event(source, ScrollEventUnit::PIXEL, 2, -down, -right, 0) else {
        return;
    };
    // The wheel turns whatever is under the pointer, so the event says it is there unless it already is.
    let pointer = event.location();
    let to = point(area, inner, (pointer.x, pointer.y));
    if to != (pointer.x, pointer.y) {
        event.set_location(CGPoint::new(to.0, to.1));
    }
    // Further down, the system takes a few hundredths of a second to accept it
    event.post(CGEventTapLocation::Session);
}

#[expect(clippy::cast_possible_truncation, reason = "a float cast saturates")]
fn whole(by: f64) -> i32 {
    (by.abs().ceil() * by.signum()) as i32
}

#[cfg(test)]
mod tests {
    use super::{point, whole};
    use crate::geometry::Rect;

    #[test]
    fn keeps_off_inner_parts() {
        let area = Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 };
        assert_eq!(point(area, &[], (20.0, 30.0)), (20.0, 30.0));
        assert_eq!(point(area, &[], (200.0, 30.0)), (50.0, 50.0));
        let inner = [Rect { x: 10.0, y: 40.0, w: 80.0, h: 20.0 }];
        assert_eq!(point(area, &inner, (20.0, 45.0)), (50.0, 30.0));
        assert_eq!(point(area, &inner, (20.0, 10.0)), (20.0, 10.0));
        let all = [Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 }];
        assert_eq!(point(area, &all, (20.0, 10.0)), (24.0, 50.0));
    }

    #[test]
    fn rounds_away_from_zero() {
        assert_eq!([whole(0.2), whole(-0.2), whole(3.0), whole(0.0)], [1, -1, 3, 0]);
    }
}
