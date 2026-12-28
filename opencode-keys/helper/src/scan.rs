//! Reads what the app shows from its accessibility tree: things to click, texts and scrolling parts.

use crate::geometry::Rect;
use crate::protocol::Field;
pub use crate::protocol::Pane;
use axuielement::{AXCopyMultipleAttributeOptions, AXError, AXUIElement, AXValue};
use std::borrow::Borrow;
use std::time::Duration;

/// Smaller than this is hidden text for screen readers, or a sliver at an edge.
const MIN_SIDE: f64 = 4.0;
/// Parts at least this high are worth scrolling; the message box isn't.
const MIN_SCROLL: f64 = 120.0;
/// A hidden sidebar leaves a strip at the window's edge.
const MIN_PANE: f64 = 60.0;
/// Rows of buttons and chips scroll too, but nesting this deep is a loop.
const MAX_DEPTH: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Want {
    Clickable,
    /// Texts in view.
    Text,
    /// The texts of one column in view and as far above and below as given, with what they click.
    Near { pane: Pane, above: f64, below: f64 },
    Regions,
    /// Things to click that have a shortcut, without the conversation.
    Shortcuts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    /// Clicked with a press.
    Control,
    /// Clicked by putting the keyboard in it.
    Field,
    Text,
    /// Says its text as its name, and can't tell where the letters are.
    Heading,
    Scroll,
    /// Clickable only when it says so.
    Other,
}

impl Role {
    fn parse(name: &str) -> Self {
        match name {
            "AXButton"
            | "AXLink"
            | "AXRadioButton"
            | "AXCheckBox"
            | "AXPopUpButton"
            | "AXMenuButton"
            | "AXMenuItem"
            | "AXDisclosureTriangle"
            | "AXSwitch"
            | "AXSlider" => Self::Control,
            "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" => Self::Field,
            "AXStaticText" | "AXListMarker" => Self::Text,
            "AXHeading" => Self::Heading,
            "AXScrollArea" => Self::Scroll,
            _ => Self::Other,
        }
    }
}

/// What an element's identifier says about it.
enum Mark {
    Pane(Pane),
    /// The panel showing a terminal, with the terminal's id.
    Terminal(String),
    /// A web page in the app's browser.
    Page,
    /// The Neovim pane at the window's edge.
    Neovim,
    /// An open tab, at the top or in the sidebar, or the row around it.
    Tab,
    /// The conversation.
    Timeline,
    /// A button for a session, or for one of its parts.
    Session(String),
    None,
}

impl Mark {
    fn parse(id: &str) -> Self {
        if let Some(panel) = id.strip_prefix("js:terminal:panel:") {
            return panel.rsplit(':').next().map_or(Self::None, |id| Self::Terminal(id.to_owned()));
        }
        match id {
            "sidebar" => Self::Pane(Pane::Sidebar),
            "side-region" => Self::Pane(Pane::Side),
            "browser-surface" => Self::Page,
            "pill" => Self::Tab,
            _ if id.contains("ocnvim-pane") => Self::Neovim,
            _ if id.starts_with("scroll-ses_") => Self::Timeline,
            _ if id.starts_with("sec-slot-") => Self::Tab,
            _ if id.contains("ses_") => Self::Session(id.to_owned()),
            _ => Self::None,
        }
    }
}

#[derive(Debug)]
pub enum Click<E = AXUIElement> {
    Press(E),
    Focus(E),
}

impl<E: Borrow<AXUIElement>> Click<E> {
    pub fn run(&self) -> Result<(), AXError> {
        match self {
            Self::Press(element) => element.borrow().perform_action("AXPress"),
            Self::Focus(element) => {
                let element = element.borrow();
                element.perform_action("AXPress").or_else(|_| element.set_bool_attribute("AXFocused", true))
            }
        }
    }
}

