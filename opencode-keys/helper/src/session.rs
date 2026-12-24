//! What is on screen now and what each key does with it.

use crate::geometry::Rect;
use crate::labels::labels;
use crate::protocol::{Area, Distance, Event, Hint, Pick, Request, Toward};
use crate::scan::{self, Click, Scan, Text, Want};
use crate::text::{Block, Motion, Ruler, Selection};
use crate::wheel::Wheel;
use axuielement::{AXRange, AXUIElement, AXValue};
use std::ops::Range;
use std::time::{Duration, Instant};

/// How far j and k go.
const LINE: f64 = 60.0;
/// Far enough for any conversation's start or end.
const EDGE: f64 = 2_000_000.0;

/// From screen points to the overlay's.
#[derive(Debug, Clone, Copy)]
struct Frame {
    window: Rect,
    scale: f64,
}

impl Frame {
    fn new(window: Rect, width: f64) -> Self {
        let scale = if width > 0.0 && window.w > 0.0 { width / window.w } else { 1.0 };
        Self { window, scale }
    }

    fn area(self, from: Rect) -> Area {
        [
            (from.x - self.window.x) * self.scale,
            (from.y - self.window.y) * self.scale,
            from.w * self.scale,
            from.h * self.scale,
        ]
    }
}

enum Goal {
    Click(Click),
    Copy(String),
    Select(Text),
    Region(Rect),
}

struct Choice {
    label: String,
    at: Rect,
    goal: Goal,
}

/// Measures the texts being selected by asking the app.
struct Drawn(Vec<AXUIElement>);

impl Drawn {
    fn ask(&self, block: usize, name: &str, parameter: &AXValue) -> Option<AXValue> {
        self.0.get(block)?.parameterized_attribute(name, parameter).ok()?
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
        self.ask(block, "AXBoundsForRange", &AXValue::from_range(range)?)?.as_rect().map(scan::rect)
    }
}

struct Selecting {
    frame: Frame,
    clip: Rect,
    drawn: Drawn,
    selection: Selection,
    /// `g` was pressed; another goes to the start.
    leader: bool,
}

enum Mode {
    Idle,
    Hints { frame: Frame, typed: String, choices: Vec<Choice> },
    Select(Box<Selecting>),
}

pub struct Session {
    app: AXUIElement,
    wheel: Wheel,
    mode: Mode,
    /// A point in the part picked for scrolling.
    region: Option<(f64, f64)>,
    /// The part last scrolled, so a held key needn't look for it each time.
    recent: Option<(Instant, Rect)>,
}

impl Session {
    pub fn new(app: AXUIElement) -> Self {
        // The app starts building its tree on the first look, so the first real one is quick.
        let _ = scan::scan(&app, Want::Regions);
        Self { app, wheel: Wheel::start(), mode: Mode::Idle, region: None, recent: None }
    }

    pub fn handle(&mut self, request: Request, emit: &mut impl FnMut(Event)) {
        match request {
            Request::Hints { pick, width } => self.hints(pick, width, emit),
            Request::Key { key } => self.key(&key, emit),
            Request::Scroll { by, toward } => self.scroll(by, toward, emit),
            Request::Watch { .. } => {}
            Request::Stop => {
                self.mode = Mode::Idle;
                emit(Event::Idle);
            }
        }
    }

