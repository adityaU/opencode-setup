//! What each key does: something here, or a key press for the page.

use serde::Serialize;

use crate::input::{Key, Mods};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Command {
    Close,
    Reload,
    Outside,
    Copy,
    Find,
    Zoom(Zoom),
    /// Lines down.
    Scroll(i32),
    /// Half pages down.
    HalfPages(i32),
    Top,
    Bottom,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Zoom {
    In,
    Out,
    Reset,
}

/// Works even while the page has a text field focused.
pub const fn always(key: Key, mods: Mods) -> Option<Command> {
    if matches!(key, Key::Char('q' | 'c')) && mods.has(Mods::CTRL) { Some(Command::Close) } else { None }
}

/// Works unless something is being typed into the page.
pub const fn while_reading(key: Key, mods: Mods) -> Option<Command> {
    let Key::Char(c) = key else { return None };
    if mods.has(Mods::CTRL) || mods.has(Mods::ALT) || mods.has(Mods::SUPER) {
        return None;
    }
    Some(match c {
        'q' => Command::Close,
        'r' => Command::Reload,
        'o' => Command::Outside,
        'y' => Command::Copy,
        '/' => Command::Find,
        '+' | '=' => Command::Zoom(Zoom::In),
        '-' => Command::Zoom(Zoom::Out),
        '0' => Command::Zoom(Zoom::Reset),
        'j' => Command::Scroll(3),
        'k' => Command::Scroll(-3),
        'd' => Command::HalfPages(1),
        'u' => Command::HalfPages(-1),
        'g' => Command::Top,
        'G' => Command::Bottom,
        _ => return None,
    })
}

/// `Input.dispatchKeyEvent`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEvent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    key: &'a str,
    code: &'a str,
    windows_virtual_key_code: u32,
    modifiers: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
}

/// Modifiers as the `DevTools` protocol numbers them.
pub fn modifiers(mods: Mods) -> u8 {
    [(Mods::ALT, 1), (Mods::CTRL, 2), (Mods::SUPER, 4), (Mods::SHIFT, 8)]
        .iter()
        .filter(|(modifier, _)| mods.has(*modifier))
        .map(|(_, bit)| bit)
        .sum()
}

/// A key's press and release.
pub struct Stroke {
    name: [u8; 4],
    code: [u8; 4],
    key: Key,
    mods: Mods,
}

impl Stroke {
    pub const fn new(key: Key, mods: Mods) -> Self {
        Self { name: [0; 4], code: *b"Key?", key, mods }
    }

    pub fn events(&mut self) -> [KeyEvent<'_>; 2] {
        let modifiers = modifiers(self.mods);
        let plain = !(self.mods.has(Mods::CTRL) || self.mods.has(Mods::ALT) || self.mods.has(Mods::SUPER));
        let (key, code, number, text): (&str, &str, u32, Option<&str>) = match self.key {
            Key::Enter => ("Enter", "Enter", 13, Some("\r")),
            Key::Tab => ("Tab", "Tab", 9, None),
            Key::Backspace => ("Backspace", "Backspace", 8, None),
            Key::Escape => ("Escape", "Escape", 27, None),
            Key::Delete => ("Delete", "Delete", 46, None),
            Key::Up => ("ArrowUp", "ArrowUp", 38, None),
            Key::Down => ("ArrowDown", "ArrowDown", 40, None),
            Key::Left => ("ArrowLeft", "ArrowLeft", 37, None),
            Key::Right => ("ArrowRight", "ArrowRight", 39, None),
            Key::Home => ("Home", "Home", 36, None),
            Key::End => ("End", "End", 35, None),
            Key::PageUp => ("PageUp", "PageUp", 33, None),
            Key::PageDown => ("PageDown", "PageDown", 34, None),
            Key::Char(' ') => (" ", "Space", 32, Some(" ")),
            Key::Char(c) => {
                let name: &str = c.encode_utf8(&mut self.name);
                let upper = c.to_ascii_uppercase();
                let number = if c.is_ascii_alphanumeric() { u32::from(upper) } else { 0 };
                let code = match self.code.last_mut() {
                    Some(last) if c.is_ascii_alphabetic() => {
                        *last = u8::try_from(upper).unwrap_or(b'A');
                        std::str::from_utf8(&self.code).unwrap_or_default()
                    }
                    Some(_) | None => "",
                };
                (name, code, number, Some(name))
            }
        };
        let event = |kind, text| KeyEvent { kind, key, code, windows_virtual_key_code: number, modifiers, text };
        [event("keyDown", text.filter(|_| plain)), event("keyUp", None)]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_letters_are_commands_only_without_modifiers() {
        assert_eq!(while_reading(Key::Char('q'), Mods::NONE), Some(Command::Close));
        assert_eq!(while_reading(Key::Char('q'), Mods::ALT), None);
        assert_eq!(while_reading(Key::Enter, Mods::NONE), None);
        assert_eq!(always(Key::Char('q'), Mods::CTRL), Some(Command::Close));
        assert_eq!(always(Key::Char('q'), Mods::NONE), None);
    }

    #[test]
    fn types_text_but_not_shortcuts() -> Result<(), serde_json::Error> {
        let mut typed = Stroke::new(Key::Char('a'), Mods::NONE);
        let [down, up] = typed.events();
        assert_eq!(
            serde_json::to_string(&down)?,
            r#"{"type":"keyDown","key":"a","code":"KeyA","windowsVirtualKeyCode":65,"modifiers":0,"text":"a"}"#
        );
        assert_eq!((up.kind, up.text), ("keyUp", None));
        let mut find = Stroke::new(Key::Char('f'), Mods::CTRL);
        let [down, _] = find.events();
        assert_eq!((down.text, down.modifiers), (None, 2));
        Ok(())
    }
}
