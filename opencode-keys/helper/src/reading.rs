//! The cursor on the lines of one column as they are drawn, and what is selected from there.
//!
//! The lines in view are read ahead of the keys, with a screen more on both sides. So a key only looks up
//! where it leads, and the app is asked again just where the page has changed.

use crate::fold::Around;
use crate::geometry::Rect;
use crate::grid::{self, Motion, Row, Ruler, Run, Spot};
use crate::guess;
use crate::protocol::{Area, Event};
use crate::scan::{self, Click, Letters, Link, Pane, Region, Scan, Text, Want, is_within};
use crate::wheel::{self, Way};
use axuielement::{AXRange, AXUIElement, AXValue};
use std::ops::Range;
use std::thread::sleep;
use std::time::{Duration, Instant};

/// Far enough for any conversation's start or end.
const EDGE: f64 = 2_000_000.0;
/// Where there is no text to move to, the page goes on by this much, and at most so often.
const STEP: f64 = 66.0;
const MAX_STEPS: usize = 30;
/// Kept between the cursor and the edge while there is more to scroll to: two lines.
const MARGIN: f64 = 40.0;
/// A header over the top of the conversation starts at most this far down.
const HEADER: f64 = 40.0;
/// Smaller differences are rounding.
const SLACK: f64 = 1.0;
/// The app shows any other way of scrolling in its next frames, or not at all.
const SHOWN: Duration = Duration::from_millis(80);
/// It tells where its texts are after a turn of the wheel by then, or the wheel turned something else.
const TURNED: Duration = Duration::from_millis(250);
const GLANCE: Duration = Duration::from_millis(1);
/// More than what the app leaves over at an end of the page. If this doesn't scroll, the wheel turns something else.
const LEFT_OVER: f64 = 60.0;
/// The way to the first or last text ends once nothing has come for so long, and after this in all.
const STILL: Duration = Duration::from_millis(700);
const LONGEST: Duration = Duration::from_millis(4000);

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

struct Piece {
    element: AXUIElement,
    value: String,
    frame: Rect,
    letters: Letters,
    /// By its place in `Reading::controls`.
    control: Option<usize>,
    links: Vec<Link>,
}

/// Measures texts by asking the app.
struct Drawn(Vec<Piece>);

impl Drawn {
    fn frame(&self, text: usize) -> Option<Rect> {
        frame(&self.0.get(text)?.element)
    }
}

fn frame(element: &AXUIElement) -> Option<Rect> {
    element.rect_attribute("AXFrame").ok()?.map(scan::rect)
}

fn ask(element: &AXUIElement, name: &str, parameter: &AXValue) -> Option<AXValue> {
    element.parameterized_attribute(name, parameter).ok()?
}

fn bounds(element: &AXUIElement, units: &Range<usize>) -> Option<Rect> {
    let range = AXRange { location: isize::try_from(units.start).ok()?, length: isize::try_from(units.len()).ok()? };
    let area = ask(element, "AXBoundsForRange", &AXValue::from_range(range)?)?.as_rect().map(scan::rect)?;
    // What is gone from the page is measured as nothing.
    (area.h > 0.0).then_some(area)
}

impl Ruler for Drawn {
    fn bounds(&self, text: usize, units: Range<usize>) -> Option<Rect> {
        let piece = self.0.get(text)?;
        let all = || frame(&piece.element).filter(|area| area.h > 0.0);
        match piece.letters {
            Letters::Told => bounds(&piece.element, &units),
            Letters::Guessed => all().and_then(|all| guess::bounds(&piece.value, all, &units)),
            Letters::Unknown => all(),
        }
    }
}

/// Cuts a text at its units, from the start on.
struct Cutter<'a> {
    left: &'a str,
    unit: usize,
}

impl<'a> Cutter<'a> {
    fn new(text: &'a str) -> Self {
        Self { left: text, unit: 0 }
    }

    fn skip(&mut self, to: usize) -> &'a str {
        let mut end = self.left.len();
        for (byte, c) in self.left.char_indices() {
            if self.unit >= to {
                end = byte;
                break;
            }
            self.unit += c.len_utf16();
        }
        let (cut, left) = self.left.split_at_checked(end).unwrap_or((self.left, ""));
        self.left = left;
        cut
    }

    fn cut(&mut self, units: &Range<usize>) -> &'a str {
        self.skip(units.start);
        self.skip(units.end)
    }
}