/// Presses what is drawn at a point, or what that is in.
pub fn press_at(app: &AXUIElement, (x, y): (f64, f64)) -> bool {
    const LEVELS: usize = 8;
    #[expect(clippy::cast_possible_truncation, reason = "screens are far smaller")]
    let Ok(Some(mut element)) = app.element_at_position(x as f32, y as f32) else { return false };
    for _ in 0..LEVELS {
        if element.action_names().is_ok_and(|names| names.iter().any(|name| name == "AXPress")) {
            return element.perform_action("AXPress").is_ok();
        }
        let Ok(Some(around)) = element.element_attribute("AXParent") else { return false };
        element = around;
    }
    false
}

#[derive(Debug)]
pub struct Target {
    pub click: Click,
    pub area: Rect,
    pub pane: Pane,
    /// Names the session it is for, among other things.
    pub session: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Column {
    pub area: Rect,
    pub pane: Pane,
}

/// A part that scrolls, such as the conversation, or a tool's output inside it.
#[derive(Debug)]
pub struct Region {
    pub element: AXUIElement,
    /// Empty while it is out of view.
    pub area: Rect,
    /// All of it, also what is out of view.
    pub frame: Rect,
    pub pane: Pane,
    /// The one around it, by its place in `Scan::regions`.
    pub outer: Option<usize>,
}

impl Region {
    /// Whether it is worth choosing by itself.
    pub fn is_tall(&self) -> bool {
        self.area.h >= MIN_SCROLL
    }
}

/// Whether `inner` is the region `outer`, or somewhere inside it.
pub fn is_within(regions: &[Region], inner: Option<usize>, outer: usize) -> bool {
    std::iter::successors(inner, |&at| regions.get(at)?.outer).any(|at| at == outer)
}

/// How the places of a text's letters are known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Letters {
    /// The app tells them.
    Told,
    /// From the usual width of each letter.
    Guessed,
    Unknown,
}

#[derive(Debug)]
pub struct Text {
    pub element: AXUIElement,
    pub value: String,
    pub frame: Rect,
    /// The part of it in view.
    pub area: Option<Rect>,
    /// The largest scrolling part around it that is worth choosing.
    pub region: Option<Rect>,
    /// The smallest one, by its place in `Scan::regions`.
    pub within: Option<usize>,
    pub pane: Pane,
    /// What a click on it presses, by its place in `Scan::controls`.
    pub control: Option<usize>,
    pub letters: Letters,
    /// Links in it.
    pub links: Vec<Link>,
}

#[derive(Debug)]
pub struct Link {
    pub element: AXUIElement,
    pub area: Rect,
}

#[derive(Debug, Default)]
pub struct Scan {
    pub window: Rect,
    pub targets: Vec<Target>,
    pub texts: Vec<Text>,
    pub regions: Vec<Region>,
    /// What the texts are in that can be clicked, only for `Want::Near`.
    pub controls: Vec<AXUIElement>,
    /// Buttons outside the parts that scroll; some float over them. Only for `Want::Near`.
    pub loose: Vec<Rect>,
    pub panes: Vec<Column>,
    /// The terminal showing in the side panel.
    pub terminal: Option<String>,
    /// Whether a web page shows there.
    pub page: bool,
    pub neovim: Option<Rect>,
    /// The open tabs in their order; empty for one scrolled out of view.
    pub tabs: Vec<Option<Rect>>,
    /// Buttons with their identifier and tooltip, only for `Want::Shortcuts`.
    pub buttons: Vec<Button>,
}

#[derive(Debug)]
pub struct Button {
    pub area: Rect,
    pub id: Option<String>,
    pub help: Option<String>,
}

struct Node {
    role: Role,
    mark: Mark,
    frame: Rect,
    children: Vec<AXUIElement>,
}

impl Node {
    fn read(element: &AXUIElement) -> Option<Self> {
        let values = element
            .copy_multiple_attribute_values(
                &["AXRole", "AXFrame", "AXChildren", "AXIdentifier"],
                AXCopyMultipleAttributeOptions::NONE,
            )
            .ok()?;
        let [role, frame, children, id] = values.as_slice() else {
            return None;
        };
        Some(Self {
            role: role.as_string().as_deref().map_or(Role::Other, Role::parse),
            mark: id.as_string().as_deref().map_or(Mark::None, Mark::parse),
            frame: frame.as_rect().map(rect).unwrap_or_default(),
            children: children
                .as_array()
                .map(|children| children.iter().filter_map(AXValue::as_element).collect())
                .unwrap_or_default(),
        })
    }
}

