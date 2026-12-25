//! The cursor on the texts of one column, and what is selected from it.

use crate::geometry::Rect;
use crate::protocol::{Area, Event};
use crate::scan::{self, Pane, Region, Scan, Text, Want};
use crate::text::{Block, Motion, Ruler, Selection};
use crate::wheel::{Way, Wheel};
use axuielement::{AXRange, AXUIElement, AXValue};
use std::ops::Range;
use std::time::{Duration, Instant};

/// Far enough for any conversation's start or end.
const EDGE: f64 = 2_000_000.0;
/// Texts read longer ago than this may have changed since, as an answer grows.
const FRESH: Duration = Duration::from_millis(1500);
const FRESH_NEAR_END: Duration = Duration::from_millis(250);

/// From screen points to the overlay's.
#[derive(Debug, Clone, Copy)]
pub struct Frame {
    window: Rect,
    scale: f64,
}

impl Frame {
    pub fn new(window: Rect, width: f64) -> Self {
        let scale = if width > 0.0 && window.w > 0.0 { width / window.w } else { 1.0 };
        Self { window, scale }
    }

    pub fn area(self, from: Rect) -> Area {
        [
            (from.x - self.window.x) * self.scale,
            (from.y - self.window.y) * self.scale,
            from.w * self.scale,
            from.h * self.scale,
        ]
    }
}

/// Measures texts by asking the app.
struct Drawn(Vec<AXUIElement>);

impl Drawn {
    fn ask(&self, block: usize, name: &str, parameter: &AXValue) -> Option<AXValue> {
        self.0.get(block)?.parameterized_attribute(name, parameter).ok()?
    }

    fn frame(&self, block: usize) -> Option<Rect> {
        self.0.get(block)?.rect_attribute("AXFrame").ok()?.map(scan::rect)
    }
}

impl Ruler for Drawn {
    fn line_of(&self, block: usize, unit: usize) -> Option<usize> {
        let unit = AXValue::from_i64(i64::try_from(unit).ok()?);
        usize::try_from(self.ask(block, "AXLineForIndex", &unit)?.as_i64()?).ok()
    }

    fn line_range(&self, block: usize, line: usize) -> Option<Range<usize>> {
        let line = AXValue::from_i64(i64::try_from(line).ok()?);
        let range = self.ask(block, "AXRangeForLine", &line)?.as_range()?;
        let start = usize::try_from(range.location).ok()?;
        Some(start..start + usize::try_from(range.length).ok()?)
    }

    fn bounds(&self, block: usize, units: Range<usize>) -> Option<Rect> {
        let range = AXRange {
            location: isize::try_from(units.start).ok()?,
            length: isize::try_from(units.end.saturating_sub(units.start)).ok()?,
        };
        let area = self.ask(block, "AXBoundsForRange", &AXValue::from_range(range)?)?.as_rect().map(scan::rect)?;
        // What is gone from the page is measured as nothing.
        (area.h > 0.0).then_some(area)
    }
}