/// The lines of a text between two heights.
fn lines(index: usize, piece: &mut Piece, band: Rect) -> Vec<Run> {
    let number = |value: usize| i64::try_from(value).ok().map(AXValue::from_i64);
    let units = piece.value.encode_utf16().count();
    if piece.letters == Letters::Guessed
        && let Some(area) = guess::bounds(&piece.value, piece.frame, &(0..units))
    {
        return vec![Run::new(index, 0..units, area, &piece.value)];
    }
    let last = number(units.saturating_sub(1))
        .filter(|_| piece.letters == Letters::Told)
        .and_then(|at| ask(&piece.element, "AXLineForIndex", &at)?.as_i64())
        .and_then(|line| u32::try_from(line).ok());
    let Some(last) = last else {
        piece.letters = Letters::Unknown;
        return vec![Run::new(index, 0..units, piece.frame, "x")];
    };
    let height = piece.frame.h / (f64::from(last) + 1.0);
    let mut cutter = Cutter::new(&piece.value);
    let mut runs = Vec::new();
    for line in 0..=last {
        // Lines are nearly of one height, so most out of reach need no asking
        let guess = piece.frame.y + height * f64::from(line);
        if guess + height * 4.0 < band.y {
            continue;
        }
        if guess - height * 4.0 > band.bottom() {
            break;
        }
        let Some(range) = ask(&piece.element, "AXRangeForLine", &AXValue::from_i64(i64::from(line))).and_then(|range| range.as_range())
        else {
            break;
        };
        let (Ok(start), Ok(length)) = (usize::try_from(range.location), usize::try_from(range.length)) else { break };
        let units = start..start + length;
        let text = cutter.cut(&units);
        // An empty line has no size
        if let Some(area) = bounds(&piece.element, &units) {
            runs.push(Run::new(index, units, area, text));
        }
    }
    runs
}

/// Where the cursor starts.
pub enum Start<'a> {
    /// At the last line in view, as in the terminal.
    Bottom,
    Text(&'a Text),
}

pub enum Outcome {
    Stay,
    Copy(String),
    /// Click where the cursor is.
    Click,
}

/// The other end of a selection.
#[derive(Debug, Clone, Copy)]
struct Anchor {
    text: usize,
    unit: usize,
    lines: bool,
}

/// On the way to the first or last text: more of them may load there.
#[derive(Debug, Clone, Copy)]
struct Trip {
    down: bool,
    since: Instant,
    /// When something last came.
    moved: Instant,
}