pub fn rect(from: axuielement::AXRect) -> Rect {
    Rect { x: from.origin.x, y: from.origin.y, w: from.size.width, h: from.size.height }
}

/// What the keyboard is in, if that keeps its keys.
pub fn focused_field(app: &AXUIElement) -> Option<Field> {
    let focused = app.element_attribute("AXFocusedUIElement").ok()??;
    let id = focused.string_attribute("AXIdentifier").ok().flatten();
    if matches!(id.as_deref().map(Mark::parse), Some(Mark::Page)) {
        return Some(Field::Page);
    }
    let role = focused.string_attribute("AXRole").ok()??;
    if Role::parse(&role) != Role::Field {
        return None;
    }
    Some(if id.as_deref() == Some("terminal-rows") {
        Field::Terminal { id: terminal_around(focused) }
    } else {
        Field::Text
    })
}

/// Whether what has the keyboard does something of its own on Space, such as a button or a text field.
pub fn uses_space(app: &AXUIElement) -> bool {
    const ROLES: [&str; 8] =
        ["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuItem", "AXTextField", "AXTextArea", "AXSlider"];
    let focused = app.element_attribute("AXFocusedUIElement").ok().flatten();
    let role = focused.and_then(|element| element.string_attribute("AXRole").ok().flatten());
    role.is_some_and(|role| ROLES.contains(&role.as_str()))
}

/// The message box, with its buttons, while the keyboard is in it.
pub fn composer(app: &AXUIElement) -> Option<Rect> {
    const LEVELS: usize = 12;
    let mut element = app.element_attribute("AXFocusedUIElement").ok()??;
    for _ in 0..LEVELS {
        if element.string_attribute("AXIdentifier").ok().flatten().as_deref() == Some("composer") {
            return element.rect_attribute("AXFrame").ok()?.map(rect);
        }
        element = element.element_attribute("AXParent").ok()??;
    }
    None
}

fn terminal_around(mut element: AXUIElement) -> Option<String> {
    const LEVELS: usize = 4;
    for _ in 0..LEVELS {
        element = element.element_attribute("AXParent").ok()??;
        if let Some(id) = element.string_attribute("AXIdentifier").ok().flatten()
            && let Mark::Terminal(id) = Mark::parse(&id)
        {
            return Some(id);
        }
    }
    None
}

fn links(children: Vec<AXUIElement>) -> Vec<Link> {
    let link = |element: AXUIElement| {
        let area = element.rect_attribute("AXFrame").ok()?.map(rect)?;
        Some(Link { element, area })
    };
    children.into_iter().filter_map(link).collect()
}

pub fn window_area(app: &AXUIElement) -> Option<Rect> {
    window(app)?.rect_attribute("AXFrame").ok()?.map(rect)
}

/// The window the keyboard is in.
fn window(app: &AXUIElement) -> Option<AXUIElement> {
    let one = |name| app.element_attribute(name).ok().flatten();
    one("AXFocusedWindow")
        .or_else(|| one("AXMainWindow"))
        .or_else(|| app.element_array_attribute("AXWindows").ok()?.into_iter().next())
}

struct Walk {
    want: Want,
    scan: Scan,
}

/// What is known on the way down.
#[derive(Clone, Copy)]
struct Place {
    pane: Pane,
    clip: Rect,
    /// Where texts are still worth reading.
    band: Rect,
    region: Option<Rect>,
    within: Option<usize>,
    /// Inside something to click, by its place in `Scan::controls`.
    control: Option<usize>,
    letters: Letters,
    depth: usize,
}

