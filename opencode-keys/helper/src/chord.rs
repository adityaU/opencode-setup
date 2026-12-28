//! Shortcuts: what holding ⌘ or ⌃ leaves to press, and how that is written.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Modifier {
    Ctrl,
    Alt,
    Shift,
    Cmd,
}

impl Modifier {
    /// In the order a Mac writes them.
    const ALL: [Self; 4] = [Self::Ctrl, Self::Alt, Self::Shift, Self::Cmd];

    const fn bit(self) -> u8 {
        1 << self as u8
    }

    const fn glyph(self) -> char {
        match self {
            Self::Ctrl => '⌃',
            Self::Alt => '⌥',
            Self::Shift => '⇧',
            Self::Cmd => '⌘',
        }
    }

    fn from_glyph(glyph: char) -> Option<Self> {
        Self::ALL.into_iter().find(|modifier| modifier.glyph() == glyph)
    }

    /// As in Neovim's `<C-S-x>`.
    fn from_vim(letter: &str) -> Option<Self> {
        match letter {
            "C" | "c" => Some(Self::Ctrl),
            "M" | "m" | "A" | "a" => Some(Self::Alt),
            "S" | "s" => Some(Self::Shift),
            "D" | "d" => Some(Self::Cmd),
            _ => None,
        }
    }
}

/// A set of modifier keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Modifiers(u8);

impl Modifiers {
    #[must_use]
    pub const fn with(self, modifier: Modifier) -> Self {
        Self(self.0 | modifier.bit())
    }

    pub const fn has(self, modifier: Modifier) -> bool {
        self.0 & modifier.bit() != 0
    }

    /// Whether holding these asks for shortcuts. ⌥ and ⇧ alone also type characters.
    pub const fn leads(self) -> bool {
        self.has(Modifier::Cmd) || self.has(Modifier::Ctrl)
    }

    /// These without `held`, or `None` when some of `held` isn't part of them.
    const fn after(self, held: Self) -> Option<Self> {
        if self.0 & held.0 == held.0 { Some(Self(self.0 & !held.0)) } else { None }
    }

    pub fn iter(self) -> impl Iterator<Item = Modifier> {
        Modifier::ALL.into_iter().filter(move |&modifier| self.has(modifier))
    }
}

impl FromIterator<Modifier> for Modifiers {
    fn from_iter<I: IntoIterator<Item = Modifier>>(from: I) -> Self {
        from.into_iter().fold(Self::default(), Self::with)
    }
}

/// Keys pressed together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chord {
    modifiers: Modifiers,
    /// Letters are upper case, as on the keys.
    key: String,
}

impl Chord {
    pub fn new(modifiers: Modifiers, key: &str) -> Option<Self> {
        let key = key.trim();
        (!key.is_empty()).then(|| Self { modifiers, key: key.to_uppercase() })
    }

    pub fn modifiers(&self) -> Modifiers {
        self.modifiers
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    /// The shortcut a text ends with, as a tooltip does: `Toggle review ⌥ ⌘ B`.
    pub fn at_end(text: &str) -> Option<Self> {
        let start = text.find(|glyph| Modifier::from_glyph(glyph).is_some())?;
        let (_, tail) = text.split_at_checked(start)?;
        let mut modifiers = Modifiers::default();
        let mut rest = tail.trim();
        while let Some(glyph) = rest.chars().next()
            && let Some(modifier) = Modifier::from_glyph(glyph)
        {
            modifiers = modifiers.with(modifier);
            rest = rest.strip_prefix(glyph).unwrap_or_default().trim_start();
        }
        // More words after it make it a sentence about something else
        (!rest.contains(char::is_whitespace)).then(|| Self::new(modifiers, rest)).flatten()
    }

    /// Neovim's way, `<C-S-Up>`. `None` for keys without a modifier, and for several one after the other:
    /// once the first is pressed, Neovim's which-key shows the rest.
    pub fn from_vim(keys: &str) -> Option<Self> {
        let inside = keys.strip_prefix('<')?.strip_suffix('>').filter(|inside| !inside.contains('>'))?;
        // `<C-->` is Ctrl with the minus key
        let (names, key) = match inside.strip_suffix("--") {
            Some(names) => (names, "-"),
            None => inside.rsplit_once('-')?,
        };
        let modifiers = names.split('-').map(Modifier::from_vim).collect::<Option<Modifiers>>()?;
        let key = match key {
            "lt" => "<",
            "Bslash" => "\\",
            "Bar" => "|",
            "Up" => "↑",
            "Down" => "↓",
            "Left" => "←",
            "Right" => "→",
            "CR" | "Enter" | "Return" => "⏎",
            "Tab" => "⇥",
            "BS" => "⌫",
            "Esc" => "⎋",
            key => key,
        };
        Self::new(modifiers, key)
    }

    /// What is left to press while `held` is down, or `None` when this isn't reached from there.
    pub fn after(&self, held: Modifiers) -> Option<String> {
        let left = self.modifiers.after(held)?;
        let mut keys: String = left.iter().map(Modifier::glyph).collect();
        if !keys.is_empty() {
            keys.push(' ');
        }
        keys.push_str(&self.key);
        Some(keys)
    }
}

#[cfg(test)]
mod tests {
    use super::{Chord, Modifier, Modifiers};

    const CMD: [Modifier; 1] = [Modifier::Cmd];

    fn left(chord: Option<Chord>, held: &[Modifier]) -> Option<String> {
        chord?.after(held.iter().copied().collect::<Modifiers>())
    }

    #[test]
    fn tooltips() {
        assert_eq!(left(Chord::at_end("⌘ B"), &CMD).as_deref(), Some("B"));
        assert_eq!(left(Chord::at_end("Toggle review ⌥⌘B"), &CMD).as_deref(), Some("⌥ B"));
        assert_eq!(left(Chord::at_end("⇧ ⌘ F"), &[Modifier::Cmd, Modifier::Shift]).as_deref(), Some("F"));
        assert_eq!(left(Chord::at_end("⌘ B"), &[Modifier::Cmd, Modifier::Shift]), None);
        assert_eq!(left(Chord::at_end("⌘ B"), &[Modifier::Ctrl]), None);
        for other in ["⏎", "Click to zoom", "Press ⌘ to see more", "⌘", ""] {
            assert_eq!(Chord::at_end(other), None, "{other}");
        }
    }

    #[test]
    fn neovim() {
        let ctrl = [Modifier::Ctrl];
        assert_eq!(left(Chord::from_vim("<C-a>"), &ctrl).as_deref(), Some("A"));
        assert_eq!(left(Chord::from_vim("<C-S-Up>"), &ctrl).as_deref(), Some("⇧ ↑"));
        assert_eq!(left(Chord::from_vim("<C-->"), &ctrl).as_deref(), Some("-"));
        for other in ["<leader>x", "gd", "<C-W>d", "<C-W><C-D>", "<Plug>(a-b)", "<F5>", "<"] {
            assert_eq!(Chord::from_vim(other), None, "{other}");
        }
    }

    #[test]
    fn option_alone_types() {
        assert!(!Modifiers::from_iter([Modifier::Alt, Modifier::Shift]).leads());
        assert!(Modifiers::from_iter([Modifier::Alt, Modifier::Ctrl]).leads());
    }
}