/// The wheel was turned and the lines here are where that puts them; the app tells so a little later.
#[derive(Debug, Clone, Copy)]
struct Turn {
    since: Instant,
    /// How far up the cursor's line goes.
    by: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wheel {
    Works,
    /// Its turns move nothing here, as when another window is in front of the column.
    Fails,
}

pub struct Reading {
    frame: Frame,
    pub pane: Pane,
    /// The part of the column that shows, without the header over it.
    clip: Rect,
    /// How much a header covers.
    covered: f64,
    region: Option<usize>,
    regions: Vec<Region>,
    controls: Vec<AXUIElement>,
    drawn: Drawn,
    rows: Vec<Row>,
    /// Lines are known between these heights.
    band: Rect,
    at: Spot,
    /// Where the cursor was last seen.
    seen: Rect,
    /// The place Up and Down keep to.
    x: Option<f64>,
    anchor: Option<Anchor>,
    /// `g` was pressed; another goes to the start.
    leader: bool,
    trip: Option<Trip>,
    turn: Option<Turn>,
    wheel: Wheel,
    /// The column went no further down, or up, while it was there and as high.
    end: Option<(bool, Rect)>,
    read_at: Instant,
    moved_at: Instant,
    /// The height of all there is in the column, to notice when some is added.
    length: f64,
    /// The column is changing its size, so its texts must be read again once they rest.
    reshaped: bool,
    /// The app has the keyboard, so its window gets what the wheel does.
    pub front: bool,
}

/// The part of a column to scroll: the one picked while it is there, or else the largest.
pub fn scrolled(regions: &[Region], pane: Pane, picked: Option<Rect>) -> Option<usize> {
    let here = || regions.iter().enumerate().filter(|(_, region)| region.pane == pane && region.is_tall());
    picked
        .and_then(|picked| here().find(|(_, region)| region.area.is_near(picked)))
        .or_else(|| here().max_by(|(_, a), (_, b)| a.area.area().total_cmp(&b.area.area())))
        .map(|(at, _)| at)
}

/// The rows of one scrolling part, with those of the parts in it where they are.
fn arrange(runs: &mut [Vec<Run>], regions: &[Region], of: Option<usize>, slot: usize) -> Vec<Row> {
    let own = runs.get_mut(slot).map(std::mem::take).unwrap_or_default();
    let boxed = if slot == 0 { None } else { of };
    let mut groups: Vec<(f64, Vec<Row>)> = grid::rows(own, boxed).into_iter().map(|row| (row.area.y, vec![row])).collect();
    for (inner, region) in regions.iter().enumerate() {
        if region.outer == of && of != Some(inner) {
            let rows = arrange(runs, regions, Some(inner), inner + 1);
            if !rows.is_empty() {
                groups.push((region.frame.y, rows));
            }
        }
    }
    groups.sort_by(|(a, _), (b, _)| a.total_cmp(b));
    groups.into_iter().flat_map(|(_, rows)| rows).collect()
}

struct Page {
    frame: Frame,
    pane: Pane,
    clip: Rect,
    covered: f64,
    region: Option<usize>,
    regions: Vec<Region>,
    controls: Vec<AXUIElement>,
    drawn: Drawn,
    rows: Vec<Row>,
    band: Rect,
    length: f64,
}

impl Page {
    /// `above` and `below` tell how far beyond the view to read; a screen by default.
    fn read(app: &AXUIElement, width: f64, pane: Pane, picked: Option<Rect>, reach: Option<(f64, f64)>) -> Option<Self> {
        const USUAL: f64 = 700.0;
        let (above, below) = reach.unwrap_or((USUAL, USUAL));
        let Scan { window, texts, regions, controls, loose, panes, .. } = scan::scan(app, Want::Near { pane, above, below })?;
        let region = scrolled(&regions, pane, picked);
        let around = region.and_then(|at| regions.get(at));
        let column = || panes.iter().find(|column| column.pane == pane).map(|column| column.area);
        let whole = around.map(|region| region.area).or_else(column).unwrap_or(window);
        let covered = loose
            .iter()
            .filter(|area| area.intersect(whole).is_some() && area.y < whole.y + HEADER && area.bottom() < whole.center().1)
            .map(|area| area.bottom() - whole.y)
            .fold(0.0, f64::max);
        let clip = Rect { y: whole.y + covered, h: whole.h - covered, ..whole };
        let band = whole.grown(above, below);
        let length = around.map_or(0.0, |region| length(&region.element));
        // By scrolling part, those by themselves first
        let mut runs: Vec<Vec<Run>> = std::iter::repeat_with(Vec::new).take(regions.len() + 1).collect();
        let mut pieces = Vec::with_capacity(texts.len());
        for text in texts {
            if text.pane != pane || region.is_some_and(|around| !is_within(&regions, text.within, around)) {
                continue;
            }
            let boxed = text.within.filter(|&at| Some(at) != region);
            let near = boxed.and_then(|at| regions.get(at)).map_or(band, |inner| {
                inner.frame.grown(inner.frame.h, inner.frame.h).intersect(band).unwrap_or_default()
            });
            let Text { element, value, frame, control, letters, links, .. } = text;
            let mut piece = Piece { element, value, frame, letters, control, links };
            let found = lines(pieces.len(), &mut piece, near);
            if let Some(slot) = runs.get_mut(boxed.map_or(0, |at| at + 1)) {
                slot.extend(found);
            }
            pieces.push(piece);
        }
        let rows = arrange(&mut runs, &regions, region, 0);
        let frame = Frame::new(window, width);
        Some(Self { frame, pane, clip, covered, region, regions, controls, drawn: Drawn(pieces), rows, band, length })
    }
}

/// How high all is that scrolls in an element.
fn length(element: &AXUIElement) -> f64 {
    content(element).map_or(0.0, |all| all.h)
}

fn content(element: &AXUIElement) -> Option<Rect> {
    frame(element.children().ok()?.first()?)
}

impl Reading {
    pub fn read(app: &AXUIElement, width: f64, pane: Pane, picked: Option<Rect>, start: &Start) -> Option<Self> {
        let (pane, picked) = match start {
            Start::Bottom => (pane, picked),
            Start::Text(text) => (text.pane, text.region),
        };
        let read = Page::read(app, width, pane, picked, None)?;
        let at = match start {
            Start::Bottom => {
                let within = |row: &Row| is_shown(&read.regions, read.clip, row);
                grid::nearest(&read.rows, read.clip.bottom(), read.clip.x, within, &read.drawn)?
            }
            Start::Text(text) => {
                let index = read.drawn.0.iter().position(|piece| piece.frame.is_near(text.frame))?;
                grid::find(&read.rows, index, 0)?
            }
        };
        let Page { frame, pane, clip, covered, region, regions, controls, drawn, rows, band, length } = read;
        let now = Instant::now();
        let mut reading = Self {
            frame,
            pane,
            clip,
            covered,
            region,
            regions,
            controls,
            drawn,
            rows,
            band,
            at,
            seen: Rect::default(),
            x: None,
            anchor: None,
            leader: false,
            trip: None,
            turn: None,
            wheel: Wheel::Works,
            end: None,
            read_at: now,
            moved_at: now,
            length,
            reshaped: false,
            front: true,
        };
        reading.seen = reading.caret()?;
        Some(reading)
    }