impl Walk {
    fn visit(&mut self, element: AXUIElement, place: Place) {
        let Some(node) = Node::read(&element) else {
            return;
        };
        let area = node.frame.intersect(place.clip).filter(|area| area.w >= MIN_SIDE && area.h >= MIN_SIDE);
        if matches!(node.mark, Mark::Tab) {
            self.scan.tabs.push(area);
        }
        // Rows scrolled away are skipped with all they hold. Groups may have no size of their own.
        let gone = match self.want {
            Want::Near { .. } => !node.frame.is_empty() && node.frame.intersect(place.band).is_none(),
            Want::Clickable | Want::Text | Want::Regions | Want::Shortcuts => !node.frame.is_empty() && area.is_none(),
        };
        if gone {
            return;
        }
        let mut inside = Place { depth: place.depth + 1, ..place };
        let mut session = None;
        match node.mark {
            Mark::Pane(pane) => {
                inside.pane = pane;
                let shown = area.filter(|area| area.w >= MIN_PANE);
                self.scan.panes.extend(shown.map(|area| Column { area, pane }));
                if matches!(self.want, Want::Near { pane: wanted, .. } if wanted != pane) {
                    return;
                }
            }
            Mark::Terminal(id) if place.pane == Pane::Side && area.is_some() => self.scan.terminal = Some(id),
            Mark::Session(id) => session = Some(id),
            Mark::Page if place.pane == Pane::Side && area.is_some() => self.scan.page = true,
            Mark::Neovim => self.scan.neovim = self.scan.neovim.or(area),
            Mark::Timeline if self.want == Want::Shortcuts => return,
            Mark::Terminal(_) | Mark::Page | Mark::Tab | Mark::Timeline | Mark::None => {}
        }
        match node.role {
            Role::Scroll => {
                let area = area.unwrap_or_default();
                if area.is_empty() && !self.is_near() {
                    return;
                }
                inside = self.scroll(element, node.frame, area, inside);
            }
            Role::Control | Role::Field => match self.want {
                Want::Near { .. } | Want::Text if node.role == Role::Control => {
                    return self.control(element, node.frame, node.children, area, place);
                }
                Want::Shortcuts => {
                    if let Some(area) = area {
                        let word = |name| element.string_attribute(name).ok().flatten().filter(|word| !word.is_empty());
                        self.scan.buttons.push(Button { area, id: word("AXIdentifier"), help: word("AXHelp") });
                    }
                    return;
                }
                Want::Clickable => {
                    if let Some(area) = area {
                        let click = if node.role == Role::Field { Click::Focus(element) } else { Click::Press(element) };
                        self.click(Target { click, area, pane: place.pane, session });
                    }
                    if node.role == Role::Field {
                        return;
                    }
                }
                Want::Near { .. } | Want::Text | Want::Regions => return,
            },
            Role::Text => {
                if (self.is_near() || self.want == Want::Text)
                    && node.frame.w >= MIN_SIDE
                    && node.frame.h >= MIN_SIDE
                    && let Ok(Some(value)) = element.string_attribute("AXValue")
                    && !value.trim().is_empty()
                {
                    let links = if self.is_near() { links(node.children) } else { Vec::new() };
                    self.text(element, value, node.frame, area, links, place);
                }
                return;
            }
            Role::Heading => {
                if (self.is_near() || self.want == Want::Text)
                    && node.children.is_empty()
                    && node.frame.w >= MIN_SIDE
                    && node.frame.h >= MIN_SIDE
                    && let Ok(Some(value)) = element.string_attribute("AXTitle")
                    && !value.trim().is_empty()
                {
                    return self.text(element, value, node.frame, area, Vec::new(), Place { letters: Letters::Guessed, ..place });
                }
            }
            Role::Other => {
                if self.want == Want::Clickable
                    && let Some(area) = area
                    && element.action_names().is_ok_and(|names| names.iter().any(|name| name == "AXPress"))
                {
                    self.click(Target { click: Click::Press(element), area, pane: place.pane, session });
                }
            }
        }
        if place.depth < MAX_DEPTH {
            for child in node.children {
                self.visit(child, inside);
            }
        }
    }

    fn is_near(&self) -> bool {
        matches!(self.want, Want::Near { .. })
    }

