//! Reads what the app shows from its accessibility tree: things to click, texts and scrolling parts.

use crate::geometry::Rect;
use axuielement::{AXCopyMultipleAttributeOptions, AXError, AXUIElement, AXValue};
use std::time::Duration;

/// Smaller than this is hidden text for screen readers, or a sliver at an edge.
const MIN_SIDE: f64 = 4.0;
/// Parts at least this high are worth scrolling; the message box isn't.
const MIN_SCROLL: f64 = 120.0;
/// Rows of buttons and chips scroll too, but nesting this deep is a loop.
const MAX_DEPTH: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Want {
    Clickable,
    /// Texts in view.
    Text,
    /// Every text, also those scrolled out of view.
    AllText,
    Regions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    /// Clicked with a press.
    Control,
    /// Clicked by putting the keyboard in it.
    Field,
    Text,
    Scroll,
    /// Clickable only when it says so.
    Other,
}

impl Role {
    fn parse(name: &str) -> Self {
        match name {
            "AXButton" | "AXLink" | "AXRadioButton" | "AXCheckBox" | "AXPopUpButton" | "AXMenuButton"
            | "AXMenuItem" | "AXDisclosureTriangle" | "AXSwitch" | "AXSlider" => Self::Control,
            "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" => Self::Field,
            "AXStaticText" => Self::Text,
            "AXScrollArea" => Self::Scroll,
            _ => Self::Other,
        }
    }
}

#[derive(Debug)]
pub enum Click {
    Press(AXUIElement),
    Focus(AXUIElement),
}

impl Click {
    pub fn run(&self) -> Result<(), AXError> {
        match self {
            Self::Press(element) => element.perform_action("AXPress"),
            Self::Focus(element) => {
                element.perform_action("AXPress").or_else(|_| element.set_bool_attribute("AXFocused", true))
            }
        }
    }
}

#[derive(Debug)]
pub struct Target {
    pub click: Click,
    pub area: Rect,
}

#[derive(Debug)]
pub struct Text {
    pub element: AXUIElement,
    pub value: String,
    pub frame: Rect,
    /// The part of it in view.
    pub area: Option<Rect>,
    /// The scrolling part it is in.
    pub region: Option<Rect>,
}

#[derive(Debug, Default)]
pub struct Scan {
    pub window: Rect,
    pub targets: Vec<Target>,
    pub texts: Vec<Text>,
    pub regions: Vec<Rect>,
}

struct Node {
    role: Role,
    frame: Rect,
    children: Vec<AXUIElement>,
}

impl Node {
    fn read(element: &AXUIElement) -> Option<Self> {
        let values = element
            .copy_multiple_attribute_values(&["AXRole", "AXFrame", "AXChildren"], AXCopyMultipleAttributeOptions::NONE)
            .ok()?;
        let [role, frame, children] = values.as_slice() else { return None };
        Some(Self {
            role: role.as_string().as_deref().map_or(Role::Other, Role::parse),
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
    clip: Rect,
    region: Option<Rect>,
    depth: usize,
}

impl Walk {
    fn visit(&mut self, element: AXUIElement, place: Place) {
        let Some(node) = Node::read(&element) else { return };
        let area = node.frame.intersect(place.clip).filter(|area| area.w >= MIN_SIDE && area.h >= MIN_SIDE);
        // Rows scrolled away are skipped with all they hold. Groups may have no size of their own.
        if area.is_none() && !node.frame.is_empty() && self.want != Want::AllText {
            return;
        }
        let mut inside = Place { depth: place.depth + 1, ..place };
        match node.role {
            Role::Scroll => {
                let Some(area) = area else { return };
                inside.clip = area;
                if area.h >= MIN_SCROLL {
                    inside.region = Some(area);
                    self.scan.regions.push(area);
                }
            }
            Role::Control | Role::Field => {
                if self.want == Want::Clickable
                    && let Some(area) = area
                {
                    let click = if node.role == Role::Field { Click::Focus(element) } else { Click::Press(element) };
                    self.click(click, area);
                }
                // A button's label is not text to copy, and it holds nothing else to click.
                if node.role == Role::Field || self.want != Want::Clickable {
                    return;
                }
            }
            Role::Text => {
                if matches!(self.want, Want::Text | Want::AllText)
                    && node.frame.w >= MIN_SIDE
                    && node.frame.h >= MIN_SIDE
                    && let Ok(Some(value)) = element.string_attribute("AXValue")
                    && !value.trim().is_empty()
                {
                    self.scan.texts.push(Text { element, value, frame: node.frame, area, region: place.region });
                }
                return;
            }
            Role::Other => {
                if self.want == Want::Clickable
                    && let Some(area) = area
                    && element.action_names().is_ok_and(|names| names.iter().any(|name| name == "AXPress"))
                {
                    self.click(Click::Press(element), area);
                }
            }
        }
        if place.depth < MAX_DEPTH {
            for child in node.children {
                self.visit(child, inside);
            }
        }
    }

    fn click(&mut self, click: Click, area: Rect) {
        if !self.scan.targets.iter().rev().take(8).any(|known| known.area.is_near(area)) {
            self.scan.targets.push(Target { click, area });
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
        let Some(node) = Node::read(&window) else { continue };
        let mut walk = Walk { want, scan: Scan { window: node.frame, ..Scan::default() } };
        let place = Place { clip: node.frame, region: None, depth: 0 };
        // The window's own children are the page and its traffic lights; only the page has more inside.
        for child in node.children {
            if matches!(Node::read(&child), Some(child) if child.role == Role::Other && !child.children.is_empty()) {
                walk.visit(child, place);
            }
        }
        let found = match want {
            Want::Clickable => walk.scan.targets.len(),
            Want::Text | Want::AllText => walk.scan.texts.len(),
            Want::Regions => walk.scan.regions.len(),
        };
        if found > 0 {
            return Some(walk.scan);
        }
    }
    None
}
