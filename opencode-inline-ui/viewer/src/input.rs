//! What the terminal sends: keys, the mouse, pasted text and replies about images.

/// Longest unfinished sequence kept, which only pasted text comes near.
const MAX_PENDING: usize = 4 << 20;
const PASTE_END: &[u8] = b"\x1b[201~";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Mods(u8);

impl Mods {
    pub const NONE: Self = Self(0);
    pub const SHIFT: Self = Self(1);
    pub const ALT: Self = Self(2);
    pub const CTRL: Self = Self(4);
    pub const SUPER: Self = Self(8);

    pub const fn has(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    const fn with(self, other: Self, on: bool) -> Self {
        if on { Self(self.0 | other.0) } else { self }
    }

    /// From a key's modifier parameter, which counts from one.
    const fn from_param(param: u32) -> Self {
        let bits = param.saturating_sub(1);
        Self::NONE
            .with(Self::SHIFT, bits & 1 != 0)
            .with(Self::ALT, bits & 2 != 0)
            .with(Self::CTRL, bits & 4 != 0)
            .with(Self::SUPER, bits & 8 != 0)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Key {
    Char(char),
    Enter,
    Tab,
    Backspace,
    Escape,
    Delete,
    Up,
    Down,
    Left,
    Right,
    Home,
    End,
    PageUp,
    PageDown,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Button {
    Left,
    Middle,
    Right,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Action {
    Press(Button),
    Release(Button),
    /// Moved, with a button held or not.
    Move(Option<Button>),
    /// Wheel steps to the right and down.
    Wheel(i8, i8),
}

/// In pixels or cells, whichever the terminal reports, from zero.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Mouse {
    pub action: Action,
    pub x: u32,
    pub y: u32,
    pub mods: Mods,
}

#[derive(PartialEq, Eq, Debug)]
pub enum Event {
    Key(Key, Mods),
    Mouse(Mouse),
    Paste(Box<str>),
    /// The terminal is done with an image, whether it could show it or not.
    ImageDone,
    /// Whether mouse positions come in pixels.
    PixelMouse(bool),
}

enum Parsed {
    /// More bytes have to come.
    Partial,
    /// This many bytes, which may mean nothing to us.
    Took(usize, Option<Event>),
}

#[derive(Default)]
pub struct Parser {
    pending: Vec<u8>,
    at: usize,
}

impl Parser {
    pub fn feed(&mut self, bytes: &[u8]) {
        self.pending.drain(..self.at.min(self.pending.len()));
        self.at = 0;
        if self.pending.len().saturating_add(bytes.len()) > MAX_PENDING {
            self.pending.clear();
        }
        self.pending.extend_from_slice(bytes);
    }

    pub fn next_event(&mut self) -> Option<Event> {
        loop {
            match parse(self.pending.get(self.at..)?) {
                Parsed::Partial => return None,
                Parsed::Took(len, event) => {
                    self.at = self.at.saturating_add(len.max(1));
                    if event.is_some() {
                        return event;
                    }
                }
            }
        }
    }
}

fn parse(bytes: &[u8]) -> Parsed {
    match *bytes {
        [] | [0x1b] | [0x1b, b'O'] => Parsed::Partial,
        [0x1b, b'[', ref rest @ ..] => parse_csi(bytes, rest),
        [0x1b, b'O', last, ..] => Parsed::Took(3, letter_key(last).map(|key| Event::Key(key, Mods::NONE))),
        [0x1b, b'_' | b']' | b'P', ref rest @ ..] => parse_string(bytes, rest),
        [0x1b, ref rest @ ..] => match parse(rest) {
            Parsed::Took(len, Some(Event::Key(key, mods))) => {
                Parsed::Took(len.saturating_add(1), Some(Event::Key(key, mods.with(Mods::ALT, true))))
            }
            Parsed::Took(..) => Parsed::Took(1, None),
            Parsed::Partial => Parsed::Partial,
        },
        [byte, ..] if byte < 0x20 || byte == 0x7f => Parsed::Took(1, control_key(byte)),
        [first, ..] => parse_char(bytes, first),
    }
}

fn control_key(byte: u8) -> Option<Event> {
    let (key, mods) = match byte {
        b'\r' | b'\n' => (Key::Enter, Mods::NONE),
        b'\t' => (Key::Tab, Mods::NONE),
        0x7f | 0x08 => (Key::Backspace, Mods::NONE),
        1..=26 => (Key::Char(char::from(byte | 0x60)), Mods::CTRL),
        _ => return None,
    };
    Some(Event::Key(key, mods))
}

fn parse_char(bytes: &[u8], first: u8) -> Parsed {
    let len = match first {
        0xc0..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf7 => 4,
        _ => 1,
    };
    let Some(encoded) = bytes.get(..len) else { return Parsed::Partial };
    match std::str::from_utf8(encoded).ok().and_then(|text| text.chars().next()) {
        Some(c) => Parsed::Took(len, Some(Event::Key(Key::Char(c), Mods::NONE))),
        None => Parsed::Took(1, None),
    }
}

/// `ESC _ … ESC \` and the like. Only replies about images matter, and those are the only `ESC _ G`.
fn parse_string(bytes: &[u8], rest: &[u8]) -> Parsed {
    let end = rest.iter().position(|b| matches!(b, 0x1b | 0x07));
    let Some(end) = end else { return Parsed::Partial };
    let closing = if rest.get(end) == Some(&0x07) { 1 } else { 2 };
    let len = end.saturating_add(2).saturating_add(closing);
    if len > bytes.len() {
        return Parsed::Partial;
    }
    Parsed::Took(len, bytes.starts_with(b"\x1b_G").then_some(Event::ImageDone))
}

fn parse_csi(bytes: &[u8], rest: &[u8]) -> Parsed {
    let Some(end) = rest.iter().position(|b| matches!(b, 0x40..=0x7e)) else { return Parsed::Partial };
    let (Some(params), Some(&last)) = (rest.get(..end), rest.get(end)) else { return Parsed::Partial };
    let len = end.saturating_add(3);
    if (params, last) == (b"200", b'~') {
        return parse_paste(bytes.get(len..).unwrap_or_default(), len);
    }
    let event = match *params {
        [b'<', ref mouse @ ..] => mouse_event(mouse, last),
        [b'?', ref mode @ .., b'$'] if last == b'y' => {
            let mut numbers = numbers(mode);
            (numbers.next() == Some(1016)).then(|| Event::PixelMouse(matches!(numbers.next(), Some(1..=3))))
        }
        _ => key_event(params, last),
    };
    Parsed::Took(len, event)
}

fn parse_paste(rest: &[u8], opening: usize) -> Parsed {
    let Some(end) = rest.windows(PASTE_END.len()).position(|w| w == PASTE_END) else { return Parsed::Partial };
    let text = String::from_utf8_lossy(rest.get(..end).unwrap_or_default());
    let len = opening.saturating_add(end).saturating_add(PASTE_END.len());
    Parsed::Took(len, Some(Event::Paste(text.into())))
}

/// `a;b;c`, taking the first part of `a:b`.
fn numbers(params: &[u8]) -> impl Iterator<Item = u32> {
    params.split(|b| *b == b';').map(|part| {
        part.iter()
            .take_while(|b| b.is_ascii_digit())
            .fold(0u32, |n, b| n.saturating_mul(10).saturating_add(u32::from(b & 0x0f)))
    })
}

const fn letter_key(last: u8) -> Option<Key> {
    Some(match last {
        b'A' => Key::Up,
        b'B' => Key::Down,
        b'C' => Key::Right,
        b'D' => Key::Left,
        b'H' => Key::Home,
        b'F' => Key::End,
        _ => return None,
    })
}

fn key_event(params: &[u8], last: u8) -> Option<Event> {
    let mut numbers = numbers(params);
    let (code, mods) = (numbers.next().unwrap_or(0), Mods::from_param(numbers.next().unwrap_or(1)));
    let key = match last {
        b'~' => match code {
            1 | 7 => Key::Home,
            3 => Key::Delete,
            4 | 8 => Key::End,
            5 => Key::PageUp,
            6 => Key::PageDown,
            _ => return None,
        },
        b'u' => match code {
            13 => Key::Enter,
            9 => Key::Tab,
            127 => Key::Backspace,
            27 => Key::Escape,
            // The rest of this range is keys without a character
            57344..=63743 => return None,
            code => Key::Char(char::from_u32(code)?),
        },
        b'Z' => return Some(Event::Key(Key::Tab, Mods::SHIFT)),
        last => letter_key(last)?,
    };
    Some(Event::Key(key, mods))
}

fn mouse_event(params: &[u8], last: u8) -> Option<Event> {
    let mut numbers = numbers(params);
    let (code, x, y) = (numbers.next()?, numbers.next()?, numbers.next()?);
    let button = match code & 3 {
        0 => Some(Button::Left),
        1 => Some(Button::Middle),
        2 => Some(Button::Right),
        _ => None,
    };
    let action = if code & 64 != 0 {
        match code & 3 {
            0 => Action::Wheel(0, -1),
            1 => Action::Wheel(0, 1),
            2 => Action::Wheel(-1, 0),
            _ => Action::Wheel(1, 0),
        }
    } else if code & 32 != 0 {
        Action::Move(button)
    } else if last == b'm' {
        Action::Release(button?)
    } else {
        Action::Press(button?)
    };
    let mods = Mods::NONE
        .with(Mods::SHIFT, code & 4 != 0)
        .with(Mods::ALT, code & 8 != 0)
        .with(Mods::CTRL, code & 16 != 0);
    Some(Event::Mouse(Mouse { action, x: x.saturating_sub(1), y: y.saturating_sub(1), mods }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(chunks: &[&[u8]]) -> Vec<Event> {
        let mut parser = Parser::default();
        let mut events = Vec::new();
        for chunk in chunks {
            parser.feed(chunk);
            while let Some(event) = parser.next_event() {
                events.push(event);
            }
        }
        events
    }

    #[test]
    fn reads_keys() {
        assert_eq!(
            read(&[b"a\x11\r\x7f\x1b[A\x1b[1;5C\x1b[6~\x1b[27u\x1b[113;5u\x1b[Z\x1bx", "é".as_bytes()]),
            [
                Event::Key(Key::Char('a'), Mods::NONE),
                Event::Key(Key::Char('q'), Mods::CTRL),
                Event::Key(Key::Enter, Mods::NONE),
                Event::Key(Key::Backspace, Mods::NONE),
                Event::Key(Key::Up, Mods::NONE),
                Event::Key(Key::Right, Mods::CTRL),
                Event::Key(Key::PageDown, Mods::NONE),
                Event::Key(Key::Escape, Mods::NONE),
                Event::Key(Key::Char('q'), Mods::CTRL),
                Event::Key(Key::Tab, Mods::SHIFT),
                Event::Key(Key::Char('x'), Mods::ALT),
                Event::Key(Key::Char('é'), Mods::NONE),
            ]
        );
    }

    #[test]
    fn reads_the_mouse() {
        let mouse = |action, mods| Event::Mouse(Mouse { action, x: 9, y: 19, mods });
        assert_eq!(
            read(&[b"\x1b[<0;10;20M\x1b[<32;10;20M\x1b[<0;10;20m\x1b[<35;10;20M\x1b[<81;10;20M"]),
            [
                mouse(Action::Press(Button::Left), Mods::NONE),
                mouse(Action::Move(Some(Button::Left)), Mods::NONE),
                mouse(Action::Release(Button::Left), Mods::NONE),
                mouse(Action::Move(None), Mods::NONE),
                mouse(Action::Wheel(0, 1), Mods::CTRL),
            ]
        );
    }

    #[test]
    fn waits_for_split_sequences_and_skips_unknown_ones() {
        assert_eq!(
            read(&[b"\x1b[20", b"0~hi \x1b[Ax\x1b[20", b"1~\x1b_Gi=1;O", b"K\x1b", b"\\\x1b[?1016;2$y\x1b[?62;22c\x1b]11;x\x07z"]),
            [
                Event::Paste("hi \x1b[Ax".into()),
                Event::ImageDone,
                Event::PixelMouse(true),
                Event::Key(Key::Char('z'), Mods::NONE),
            ]
        );
    }
}