    /// Adds a part that scrolls; the place of what is in it.
    fn scroll(&mut self, element: AXUIElement, frame: Rect, area: Rect, place: Place) -> Place {
        let region = Region { element, area, frame, pane: place.pane, outer: place.within };
        let reach = match self.want {
            Want::Near { above, below, .. } if place.within.is_none() => frame.grown(above, below),
            _ => frame.grown(frame.h, frame.h),
        };
        let inside = Place {
            clip: area,
            // Beside the column there may be nothing, but what is above and below comes into view
            band: if place.within.is_none() { reach } else { reach.intersect(place.band).unwrap_or_default() },
            within: Some(self.scan.regions.len()),
            region: place.region.or_else(|| region.is_tall().then_some(area)),
            ..place
        };
        self.scan.regions.push(region);
        inside
    }

    fn text(&mut self, element: AXUIElement, value: String, frame: Rect, area: Option<Rect>, links: Vec<Link>, place: Place) {
        let Place { region, within, pane, control, letters, .. } = place;
        self.scan.texts.push(Text { element, value, frame, area, region, within, pane, control, letters, links });
    }

    /// The texts in something to click. The app may tell only its name, which is worth reading when it is
    /// wide enough to show it, unlike an icon's.
    fn control(&mut self, element: AXUIElement, frame: Rect, children: Vec<AXUIElement>, area: Option<Rect>, place: Place) {
        const WIDE: f64 = 1.6;
        let known = self.scan.texts.len();
        let control = Some(self.scan.controls.len());
        if place.within.is_none() {
            self.scan.loose.extend(area);
        }
        // Another handle on the same element, which is also what its name is read from
        self.scan.controls.push(AXUIElement::clone(&element));
        if place.depth < MAX_DEPTH {
            for child in children {
                self.visit(child, Place { control, depth: place.depth + 1, ..place });
            }
        }
        if self.scan.texts.len() == known
            && place.within.is_some()
            && !place.clip.is_empty()
            && frame.w >= frame.h * WIDE
            && frame.h >= MIN_SIDE
            && let Ok(Some(name)) = element.string_attribute("AXTitle")
            && !name.trim().is_empty()
        {
            self.text(element, name, frame, area, Vec::new(), Place { control, letters: Letters::Unknown, ..place });
        }
    }

    fn click(&mut self, target: Target) {
        if !self.scan.targets.iter().rev().take(8).any(|known| known.area.is_near(target.area)) {
            self.scan.targets.push(target);
        }
    }
}

/// Lets the app bring its tree up to date: it stops doing so while nobody asks, and the first
/// answer after that can be from before the last scroll.
pub fn wake(app: &AXUIElement) {
    if window(app).and_then(|window| Node::read(&window)).is_some() {
        std::thread::sleep(Duration::from_millis(35));
    }
}

/// The app builds its tree when first asked, so an empty answer is worth another try.
pub fn scan(app: &AXUIElement, want: Want) -> Option<Scan> {
    const TRIES: usize = 8;
    for attempt in 0..TRIES {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(40));
        }
        let Some(window) = window(app) else { continue };
        let Some(node) = Node::read(&window) else {
            continue;
        };
        let mut walk = Walk { want, scan: Scan { window: node.frame, ..Scan::default() } };
        let place = Place {
            pane: Pane::Main,
            clip: node.frame,
            band: node.frame,
            region: None,
            within: None,
            control: None,
            letters: Letters::Told,
            depth: 0,
        };
        // The window's own children are the page and its traffic lights; only the page has more inside.
        for child in node.children {
            if matches!(Node::read(&child), Some(child) if child.role == Role::Other && !child.children.is_empty()) {
                walk.visit(child, place);
            }
        }
        let found = match want {
            Want::Clickable => walk.scan.targets.len(),
            Want::Text | Want::Near { .. } => walk.scan.texts.len(),
            Want::Shortcuts => walk.scan.buttons.len(),
            Want::Regions => walk.scan.regions.iter().filter(|region| region.is_tall()).count(),
        };
        if found > 0 {
            return Some(walk.scan);
        }
    }
    None
}
