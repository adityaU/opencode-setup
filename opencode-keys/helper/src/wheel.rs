//! Scrolls by turning the mouse wheel over a part of the window, in small steps so it glides.

use crate::geometry::Rect;
use core_graphics::event::{CGEvent, CGEventTapLocation, ScrollEventUnit};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::CGPoint;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

const FRAME: Duration = Duration::from_millis(8);
/// The share of the way left that each frame covers.
const EASE: f64 = 0.22;

/// Points; down is positive.
#[derive(Debug, Clone, Copy)]
pub enum Way {
    /// On top of what is left to go.
    More(f64),
    /// Instead of it: measured from where the page is now.
    Left(f64),
}

impl Way {
    fn after(self, left: f64) -> f64 {
        match self {
            // Turning back drops the rest.
            Self::More(by) if by.signum() == left.signum() => left + by,
            Self::More(by) | Self::Left(by) => by,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Turn {
    over: Rect,
    way: Way,
}

pub struct Wheel(Sender<Turn>);

impl Wheel {
    pub fn start() -> Self {
        let (turns, inbox) = channel();
        std::thread::spawn(move || glide(&inbox));
        Self(turns)
    }

    pub fn turn(&self, over: Rect, way: Way) {
        // Fails only once the thread is gone, as the helper stops.
        let _ = self.0.send(Turn { over, way });
    }
}

fn glide(inbox: &Receiver<Turn>) {
    while let Ok(Turn { mut over, way }) = inbox.recv() {
        let mut left = way.after(0.0);
        while left.abs() >= 1.0 {
            let step = if left.abs() < 4.0 { left } else { left * EASE };
            let step = step.signum() * step.abs().max(1.0).round();
            post(over, step);
            left -= step;
            match inbox.recv_timeout(FRAME) {
                Ok(turn) => {
                    over = turn.over;
                    left = turn.way.after(left);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

#[allow(clippy::cast_possible_truncation)] // A float cast saturates, and steps are screens at most.
fn post(over: Rect, step: f64) {
    let Ok(source) = CGEventSource::new(CGEventSourceStateID::HIDSystemState) else {
        return;
    };
    let Ok(event) = CGEvent::new_scroll_event(source, ScrollEventUnit::PIXEL, 1, -(step as i32), 0, 0) else {
        return;
    };
    // The wheel turns whatever is under the pointer, so the pointer moves there unless it already is.
    let pointer = event.location();
    if !over.contains((pointer.x, pointer.y)) {
        let (x, y) = over.center();
        event.set_location(CGPoint::new(x, y));
    }
    event.post(CGEventTapLocation::HID);
}