    fn hints(&mut self, pick: Pick, width: f64, emit: &mut impl FnMut(Event)) {
        let want = match pick {
            Pick::Press => Want::Clickable,
            Pick::Copy | Pick::Select => Want::Text,
            Pick::Region => Want::Regions,
        };
        self.mode = Mode::Idle;
        scan::wake(&self.app);
        let Some(found) = scan::scan(&self.app, want) else {
            emit(Event::Idle);
            emit(Event::Note { message: "Nothing to pick here".to_owned() });
            return;
        };
        let frame = Frame::new(found.window, width);
        let mut goals = goals(found, pick);
        // Reading order, so the shortest labels go to what is near the top left.
        goals.sort_by(|(a, _), (b, _)| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
        let choices = labels(goals.len())
            .into_iter()
            .zip(goals)
            .map(|(label, (at, goal))| Choice { label, at, goal })
            .collect();
        self.mode = Mode::Hints { frame, typed: String::new(), choices };
        self.show(emit);
    }

    fn show(&self, emit: &mut impl FnMut(Event)) {
        match &self.mode {
            Mode::Idle => emit(Event::Idle),
            Mode::Hints { frame, typed, choices } => {
                let hints = choices
                    .iter()
                    .filter(|choice| choice.label.starts_with(typed.as_str()))
                    .map(|choice| {
                        let [x, y, ..] = frame.area(choice.at);
                        Hint { label: choice.label.clone(), x, y }
                    })
                    .collect();
                emit(Event::Hints { typed: typed.clone(), hints });
            }
            Mode::Select(on) => {
                let areas = on.selection.areas(on.clip, &on.drawn);
                let caret = on.selection.caret(&on.drawn).and_then(|area| area.intersect(on.clip));
                emit(Event::Select {
                    lines: on.selection.lines(),
                    areas: areas.into_iter().map(|area| on.frame.area(area)).collect(),
                    caret: caret.map(|area| on.frame.area(area)),
                });
            }
        }
    }

    fn key(&mut self, key: &str, emit: &mut impl FnMut(Event)) {
        if key == "Escape" {
            self.mode = Mode::Idle;
        }
        match &mut self.mode {
            Mode::Idle => {}
            Mode::Hints { frame, typed, choices } => {
                let frame = *frame;
                if key == "Backspace" {
                    typed.pop();
                } else {
                    let mut chars = key.chars();
                    let (Some(letter), None) = (chars.next(), chars.next()) else { return };
                    typed.extend(letter.to_lowercase());
                }
                if let Some(index) = choices.iter().position(|choice| choice.label == *typed) {
                    let goal = choices.swap_remove(index).goal;
                    self.mode = Mode::Idle;
                    self.reach(goal, frame, emit);
                } else if !choices.iter().any(|choice| choice.label.starts_with(typed.as_str())) {
                    // A slip of the finger: take back the letter instead of closing.
                    typed.pop();
                }
            }
            Mode::Select(on) => match on.press(key) {
                Outcome::Stay if in_front(&self.app) => on.follow(&self.wheel),
                Outcome::Stay => {}
                Outcome::Copy => {
                    let text = on.selection.text(&on.drawn);
                    self.mode = Mode::Idle;
                    emit(Event::Copy { text });
                }
            },
        }
        self.show(emit);
    }

    fn reach(&mut self, goal: Goal, frame: Frame, emit: &mut impl FnMut(Event)) {
        match goal {
            Goal::Click(click) => {
                // It may open or close a panel
                self.recent = None;
                // The plugin takes the keyboard back first, so a clicked field keeps it.
                emit(Event::Idle);
                std::thread::sleep(Duration::from_millis(30));
                if let Err(err) = click.run() {
                    emit(Event::Note { message: format!("Couldn't click that: {err}") });
                }
            }
            Goal::Copy(text) => emit(Event::Copy { text }),
            Goal::Region(area) => {
                self.region = Some(area.center());
                self.recent = None;
            }
            Goal::Select(text) => match self.select(&text, frame) {
                Some(on) => self.mode = Mode::Select(Box::new(on)),
                None => emit(Event::Note { message: "That text just changed. Try again.".to_owned() }),
            },
        }
    }

    /// Starts at the picked text, with every other text of its scrolling part around it.
    fn select(&self, picked: &Text, frame: Frame) -> Option<Selecting> {
        let found = scan::scan(&self.app, Want::AllText)?;
        let mut texts: Vec<Text> = found.texts.into_iter().filter(|text| text.region == picked.region).collect();
        let start = texts.iter().position(|text| text.frame == picked.frame && text.value == picked.value)?;
        let mut blocks = Vec::with_capacity(texts.len());
        let mut elements = Vec::with_capacity(texts.len());
        for text in texts.drain(..) {
            // Never empty: blank texts are not collected, so `start` stays right.
            blocks.push(Block::new(text.value)?);
            elements.push(text.element);
        }
        Some(Selecting {
            frame,
            clip: picked.region.unwrap_or(found.window),
            drawn: Drawn(elements),
            selection: Selection::new(blocks, start)?,
            leader: false,
        })
    }

    fn scroll(&mut self, by: Distance, toward: Toward, emit: &mut impl FnMut(Event)) {
        if !in_front(&self.app) {
            return;
        }
        let Some(area) = self.scrolled() else {
            emit(Event::Note { message: "Nothing to scroll here".to_owned() });
            return;
        };
        let distance = match by {
            Distance::Line => LINE,
            Distance::Half => area.h / 2.0,
            Distance::Edge => EDGE,
        };
        self.wheel.turn(area, if toward == Toward::Down { distance } else { -distance });
    }

    fn scrolled(&mut self) -> Option<Rect> {
        const KEEP: Duration = Duration::from_secs(1);
        let now = Instant::now();
        let known = self.recent.filter(|(at, _)| now.duration_since(*at) < KEEP).map(|(_, area)| area);
        let area = known.or_else(|| self.find_scrolled())?;
        self.recent = Some((now, area));
        Some(area)
    }

    /// The part picked with `s` while it is there, or else the largest.
    fn find_scrolled(&self) -> Option<Rect> {
        let regions = scan::scan(&self.app, Want::Regions)?.regions;
        let smallest = |a: &&Rect, b: &&Rect| a.area().total_cmp(&b.area());
        self.region
            .and_then(|point| regions.iter().filter(|area| area.contains(point)).min_by(smallest))
            .or_else(|| regions.iter().max_by(smallest))
            .copied()
    }
}

/// The wheel turns whatever window is under the pointer, so it must be this app's.
pub fn in_front(app: &AXUIElement) -> bool {
    matches!(app.bool_attribute("AXFrontmost"), Ok(Some(true)))
}

fn goals(found: Scan, pick: Pick) -> Vec<(Rect, Goal)> {
    let texts = found.texts.into_iter().filter_map(|text| Some((text.area?, text)));
    match pick {
        Pick::Press => found.targets.into_iter().map(|target| (target.area, Goal::Click(target.click))).collect(),
        Pick::Copy => texts.map(|(at, text)| (at, Goal::Copy(text.value))).collect(),
        Pick::Select => texts.map(|(at, text)| (at, Goal::Select(text))).collect(),
        Pick::Region => found.regions.into_iter().map(|area| (area, Goal::Region(area))).collect(),
    }
}

enum Outcome {
    Stay,
    Copy,
}

impl Selecting {
    fn press(&mut self, key: &str) -> Outcome {
        let leader = std::mem::take(&mut self.leader);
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
            "g" => {
                self.leader = true;
                return Outcome::Stay;
            }
            "V" => {
                self.selection.toggle_lines();
                return Outcome::Stay;
            }
            "v" => {
                self.selection.restart();
                return Outcome::Stay;
            }
            "o" => {
                self.selection.swap_ends();
                return Outcome::Stay;
            }
            "y" | "Enter" => return Outcome::Copy,
            _ => return Outcome::Stay,
        };
        self.selection.apply(motion, &self.drawn);
        Outcome::Stay
    }

    /// Scrolls until the cursor is in view.
    fn follow(&self, wheel: &Wheel) {
        const MARGIN: f64 = 40.0;
        const SETTLE: Duration = Duration::from_millis(30);
        let Some(caret) = self.selection.caret(&self.drawn) else { return };
        let above = self.clip.y + MARGIN - caret.y;
        let below = caret.bottom() - (self.clip.bottom() - MARGIN);
        let by = if above > 0.0 { -above } else { below.max(0.0) };
        if by == 0.0 {
            return;
        }
        wheel.turn(self.clip, by);
        // Drawn again once the text rests, so the highlight lands on it.
        let mut last = caret.y;
        for _ in 0..20 {
            std::thread::sleep(SETTLE);
            let Some(now) = self.selection.caret(&self.drawn) else { return };
            if (now.y - last).abs() < 0.5 && (now.y - caret.y).abs() > 0.5 {
                return;
            }
            last = now.y;
        }
    }
}