    /// Reads the lines again with the cursor where it is. `false` when there are none.
    pub fn reread(&mut self, app: &AXUIElement) -> bool {
        const USUAL: f64 = 700.0;
        self.settle();
        let place = |text: usize| self.drawn.frame(text);
        let here = self.units().and_then(|(text, units)| Some((place(text)?, units.start)));
        let there = self.anchor.and_then(|anchor| Some((anchor, place(anchor.text)?)));
        // What is selected must all be known
        let reach = there.map(|(_, area)| {
            ((self.clip.y - area.y).max(0.0) + USUAL, (area.bottom() - self.clip.bottom()).max(0.0) + USUAL)
        });
        let picked = self.region.and_then(|at| self.regions.get(at)).map(|region| region.area);
        let width = self.frame.scale * self.frame.window.w;
        let Some(page) = Page::read(app, width, self.pane, picked, reach) else { return false };
        let find = |area: Rect| page.drawn.0.iter().position(|piece| piece.frame.is_near(area));
        let kept = here.and_then(|(area, unit)| grid::find(&page.rows, find(area)?, unit));
        let anchor = there.and_then(|(anchor, area)| Some(Anchor { text: find(area)?, ..anchor }));
        let x = self.x.unwrap_or(self.seen.x);
        let nearest = || {
            let within = |row: &Row| is_shown(&page.regions, page.clip, row);
            grid::nearest(&page.rows, self.seen.y.max(page.clip.y), x, within, &page.drawn)
        };
        let Some(at) = kept.or_else(nearest) else { return false };
        let Page { frame, clip, covered, region, regions, controls, drawn, rows, band, length, .. } = page;
        *self = Self {
            frame,
            pane: self.pane,
            clip,
            covered,
            region,
            regions,
            controls,
            drawn,
            rows,
            band,
            at,
            seen: self.seen,
            x: self.x,
            anchor,
            leader: self.leader,
            trip: self.trip,
            turn: None,
            wheel: self.wheel,
            end: self.end,
            read_at: Instant::now(),
            moved_at: self.moved_at,
            length,
            reshaped: false,
            front: self.front,
        };
        if let Some(caret) = self.caret() {
            self.seen = caret;
        }
        true
    }

    pub fn selecting(&self) -> bool {
        self.anchor.is_some()
    }

    fn units(&self) -> Option<(usize, Range<usize>)> {
        grid::units(&self.rows, self.at)
    }

    fn caret(&self) -> Option<Rect> {
        const LETTER: f64 = 8.0;
        let (text, units) = self.units()?;
        let most = if self.drawn.0.get(text)?.letters == Letters::Unknown { LETTER } else { f64::MAX };
        self.drawn.bounds(text, units).map(|area| Rect { w: area.w.clamp(2.0, most), ..area })
    }

    fn row(&self) -> Option<&Row> {
        self.rows.get(self.at.row)
    }

    fn boxed(&self) -> Option<Rect> {
        self.regions.get(self.row()?.boxed?).map(|region| region.area)
    }

    /// The part of an area in the cursor's row that shows.
    fn in_view(&self, area: Rect) -> Option<Rect> {
        let clip = match self.boxed() {
            Some(within) => within.intersect(self.clip)?,
            None => self.clip,
        };
        area.intersect(clip)
    }

    fn anchor_spot(&self) -> Option<(Spot, bool)> {
        let anchor = self.anchor?;
        Some((grid::find(&self.rows, anchor.text, anchor.unit)?, anchor.lines))
    }

    pub fn event(&self) -> Event {
        let caret = self.in_view(self.seen).map(|area| self.frame.area(area));
        let Some((from, lines)) = self.anchor_spot() else { return Event::Read { caret } };
        let areas = grid::between(&self.rows, from, self.at, lines)
            .filter(|(row, ..)| row.area.intersect(self.clip).is_some())
            .filter_map(|(row, run, units)| {
                let area = if units == run.units { run.area } else { self.drawn.bounds(run.text, units)? };
                let within = row.boxed.and_then(|at| self.regions.get(at)).map_or(self.clip, |region| region.area);
                area.intersect(within)?.intersect(self.clip)
            })
            .map(|area| self.frame.area(area))
            .collect();
        Event::Select { lines, areas, caret }
    }

    pub fn press(&mut self, app: &AXUIElement, key: &str) -> Outcome {
        let leader = std::mem::take(&mut self.leader);
        self.trip = None;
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
            "g" if leader => return self.set_out(app, false),
            "G" => return self.set_out(app, true),
            "g" => {
                self.leader = true;
                return Outcome::Stay;
            }
            "d" => return self.page(app, true),
            "u" => return self.page(app, false),
            "v" | "V" => return self.select(key == "V"),
            "o" => return self.swap_ends(app),
            "Escape" => {
                self.anchor = None;
                return Outcome::Stay;
            }
            "y" => return self.yank(),
            "Enter" if !self.selecting() => return Outcome::Click,
            _ => return Outcome::Stay,
        };
        self.travel(app, motion);
        Outcome::Stay
    }

