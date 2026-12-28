//! Which mode the keys are in, and what each does.

use crate::chord::Chord;
use crate::clicks;
use crate::escape::Watch;
use crate::fold::{Around, Awaited, Progress};
use crate::geometry::Rect;
use crate::labels::labels;
use crate::list::{List, Place};
use crate::outside;
use crate::protocol::{Event, Field, Hint, Pick, Request, Toward};
use crate::reading::{Frame, Outcome, Reading, Start};
use crate::scan::{self, Click, Pane, Region, Scan, Text, Want};
use crate::shortcuts::Wanted;
use crate::space;
use crate::typing;
use axuielement::AXUIElement;
use std::time::{Duration, Instant};

/// While the page moves the cursor is redrawn each frame; at rest a glance now and then is enough.
const MOVING: Duration = Duration::from_millis(16);
const RESTING: Duration = Duration::from_millis(120);
const ELSEWHERE: Duration = Duration::from_millis(300);
/// Another app is in front, but the window may still show beside it.
const BEHIND: Duration = Duration::from_millis(700);

enum Goal {
    Click(Click),
    Copy(String),
    Cursor(Text),
    Region(Region),
}

struct Choice {
    label: String,
    at: Rect,
    goal: Goal,
}

/// `None` where there is nothing to put a cursor on, or not yet.
enum Mode {
    /// The message box has the keyboard.
    Off,
    Read(Option<Box<Reading>>),
    List(Option<List>),
    Hints {
        frame: Frame,
        typed: String,
        choices: Vec<Choice>,
        /// What the letters cover.
        back: Box<Mode>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Keyboard {
    /// With the plugin, or on a button.
    Here,
    /// In a text field, which keeps its keys.
    Text,
    /// In a terminal or a web page, in the side panel.
    Side,
}

pub struct Session<E: FnMut(&Event)> {
    app: AXUIElement,
    pid: i32,
    escape: Watch,
    space: space::Watch,
    outside: outside::Watch,
    emit: E,
    /// Another app came in front.
    left: bool,
    /// What the plugin shows now.
    shown: Option<Event>,
    width: f64,
    mode: Mode,
    /// The cursor while the message box has the keyboard, to go on from there.
    parked: Option<Box<Reading>>,
    /// The column the keys are in.
    pane: Pane,
    /// The part picked for scrolling.
    picked: Option<Rect>,
    /// The session that is open, where the cursor starts in the sidebar.
    open: Option<String>,
    /// Where the keyboard is, and when that was last asked.
    keyboard: Keyboard,
    /// What a fold was asked for, and then the fold itself until it shows.
    around: Option<Around>,
    fold: Option<Awaited>,
    asked: Option<Instant>,
    /// When to look again for something to put the cursor on.
    retry: Instant,
}

impl<E: FnMut(&Event)> Session<E> {
    pub fn new(app: AXUIElement, pid: i32, escape: Watch, space: space::Watch, outside: outside::Watch, emit: E) -> Self {
        // The app starts building its tree on the first look, so the first real one is quick.
        let _ = scan::scan(&app, Want::Regions);
        Self {
            app,
            pid,
            escape,
            space,
            outside,
            emit,
            left: false,
            shown: None,
            width: 0.0,
            mode: Mode::Off,
            parked: None,
            pane: Pane::Main,
            picked: None,
            open: None,
            keyboard: Keyboard::Here,
            around: None,
            fold: None,
            asked: None,
            retry: Instant::now(),
        }
    }

    /// How long until the next `tick`, or `None` when there is nothing to keep an eye on.
    pub fn wait(&self) -> Option<Duration> {
        match &self.mode {
            Mode::Off | Mode::Hints { .. } => None,
            _ if !self.in_front() => Some(BEHIND),
            _ if self.keyboard != Keyboard::Here => Some(ELSEWHERE),
            Mode::Read(_) if self.fold.is_some() => Some(MOVING),
            Mode::Read(Some(on)) if on.is_restless() => Some(MOVING),
            Mode::Read(_) | Mode::List(_) => Some(RESTING),
        }
    }

    pub fn handle(&mut self, request: Request) {
        match request {
            Request::Insert { asked } => {
                self.escape.set(true);
                self.space.set(false);
                self.outside.set(true);
                if let Mode::Read(Some(on)) = std::mem::replace(&mut self.mode, Mode::Off) {
                    self.parked = Some(on);
                }
                self.shown = None;
                if !asked {
                    self.tell_focus();
                }
            }
            Request::Blur => {
                /// By then another app is in front, if one will be. Panels such as a clipboard list don't take it.
                const SWITCHED: Duration = Duration::from_millis(80);
                std::thread::sleep(SWITCHED);
                self.left = !self.in_front();
            }
            Request::Return => {
                if std::mem::take(&mut self.left) {
                    self.tell_focus();
                }
            }
            Request::Normal { width } => {
                self.escape.set(false);
                self.space.set(true);
                self.outside.set(false);
                self.width = width;
                if matches!(self.mode, Mode::Off) {
                    self.enter(Pane::Main);
                } else {
                    // Something of the plugin's own covered the cursor.
                    self.shown = None;
                    self.refresh();
                }
            }
            Request::Hints { pick, width } => {
                self.width = width;
                self.hints(pick);
            }
            Request::Pane { toward, width, session } => {
                self.width = width;
                self.open = session;
                self.cross(toward);
            }
            Request::Key { key } => self.key(&key),
            Request::Fold { how } => {
                if matches!(self.mode, Mode::Read(None)) {
                    self.seek(self.pane);
                }
                if let Mode::Read(Some(on)) = &mut self.mode
                    && let Some(around) = on.around(&self.app)
                {
                    let message = around.message.clone();
                    (self.emit)(&Event::Fold { how, steps: around.names(), message, seen: around.seen });
                    self.around = Some(around);
                }
            }
            Request::Folded { steps, prompt } => {
                let step = steps.first().map(String::as_str);
                self.fold = self.around.take().and_then(|around| around.expect(step, prompt));
            }
            Request::Press { keys } => {
                // The plugin first has to let go of the keys
                const LET_GO: Duration = Duration::from_millis(60);
                std::thread::sleep(LET_GO);
                if !Chord::at_end(&keys).is_some_and(|chord| typing::press(self.pid, &chord)) {
                    self.note("That can't be done here");
                }
            }
            Request::Shortcuts { held, width, tabs, commands, neovim, left, right } => {
                let wanted = Wanted { held: held.into_iter().collect(), tabs, commands, neovim, left, right };
                self.shortcuts(wanted, width);
            }
        }
    }

    fn in_front(&self) -> bool {
        in_front(&self.app)
    }

    fn tell_focus(&mut self) {
        let clicked = clicks::is_fresh() && scan::composer(&self.app).is_some_and(clicks::was_in);
        (self.emit)(&Event::Focus { clicked });
    }

    /// Only once per change, so a resting cursor sends nothing.
    fn show(&mut self, event: Event) {
        if self.shown.as_ref() != Some(&event) {
            // These end with Escape wherever a click has left the keyboard, which plugins aren't told of.
            self.escape.set(matches!(event, Event::Select { .. } | Event::Hints { .. }));
            (self.emit)(&event);
            self.shown = Some(event);
        }
    }

    fn note(&mut self, message: &str) {
        (self.emit)(&Event::Note { message: message.to_owned() });
    }

    /// Puts the cursor in a column.
    fn enter(&mut self, pane: Pane) {
        scan::wake(&self.app);
        self.asked = None;
        self.pane = pane;
        self.mode = if pane == Pane::Sidebar { Mode::List(None) } else { Mode::Read(None) };
        if self.elsewhere() {
            return;
        }
        if let Some(mut on) = self.parked.take()
            && on.pane == pane
            && on.look(&self.app)
        {
            self.mode = Mode::Read(Some(on));
        } else {
            self.seek(pane);
        }
        self.refresh();
    }

    fn seek(&mut self, pane: Pane) {
        self.retry = Instant::now() + Duration::from_secs(1);
        self.pane = pane;
        self.mode = if pane == Pane::Sidebar {
            Mode::List(List::read(&self.app, self.width, &Place::Session(self.open.as_deref())))
        } else {
            Mode::Read(Reading::read(&self.app, self.width, pane, self.picked, &Start::Bottom).map(Box::new))
        };
    }

    /// Whether something else that keeps its keys has the keyboard, telling the plugin when it does.
    fn elsewhere(&mut self) -> bool {
        if self.asked.is_none_or(|asked| asked.elapsed() >= ELSEWHERE) {
            self.asked = Some(Instant::now());
            let field = scan::focused_field(&self.app);
            self.keyboard = match field {
                None => Keyboard::Here,
                Some(Field::Text) => Keyboard::Text,
                Some(Field::Terminal { .. } | Field::Page) => Keyboard::Side,
            };
            if let Some(field) = field {
                self.show(Event::Away { field });
            }
        }
        self.keyboard != Keyboard::Here
    }

    fn refresh(&mut self) {
        let event = match &self.mode {
            Mode::Off => return,
            Mode::Read(on) => on.as_ref().map_or(Event::Read { caret: None }, |on| on.event()),
            Mode::List(on) => on.as_ref().and_then(List::event).unwrap_or(Event::Read { caret: None }),
            Mode::Hints { frame, typed, choices, .. } => {
                let hints = choices
                    .iter()
                    .filter(|choice| choice.label.starts_with(typed.as_str()))
                    .map(|choice| {
                        let [x, y, ..] = frame.area(choice.at);
                        Hint { label: choice.label.clone(), x, y }
                    })
                    .collect();
                Event::Hints { typed: typed.clone(), hints }
            }
        };
        self.show(event);
    }

    /// Keeps the cursor on its text.
    pub fn tick(&mut self) {
        let front = self.in_front();
        if self.elsewhere() {
            return;
        }
        match &mut self.mode {
            Mode::Off | Mode::Hints { .. } => return,
            Mode::Read(Some(on)) => {
                on.front = front;
                if !on.look(&self.app) {
                    let pane = on.pane;
                    self.seek(pane);
                }
            }
            Mode::List(Some(on)) => {
                if on.is_stale() {
                    let y = on.y();
                    match List::read(&self.app, self.width, &Place::Height(y)) {
                        Some(again) => *on = again,
                        None => self.mode = Mode::List(None),
                    }
                }
            }
            Mode::Read(None) if self.retry <= Instant::now() => {
                self.seek(self.pane);
                // Nothing to read there, or no longer such a column
                if matches!(self.mode, Mode::Read(None)) {
                    self.pane = Pane::Main;
                }
            }
            // The sidebar is gone
            Mode::List(None) => self.seek(Pane::Main),
            Mode::Read(None) => {}
        }
        self.follow_fold();
        self.refresh();
    }

    /// What was folded gets the cursor once that shows.
    fn follow_fold(&mut self) {
        let y = match self.fold.as_mut().map(Awaited::look) {
            None | Some(Progress::Waiting) => return,
            Some(Progress::Over) => None,
            Some(Progress::Done(y)) => Some(y),
        };
        self.fold = None;
        if matches!(self.mode, Mode::Read(None)) {
            self.seek(self.pane);
        }
        if let (Mode::Read(Some(on)), Some(y)) = (&mut self.mode, y) {
            on.land(&self.app, y);
        }
    }

    fn key(&mut self, key: &str) {
        if matches!(key, "<" | ">") {
            return self.resize(key == ">");
        }
        let front = self.in_front();
        self.fold = None;
        match &mut self.mode {
            Mode::Off | Mode::List(None) => return,
            Mode::Read(None) => self.seek(self.pane),
            Mode::Read(Some(on)) => {
                on.front = front;
                match on.press(&self.app, key) {
                    Outcome::Stay => {}
                    Outcome::Copy(text) => (self.emit)(&Event::Copy { text }),
                    Outcome::Click => self.click(),
                }
            }
            Mode::List(Some(_)) if key == "Escape" => return self.enter(Pane::Main),
            Mode::List(Some(on)) => {
                let y = on.y();
                if on.is_stale()
                    && let Some(again) = List::read(&self.app, self.width, &Place::Height(y))
                {
                    *on = again;
                }
                let clicked = on.press(key, front).map(Click::run);
                if let Some(done) = clicked {
                    self.mode = Mode::Read(None);
                    self.pane = Pane::Main;
                    self.settle();
                    if done.is_err() {
                        self.note("Couldn't open that");
                    }
                }
            }
            Mode::Hints { .. } => return self.letter(key),
        }
        self.refresh();
    }

    fn resize(&mut self, wider: bool) {
        let pane = match &mut self.mode {
            Mode::Off | Mode::Hints { .. } => return,
            Mode::List(_) => Pane::Sidebar,
            Mode::Read(None) => self.pane,
            Mode::Read(Some(on)) => {
                on.expect_change();
                on.pane
            }
        };
        (self.emit)(&Event::Resize { pane, wider });
    }

    /// Clicks where the cursor is, which stays there.
    fn click(&mut self) {
        /// A click that moves the keyboard does so by then.
        const ANSWERED: Duration = Duration::from_millis(60);
        let Mode::Read(Some(on)) = &mut self.mode else { return };
        if on.target().is_none_or(|click| click.run().is_err()) && !scan::press_at(&self.app, on.center()) {
            return;
        }
        on.expect_change();
        std::thread::sleep(ANSWERED);
        self.asked = None;
        if !self.elsewhere() {
            (self.emit)(&Event::Clicked);
        }
    }

    /// Gives a click time to change the page before the cursor looks for its place.
    fn settle(&mut self) {
        self.asked = None;
        self.keyboard = Keyboard::Here;
        self.retry = Instant::now() + Duration::from_millis(250);
    }

    fn cross(&mut self, toward: Toward) {
        let here = self.here();
        self.escape.set(false);
        scan::wake(&self.app);
        let found = scan::scan(&self.app, Want::Regions);
        let has = |pane| found.as_ref().is_some_and(|found| found.panes.iter().any(|column| column.pane == pane));
        let next = match (here, toward) {
            (Pane::Side, Toward::Left) | (Pane::Sidebar, Toward::Right) => Some(Pane::Main),
            (Pane::Main, Toward::Left) => has(Pane::Sidebar).then_some(Pane::Sidebar),
            (Pane::Main, Toward::Right) => has(Pane::Side).then_some(Pane::Side),
            (Pane::Side, Toward::Right) | (Pane::Sidebar, Toward::Left) => None,
        };
        match next {
            Some(Pane::Side) if let Some(inside) = found.and_then(inside) => {
                (self.emit)(&inside);
                self.pane = Pane::Side;
                self.mode = Mode::Read(None);
                // The plugin shows where the keyboard is before it is seen here.
                self.shown = None;
                self.settle();
            }
            Some(pane) => {
                // The plugin has just taken the keyboard, which a slow answer may not show yet.
                self.keyboard = Keyboard::Here;
                self.asked = Some(Instant::now());
                self.seek(pane);
                self.refresh();
            }
            None => {
                (self.emit)(&Event::Edge { toward });
                // The plugin cleared what it showed.
                self.shown = None;
                self.refresh();
            }
        }
    }

    /// The column the keyboard is in, as far as it is known.
    fn here(&self) -> Pane {
        match &self.mode {
            _ if self.keyboard == Keyboard::Side => Pane::Side,
            Mode::Read(Some(on)) => on.pane,
            Mode::List(_) => Pane::Sidebar,
            Mode::Read(None) => self.pane,
            Mode::Off | Mode::Hints { .. } => Pane::Main,
        }
    }

    /// Changes nothing about the mode: the keyboard stays where it is.
    fn shortcuts(&mut self, wanted: Wanted, width: f64) {
        scan::wake(&self.app);
        let found = scan::scan(&self.app, Want::Shortcuts).unwrap_or_default();
        let frame = Frame::new(found.window, width);
        let event = wanted.find(&found, self.here(), |area| frame.area(area));
        (self.emit)(&event);
    }

    fn hints(&mut self, pick: Pick) {
        let want = match pick {
            Pick::Press => Want::Clickable,
            Pick::Copy | Pick::Cursor => Want::Text,
            Pick::Region => Want::Regions,
        };
        scan::wake(&self.app);
        let Some(found) = scan::scan(&self.app, want) else {
            self.note("Nothing to pick here");
            self.shown = None;
            return self.refresh();
        };
        let frame = Frame::new(found.window, self.width);
        let mut goals = goals(found, pick);
        // Reading order, so the shortest labels go to what is near the top left.
        goals.sort_by(|(a, _), (b, _)| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
        let choices =
            labels(goals.len()).zip(goals).map(|(label, (at, goal))| Choice { label, at, goal }).collect();
        let back = match std::mem::replace(&mut self.mode, Mode::Off) {
            Mode::Hints { back, .. } => back,
            mode => Box::new(mode),
        };
        self.mode = Mode::Hints { frame, typed: String::new(), choices, back };
        self.refresh();
    }

    fn letter(&mut self, key: &str) {
        let Mode::Hints { typed, choices, .. } = &mut self.mode else {
            return;
        };
        match key {
            "Escape" => return self.uncover(),
            "Backspace" => {
                typed.pop();
            }
            _ => {
                let mut chars = key.chars();
                let (Some(letter), None) = (chars.next(), chars.next()) else {
                    return;
                };
                typed.extend(letter.to_lowercase());
            }
        }
        if let Some(index) = choices.iter().position(|choice| choice.label == *typed) {
            let goal = choices.swap_remove(index).goal;
            self.reach(goal);
        } else if !choices.iter().any(|choice| choice.label.starts_with(typed.as_str())) {
            // A slip of the finger: take back the letter instead of closing.
            typed.pop();
        }
        self.refresh();
    }

    /// Takes the letters away; the cursor is where it was.
    fn uncover(&mut self) {
        if let Mode::Hints { back, .. } = std::mem::replace(&mut self.mode, Mode::Off) {
            self.mode = *back;
        }
        match self.mode {
            Mode::Off | Mode::Read(None) | Mode::List(None) => self.enter(Pane::Main),
            Mode::Read(Some(_)) | Mode::List(Some(_)) | Mode::Hints { .. } => self.refresh(),
        }
    }

    fn reach(&mut self, goal: Goal) {
        match goal {
            Goal::Click(click) => {
                // The plugin takes the keyboard back first, so a clicked field keeps it.
                self.show(Event::Idle);
                std::thread::sleep(Duration::from_millis(30));
                self.uncover();
                let clicked = click.run();
                match &mut self.mode {
                    Mode::Read(Some(on)) => on.expect_change(),
                    Mode::Off | Mode::Read(None) | Mode::List(_) | Mode::Hints { .. } => {}
                }
                self.settle();
                if clicked.is_err() {
                    self.note("Couldn't click that");
                }
            }
            Goal::Copy(text) => {
                (self.emit)(&Event::Copy { text });
                self.uncover();
            }
            Goal::Region(region) => {
                self.picked = Some(region.area);
                self.parked = None;
                self.enter(region.pane);
            }
            Goal::Cursor(text) => {
                let reading = Reading::read(&self.app, self.width, text.pane, None, &Start::Text(&text));
                if reading.is_some() {
                    self.picked = text.region;
                    self.mode = Mode::Read(reading.map(Box::new));
                } else {
                    self.note("That text just changed. Try again.");
                    self.uncover();
                }
            }
        }
    }
}

/// What in the side panel takes the keyboard itself.
fn inside(found: Scan) -> Option<Event> {
    found.terminal.map(|id| Event::Terminal { id }).or_else(|| found.page.then_some(Event::Page))
}

/// Whether the keyboard is with this app.
pub fn in_front(app: &AXUIElement) -> bool {
    matches!(app.bool_attribute("AXFrontmost"), Ok(Some(true)))
}

fn goals(found: Scan, pick: Pick) -> Vec<(Rect, Goal)> {
    let texts = found.texts.into_iter().filter_map(|text| Some((text.area?, text)));
    match pick {
        Pick::Press => found.targets.into_iter().map(|target| (target.area, Goal::Click(target.click))).collect(),
        Pick::Copy => texts.map(|(at, text)| (at, Goal::Copy(text.value))).collect(),
        Pick::Cursor => texts.map(|(at, text)| (at, Goal::Cursor(text))).collect(),
        Pick::Region => found.regions.into_iter().filter(Region::is_tall).map(|region| (region.area, Goal::Region(region))).collect(),
    }
}