/// Where the cursor starts.
pub enum Start<'a> {
    Middle,
    Text(&'a Text),
    Again(&'a Reading),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Select {
    /// Only the cursor shows.
    Nothing,
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Still,
    Moved,
    /// Its text is no longer on the page.
    Lost,
}

pub enum Outcome {
    Stay,
    Copy(String),
}

/// On its way to the first or last text: more of them may load there.
struct Trip {
    to: Motion,
    tries: u8,
}

pub struct Reading {
    frame: Frame,
    pub pane: Pane,
    clip: Rect,
    drawn: Drawn,
    selection: Selection,
    select: Select,
    /// `g` was pressed; another goes to the start.
    leader: bool,
    read_at: Instant,
    /// Where the cursor was at the last look, and since when.
    seen: Option<(Rect, Instant)>,
    trip: Option<Trip>,
}

/// The part of a column to scroll: the one picked while it is there, or else the largest.
pub fn scrolled(regions: &[Region], pane: Pane, picked: Option<(f64, f64)>) -> Option<Rect> {
    let here = || regions.iter().filter(|region| region.pane == pane).map(|region| region.area);
    let smallest = |a: &Rect, b: &Rect| a.area().total_cmp(&b.area());
    picked
        .and_then(|point| here().filter(|area| area.contains(point)).min_by(smallest))
        .or_else(|| here().max_by(smallest))
}

impl Reading {
    pub fn read(app: &AXUIElement, width: f64, pane: Pane, picked: Option<(f64, f64)>, start: &Start) -> Option<Self> {
        let Scan { window, texts, regions, panes, .. } = scan::scan(app, Want::AllText)?;
        let (pane, region) = match start {
            Start::Text(text) => (text.pane, text.region),
            Start::Again(old) if regions.iter().any(|region| region.area == old.clip) => (old.pane, Some(old.clip)),
            Start::Again(_) | Start::Middle => (pane, scrolled(&regions, pane, picked)),
        };
        let column = || panes.iter().find(|column| column.pane == pane).map(|column| column.area);
        let clip = region.or_else(column).unwrap_or(window);
        let texts: Vec<Text> =
            texts.into_iter().filter(|text| text.pane == pane && (region.is_none() || text.region == region)).collect();
        let find = |frame: Rect| texts.iter().position(|text| text.frame.is_near(frame));
        let first = match start {
            Start::Text(picked) => find(picked.frame)?,
            Start::Again(_) | Start::Middle => 0,
        };
        let moved = |old: &Self| {
            let ends = old.selection.ends();
            ends.map(|block| old.drawn.frame(block).and_then(find).map(|now| (block, now)))
        };
        let kept = match start {
            Start::Again(old) => Some((old, moved(old))),
            Start::Text(_) | Start::Middle => None,
        };
        let mut blocks = Vec::with_capacity(texts.len());
        let mut elements = Vec::with_capacity(texts.len());
        for text in texts {
            // Never empty: blank texts are not collected, so positions stay right.
            blocks.push(Block::new(text.value)?);
            elements.push(text.element);
        }
        let drawn = Drawn(elements);
        let selection = match &kept {
            Some((old, ends)) => old
                .selection
                .moved(blocks, |block| ends.iter().flatten().find_map(|&(was, now)| (was == block).then_some(now)))?,
            None => Selection::new(blocks, first)?,
        };
        let mut reading = Self {
            frame: Frame::new(window, width),
            pane,
            clip,
            drawn,
            selection,
            select: kept.as_ref().map_or(Select::Nothing, |(old, _)| old.select),
            leader: false,
            read_at: Instant::now(),
            seen: None,
            trip: None,
        };
        if matches!(start, Start::Middle) {
            reading.selection.begin(clip.center().1, &reading.drawn);
        }
        Some(reading)
    }

    pub fn selecting(&self) -> bool {
        self.select == Select::Text
    }

    /// Whether the texts should be read again before the cursor moves on.
    pub fn is_stale(&self) -> bool {
        let limit = if self.selection.near_end() { FRESH_NEAR_END } else { FRESH };
        self.read_at.elapsed() > limit
    }

    /// Continues what `old`, read before, was doing.
    pub fn resume(&mut self, old: Self) {
        self.leader = old.leader;
        self.trip = old.trip;
        self.seen = old.seen;
    }

    pub fn event(&self) -> Event {
        let place = |area: Rect| area.intersect(self.clip).map(|area| self.frame.area(area));
        let caret = self.selection.caret(&self.drawn).and_then(place);
        match self.select {
            Select::Nothing => {
                Event::Read { caret, block: self.selection.block(&self.drawn).and_then(|(_, area)| place(area)) }
            }
            Select::Text => {
                let areas = self.selection.areas(self.clip, &self.drawn);
                Event::Select {
                    lines: self.selection.lines(),
                    areas: areas.into_iter().map(|area| self.frame.area(area)).collect(),
                    caret,
                }
            }
        }
    }

    pub fn press(&mut self, key: &str, wheel: Option<&Wheel>) -> Outcome {
        let leader = std::mem::take(&mut self.leader);
        let half = self.clip.h / 2.0;
        let motion = match key {
            "h" | "ArrowLeft" => Motion::Left,
            "l" | "ArrowRight" => Motion::Right,
            "j" | "ArrowDown" => Motion::Down,
            "k" | "ArrowUp" => Motion::Up,
            "w" => Motion::WordNext,
            "b" => Motion::WordBack,
            "e" => Motion::WordEnd,
            "0" | "^" | "Home" => Motion::LineStart,
            "$" | "End" => Motion::LineEnd,
            "{" => Motion::BlockBack,
            "}" => Motion::BlockNext,
            "g" if leader => Motion::First,
            "G" => Motion::Last,
            "d" => return self.go(wheel, |on| on.jump(half)),
            "u" => return self.go(wheel, |on| on.jump(-half)),
            "g" => {
                self.leader = true;
                return Outcome::Stay;
            }
            "v" | "V" => {
                let lines = key == "V";
                if self.selecting() && self.selection.lines() == lines {
                    self.stop_selecting();
                } else {
                    self.select = Select::Text;
                    if self.selection.lines() != lines {
                        self.selection.toggle_lines();
                    }
                }
                return Outcome::Stay;
            }
            "o" if self.selecting() => {
                self.selection.swap_ends();
                return self.go(wheel, |_| {});
            }
            "Escape" => {
                self.stop_selecting();
                return Outcome::Stay;
            }
            "y" | "Enter" if self.selecting() => {
                let text = self.selection.text(&self.drawn);
                self.stop_selecting();
                return Outcome::Copy(text);
            }
            "y" => {
                return self
                    .selection
                    .block(&self.drawn)
                    .map_or(Outcome::Stay, |(text, _)| Outcome::Copy(text.to_owned()));
            }
            _ => return Outcome::Stay,
        };
        if matches!(motion, Motion::First | Motion::Last) {
            self.trip = Some(Trip { to: motion, tries: 6 });
        }
        self.go(wheel, |on| on.selection.apply(motion, &on.drawn))
    }

    fn stop_selecting(&mut self) {
        self.select = Select::Nothing;
        self.selection.restart();
    }

    fn jump(&mut self, by: f64) {
        if let Some(caret) = self.selection.caret(&self.drawn) {
            self.selection.reach(caret.center().1 + by, &self.drawn);
        }
    }

    /// Moves the cursor and scrolls so that it stays in the middle, where there is room.
    fn go(&mut self, wheel: Option<&Wheel>, step: impl FnOnce(&mut Self)) -> Outcome {
        const MARGIN: f64 = 40.0;
        let before = self.selection.caret(&self.drawn);
        step(self);
        if !self.selecting() {
            self.selection.restart();
        }
        let (Some(wheel), Some(before), Some(now)) = (wheel, before, self.selection.caret(&self.drawn)) else {
            return Outcome::Stay;
        };
        let off = now.center().1 - self.clip.center().1;
        let moved = now.y - before.y;
        let outside = now.y < self.clip.y + MARGIN || now.bottom() > self.clip.bottom() - MARGIN;
        if let Some(trip) = &self.trip {
            wheel.turn(self.clip, Way::Left(if trip.to == Motion::First { -EDGE } else { EDGE }));
        } else if outside || moved > 1.0 && off > 0.0 || moved < -1.0 && off < 0.0 {
            wheel.turn(self.clip, Way::Left(off));
        }
        Outcome::Stay
    }

    /// Looks where the cursor's text is now.
    pub fn look(&mut self) -> Look {
        let Some(now) = self.selection.caret(&self.drawn) else {
            return Look::Lost;
        };
        match self.seen {
            Some((last, _)) if (last.y - now.y).abs() < 0.5 && (last.x - now.x).abs() < 0.5 => Look::Still,
            _ => {
                self.seen = Some((now, Instant::now()));
                Look::Moved
            }
        }
    }

    /// How long the cursor's text has rested.
    pub fn rested(&self) -> Duration {
        self.seen.map_or(Duration::ZERO, |(_, since)| since.elapsed())
    }

    /// Takes the next leg of a trip to an end: `true` when the texts there must be read first.
    pub fn arrive(&mut self, wheel: Option<&Wheel>) -> bool {
        let Some(trip) = &mut self.trip else {
            return false;
        };
        let to = trip.to;
        trip.tries = trip.tries.saturating_sub(1);
        let last = trip.tries == 0;
        let before = self.selection.caret(&self.drawn);
        self.go(wheel, |on| on.selection.apply(to, &on.drawn));
        // Nothing further that way: this is the end.
        if last || self.selection.caret(&self.drawn) == before {
            self.trip = None;
        }
        self.trip.is_some()
    }

    pub fn travelling(&self) -> bool {
        self.trip.is_some()
    }

    /// Brings the cursor back into view after the page was scrolled away from it.
    pub fn stay_in_view(&mut self) -> bool {
        let Some(caret) = self.selection.caret(&self.drawn) else {
            return false;
        };
        if self.selecting() || caret.intersect(self.clip).is_some() {
            return false;
        }
        let y = if caret.y < self.clip.y { self.clip.y + caret.h } else { self.clip.bottom() - caret.h };
        self.selection.reach(y, &self.drawn);
        self.selection.restart();
        self.seen = None;
        true
    }
}