    fn select(&mut self, lines: bool) -> Outcome {
        self.anchor = match self.anchor {
            Some(anchor) if anchor.lines == lines => None,
            Some(anchor) => Some(Anchor { lines, ..anchor }),
            None => self.units().map(|(text, units)| Anchor { text, unit: units.start, lines }),
        };
        Outcome::Stay
    }

    fn swap_ends(&mut self, app: &AXUIElement) -> Outcome {
        if let (Some((to, lines)), Some((text, units))) = (self.anchor_spot(), self.units()) {
            self.anchor = Some(Anchor { text, unit: units.start, lines });
            self.place(to, None);
            self.reveal(true);
            self.reveal(false);
            self.refill(app);
        }
        Outcome::Stay
    }

    /// The selected text, or else the whole text the cursor is in, with all of a tool call's header.
    fn yank(&mut self) -> Outcome {
        let value = |text: usize| self.drawn.0.get(text).map(|piece| piece.value.as_str());
        let Some((from, lines)) = self.anchor_spot() else {
            let Some(piece) = self.units().and_then(|(text, _)| self.drawn.0.get(text)) else { return Outcome::Stay };
            let parts = self.drawn.0.iter().filter(|part| part.control.is_some() && part.control == piece.control);
            let all = parts.map(|part| part.value.as_str()).collect::<Vec<_>>().join(" ");
            return Outcome::Copy(if all.is_empty() { piece.value.trim_end().to_owned() } else { all });
        };
        let mut out = String::new();
        let mut before: Option<(usize, usize, f64)> = None;
        for (row, run, units) in grid::between(&self.rows, from, self.at, lines) {
            let start = match before {
                // The next line of one text goes on where the last one ended
                Some((text, end, _)) if text == run.text => end.min(units.start),
                Some((.., y)) => {
                    out.truncate(out.trim_end().len());
                    out.push(if (y - row.area.y).abs() < SLACK { ' ' } else { '\n' });
                    units.start
                }
                None => units.start,
            };
            if let Some(text) = value(run.text) {
                out.push_str(Cutter::new(text).cut(&(start..units.end)));
            }
            before = Some((run.text, units.end, row.area.y));
        }
        self.anchor = None;
        out.truncate(out.trim_end().len());
        Outcome::Copy(out)
    }

    /// What a click where the cursor is presses.
    pub fn target(&self) -> Option<Click<&AXUIElement>> {
        let (text, _) = self.units()?;
        let piece = self.drawn.0.get(text)?;
        let link = piece.links.iter().find(|link| link_area(link).contains(self.seen.center()));
        link.map(|link| &link.element).or_else(|| self.controls.get(piece.control?)).map(Click::Press)
    }

    /// Where the cursor is, on the screen.
    pub fn center(&self) -> (f64, f64) {
        self.seen.center()
    }

    fn place(&mut self, to: Spot, x: Option<f64>) {
        self.at = to;
        self.x = x;
        if let Some(caret) = self.caret() {
            self.seen = caret;
        }
    }

    // ── Folding ─────────────────────────────────────────────────────

    /// The steps and the turn the cursor is in.
    pub fn around(&mut self, app: &AXUIElement) -> Option<Around> {
        if self.selecting() {
            return None;
        }
        let read = |on: &Self| Around::read(&on.drawn.0.get(on.units()?.0)?.element, on.clip.y);
        // A running reply draws its last text anew all the time
        read(self).or_else(|| if self.reread(app) { read(self) } else { None })
    }

    /// Puts the cursor on the first text from this height on.
    pub fn land(&mut self, app: &AXUIElement, y: f64) {
        if !self.reread(app) {
            return;
        }
        let below = |row: &Row| row.area.y >= y - SLACK;
        if let Some(to) = grid::nearest(&self.rows, y, self.clip.x, below, &self.drawn) {
            self.place(to, None);
            self.reveal(false);
            self.reveal(true);
        }
    }

    // ── Moving ──────────────────────────────────────────────────────

    /// Goes where a key leads; the page scrolls on where that is out of view.
    fn travel(&mut self, app: &AXUIElement, motion: Motion) {
        if !self.sync() && !self.reread(app) {
            return;
        }
        let x = self.x.unwrap_or(self.seen.x);
        let keep = motion.is_vertical().then_some(x);
        let mut again = true;
        for _ in 0..MAX_STEPS {
            match grid::step(&self.rows, self.at, motion, x, &self.drawn) {
                Some(to) if !again || self.is_there(to) => {
                    self.place(to, keep);
                    self.reveal(motion.is_onward());
                    return;
                }
                // The page may have changed there, or gone on
                _ if again => {
                    again = false;
                    if !self.reread(app) {
                        return;
                    }
                }
                _ => {
                    let by = if motion.is_onward() { STEP } else { -STEP };
                    if !self.scroll(by) || !self.reread(app) {
                        return;
                    }
                }
            }
        }
    }

    /// Whether a line is still drawn where it was read.
    fn is_there(&self, to: Spot) -> bool {
        if self.turn.is_some() {
            return true;
        }
        let Some((text, units)) = grid::units(&self.rows, to) else { return false };
        let run = self.rows.get(to.row).and_then(|row| row.runs.iter().find(|run| run.text == text && run.units.contains(&units.start)));
        run.is_some_and(|run| self.drawn.bounds(text, run.units.clone()).is_some_and(|now| now.is_near(run.area)))
    }

    /// Half a page. The cursor stays at its place on the screen; at an end it goes on by itself.
    fn page(&mut self, app: &AXUIElement, down: bool) -> Outcome {
        if !self.sync() && !self.reread(app) {
            return Outcome::Stay;
        }
        let by = if down { self.clip.h / 2.0 } else { self.clip.h / -2.0 };
        let y = self.seen.center().1;
        let x = self.x.unwrap_or(self.seen.x);
        // Most often the lines there are known, so the cursor is put there first: once the wheel turns, the app
        // is busy and answers late
        if self.turns() {
            let ahead = wheel::turned(self.room(by));
            let clip = self.clip.shifted(ahead);
            if ahead != 0.0 && self.band.y <= clip.y && self.band.bottom() >= clip.bottom() && self.go_near(y + ahead, x, clip) {
                self.scroll(by);
                return Outcome::Stay;
            }
        }
        let moved = self.scroll(by);
        if self.band.y > self.clip.y || self.band.bottom() < self.clip.bottom() {
            self.reread(app);
        }
        let y = if moved { y } else { (y + by).clamp(self.clip.y, self.clip.bottom()) };
        self.go_near(y, x, self.clip);
        Outcome::Stay
    }

    /// To the text nearest to a place, of those that `clip` shows.
    fn go_near(&mut self, y: f64, x: f64, clip: Rect) -> bool {
        let within = |row: &Row| is_shown(&self.regions, clip, row);
        let Some(to) = grid::nearest(&self.rows, y, x, within, &self.drawn) else { return false };
        self.place(to, Some(x));
        true
    }

    fn set_out(&mut self, app: &AXUIElement, down: bool) -> Outcome {
        let now = Instant::now();
        self.trip = Some(Trip { down, since: now, moved: now });
        self.advance(app);
        Outcome::Stay
    }

    /// The next leg to the first or last text.
    pub fn advance(&mut self, app: &AXUIElement) {
        let Some(mut trip) = self.trip else { return };
        let moved = self.scroll(if trip.down { EDGE } else { -EDGE });
        let grown = self.has_grown();
        if (moved || grown || trip.moved == trip.since) && self.reread(app) {
            let y = if trip.down { self.clip.bottom() } else { self.clip.y };
            self.go_near(y, self.clip.x, self.clip);
            self.x = None;
        }
        if moved || grown {
            trip.moved = Instant::now();
        }
        let over = trip.since.elapsed() > LONGEST || trip.moved.elapsed() > STILL;
        self.trip = (!over).then_some(trip);
    }

    /// Scrolls so that the cursor is in view with two lines to spare, where there are any.
    fn reveal(&mut self, onward: bool) {
        let around = self.row().and_then(|row| Some((row.boxed, self.regions.get(row.boxed?)?.frame)));
        if let Some((boxed, within)) = around {
            // A box in the page first shows the line itself. Where the page cuts the box off, the page scrolls.
            let past = |start: f64, end: f64, from: f64, to: f64| (start - from).min(0.0) + (end - to).max(0.0);
            let down = past(self.seen.y, self.seen.bottom(), within.y, within.bottom());
            let right = past(self.seen.x, self.seen.right(), within.x, within.right());
            if let Some(area) = within.intersect(self.clip) {
                if down.abs() >= SLACK {
                    wheel::turn(area, &[], Way::Down(down));
                    self.expect(wheel::turned(down), boxed);
                }
                if right.abs() >= SLACK {
                    self.watch(boxed, |_| wheel::turn(area, &[], Way::Right(right + right.signum() * MARGIN)));
                }
            }
        }
        let over = if onward {
            (self.seen.bottom() - (self.clip.bottom() - MARGIN)).max(0.0)
        } else {
            (self.seen.y - (self.clip.y + MARGIN)).min(0.0)
        };
        if over.abs() >= SLACK {
            self.scroll(over);
        }
    }

    /// Scrolls the column and keeps the lines where they are drawn; `false` when it is at its end.
    fn scroll(&mut self, by: f64) -> bool {
        // The wheel turns what is under the pointer, so parts in this one are kept clear of
        let inner: Vec<Rect> = self
            .regions
            .iter()
            .filter(|inner| inner.outer == self.region && self.region.is_some())
            .filter_map(|inner| inner.area.intersect(self.clip))
            .collect();
        let left = self.room(by);
        if left == 0.0 {
            return false;
        }
        if self.turns() {
            if by.abs() >= EDGE {
                return self.scroll_far(&inner, by);
            }
            wheel::turn(self.clip, &inner, Way::Down(left));
            let turned = wheel::turned(left);
            self.expect(if turned.abs() < left.abs() { turned } else { left }, None);
            return true;
        }
        self.watch(None, |on| on.scroll_behind(by))
    }

    /// Whether the wheel scrolls the column. It only reaches the window in front.
    fn turns(&self) -> bool {
        self.front && self.wheel == Wheel::Works
    }

    /// How far the column can go of `by`.
    fn room(&self, by: f64) -> f64 {
        let Some(region) = self.region.and_then(|at| self.regions.get(at)) else { return 0.0 };
        let Some(all) = self.all().map(|all| all.shifted(-self.late())) else { return by };
        let left = if by > 0.0 { by.min(all.bottom() - region.area.bottom()) } else { by.max(all.y - region.area.y) };
        let at_end = self.end.is_some_and(|(down, last)| down == (by > 0.0) && (all.y - last.y).abs() < SLACK && (all.h - last.h).abs() < SLACK);
        if at_end || left.abs() < SLACK || left.signum() != by.signum() { 0.0 } else { left }
    }

    /// Where all of the column is on the screen, in view or not.
    fn all(&self) -> Option<Rect> {
        content(&self.regions.get(self.region?)?.element)
    }

    /// Scrolls to where the lines aren't known, so they must be read after it. To the very end it is asked for
    /// more than there is: there may be some by then.
    fn scroll_far(&mut self, inner: &[Rect], by: f64) -> bool {
        let before = self.all();
        wheel::turn(self.clip, inner, Way::Down(by));
        let asked = Instant::now();
        while asked.elapsed() < TURNED {
            sleep(GLANCE);
            if self.all().map(|all| all.y) != before.map(|all| all.y) {
                return true;
            }
        }
        self.end = before.map(|all| (by > 0.0, all));
        false
    }

    /// The wheel was turned: the lines are where it puts them, though the app doesn't tell so yet.
    fn expect(&mut self, by: f64, boxed: Option<usize>) {
        let before = self.turn.map_or(0.0, |turn| turn.by);
        self.shift(0.0, -by, boxed);
        self.turn = Some(Turn { since: Instant::now(), by: before + by });
    }

    /// How much lower the app has its texts than they are here.
    fn late(&self) -> f64 {
        if self.turn.is_none() { 0.0 } else { self.caret().map_or(0.0, |now| now.y - self.seen.y) }
    }

    /// Waits until the app has its texts where they are here.
    fn settle(&mut self) {
        while self.turn.is_some() && self.sync() {
            sleep(GLANCE);
        }
        self.turn = None;
    }

    /// Scrolls without the wheel, which only reaches the window in front: by a page, or to a text further on.
    fn scroll_behind(&self, by: f64) {
        const FURTHER: usize = 2;
        let down = by > 0.0;
        // Fails only where there is nothing to scroll, which shows as the page staying where it is
        let _ = if by.abs() > self.clip.h / 3.0 {
            let Some(region) = self.region.and_then(|at| self.regions.get(at)) else { return };
            region.element.perform_action(if down { "AXScrollDownByPage" } else { "AXScrollUpByPage" })
        } else {
            let to = if down { self.at.row + FURTHER } else { self.at.row.saturating_sub(FURTHER) };
            let row = self.rows.get(to.min(self.rows.len().saturating_sub(1)));
            let Some(piece) = row.and_then(|row| self.drawn.0.get(row.runs.first()?.text)) else { return };
            piece.element.perform_action("AXScrollToVisible")
        };
    }

    /// Scrolls with `turn` and waits until the page shows it.
    fn watch(&mut self, boxed: Option<usize>, turn: impl FnOnce(&Self)) -> bool {
        let Some((text, units)) = self.units() else { return false };
        let Some(before) = self.drawn.bounds(text, units.clone()) else { return false };
        turn(self);
        let asked = Instant::now();
        let mut now = before;
        while asked.elapsed() < SHOWN {
            sleep(GLANCE);
            let Some(seen) = self.drawn.bounds(text, units.clone()) else { return true };
            if seen != before && seen == now {
                break;
            }
            now = seen;
        }
        let (dx, dy) = (now.x - before.x, now.y - before.y);
        self.shift(dx, dy, boxed);
        dx != 0.0 || dy != 0.0
    }

    /// The lines moved: all of them, or those in one box.
    fn shift(&mut self, dx: f64, dy: f64, boxed: Option<usize>) {
        if dx == 0.0 && dy == 0.0 {
            return;
        }
        for row in self.rows.iter_mut().filter(|row| boxed.is_none() || row.boxed == boxed) {
            row.area = Rect { x: row.area.x + dx, ..row.area.shifted(dy) };
            for run in &mut row.runs {
                run.area = Rect { x: run.area.x + dx, ..run.area.shifted(dy) };
            }
        }
        if boxed.is_none() {
            self.band = self.band.shifted(dy);
            for region in self.regions.iter_mut().enumerate().filter(|(at, _)| Some(*at) != self.region).map(|(_, region)| region) {
                region.frame = region.frame.shifted(dy);
                region.area = region.frame.intersect(self.clip).unwrap_or_default();
            }
        }
        self.seen = Rect { x: self.seen.x + dx, ..self.seen.shifted(dy) };
        self.moved_at = Instant::now();
    }

    /// Finds the cursor's text again after the page moved; `false` when it isn't there as it was.
    fn sync(&mut self) -> bool {
        let Some(now) = self.caret() else { return false };
        let same = (now.x - self.seen.x).abs() < SLACK && (now.w - self.seen.w).abs() < SLACK;
        if !same {
            return false;
        }
        let dy = now.y - self.seen.y;
        if let Some(turn) = self.turn {
            if dy.abs() >= SLACK && turn.since.elapsed() < TURNED {
                return true;
            }
            self.turn = None;
            if dy.abs() >= SLACK && (dy - turn.by).abs() < SLACK {
                if turn.by.abs() > LEFT_OVER {
                    self.wheel = Wheel::Fails;
                } else {
                    self.end = self.all().map(|all| (turn.by > 0.0, all));
                }
            }
        }
        if dy.abs() >= SLACK / 2.0 {
            // Only this box, or all of the page
            let boxed = self.row().and_then(|row| row.boxed);
            let still = boxed.and_then(|at| self.regions.get(at)).and_then(|region| Some(frame(&region.element)? == region.area));
            self.shift(0.0, dy, boxed.filter(|_| still == Some(true)));
        }
        self.seen = now;
        true
    }

    fn has_grown(&self) -> bool {
        let now = self.region.and_then(|at| self.regions.get(at)).map_or(0.0, |region| length(&region.element));
        (now - self.length).abs() >= SLACK
    }

    /// Reads on where the lines known end near the view.
    fn refill(&mut self, app: &AXUIElement) {
        let spare = self.clip.h / 3.0;
        let whole = Rect { y: self.clip.y - self.covered, h: self.clip.h + self.covered, ..self.clip };
        if self.band.y > whole.y - spare || self.band.bottom() < whole.bottom() + spare {
            self.reread(app);
        }
    }

    /// Follows the page between keys. `false` when there is no text any more.
    pub fn look(&mut self, app: &AXUIElement) -> bool {
        const OFTEN: Duration = Duration::from_millis(900);
        const REST: Duration = Duration::from_millis(60);
        if self.trip.is_some() {
            self.advance(app);
            return true;
        }
        if !self.sync() || self.reshaped && self.rested() > REST * 3 {
            return self.reread(app);
        }
        // Scrolled away from the cursor with the mouse: it waits at the edge
        if !self.selecting() && self.boxed().is_none() && !self.is_in_view() {
            self.refill(app);
            let y = self.seen.y.clamp(self.clip.y, self.clip.bottom());
            let x = self.x.unwrap_or(self.seen.x);
            self.go_near(y, x, self.clip);
        }
        if self.rested() > REST {
            if self.read_at.elapsed() > OFTEN && self.has_grown() {
                return self.reread(app);
            }
            self.refill(app);
        }
        true
    }

    fn is_in_view(&self) -> bool {
        self.seen.y >= self.clip.y - SLACK && self.seen.bottom() <= self.clip.bottom() + SLACK
    }

    /// How long the page has rested.
    pub fn rested(&self) -> Duration {
        self.moved_at.elapsed()
    }

    /// The page is about to change, as after a click.
    pub fn expect_change(&mut self) {
        self.moved_at = Instant::now();
        self.reshaped = true;
    }

    pub fn is_restless(&self) -> bool {
        self.trip.is_some() || self.reshaped || self.rested() < Duration::from_millis(250)
    }
}

fn link_area(link: &Link) -> Rect {
    frame(&link.element).unwrap_or(link.area)
}

fn is_shown(regions: &[Region], clip: Rect, row: &Row) -> bool {
    let inside = |clip: Rect| row.area.y >= clip.y - SLACK && row.area.bottom() <= clip.bottom() + SLACK;
    inside(clip) && row.boxed.and_then(|at| regions.get(at)).is_none_or(|region| inside(region.area))
}

#[cfg(test)]
mod tests {
    use super::Cutter;

    #[test]
    fn cuts_at_units() {
        let mut cutter = Cutter::new("a🎉b日本\nc");
        assert_eq!(cutter.cut(&(1..4)), "🎉b");
        assert_eq!(cutter.cut(&(4..7)), "日本\n");
        assert_eq!(cutter.cut(&(7..20)), "c");
        assert_eq!(Cutter::new("ab").cut(&(5..9)), "");
    }
}
