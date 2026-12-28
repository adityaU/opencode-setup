//! Presses a shortcut in the app, for its commands that plugins may not run.

use crate::chord::{Chord, Modifier};
use core_graphics::event::{CGEvent, CGEventFlags, CGKeyCode};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

/// Where a key is on the keyboard.
fn code(key: &str) -> Option<CGKeyCode> {
    /// By their place on a US keyboard, from code 0 on; a space where there is none of these.
    const LETTERS: &str = "ASDFHGZXCV BQWERYT123465=97-80]OU[IP LJ'K;\\,/NM.  `";
    match key {
        "⏎" => Some(36),
        "⇥" => Some(48),
        "SPACE" | "␣" => Some(49),
        "⌫" => Some(51),
        "⎋" => Some(53),
        "←" => Some(123),
        "→" => Some(124),
        "↓" => Some(125),
        "↑" => Some(126),
        " " => None,
        _ => LETTERS.char_indices().find(|&(at, _)| LETTERS.get(at..).is_some_and(|rest| rest.starts_with(key))).and_then(|(at, _)| CGKeyCode::try_from(at).ok()),
    }
}

/// Presses keys in one app alone. `false` when there is no such key.
pub fn press(pid: i32, chord: &Chord) -> bool {
    let flags = chord.modifiers().iter().fold(CGEventFlags::CGEventFlagNull, |flags, modifier| {
        flags
            | match modifier {
                Modifier::Ctrl => CGEventFlags::CGEventFlagControl,
                Modifier::Alt => CGEventFlags::CGEventFlagAlternate,
                Modifier::Shift => CGEventFlags::CGEventFlagShift,
                Modifier::Cmd => CGEventFlags::CGEventFlagCommand,
            }
    });
    let Some(code) = code(chord.key()) else { return false };
    [true, false].into_iter().all(|down| {
        // Keys held right now don't count
        let event = CGEventSource::new(CGEventSourceStateID::Private).and_then(|source| CGEvent::new_keyboard_event(source, code, down));
        event.is_ok_and(|event| {
            event.set_flags(flags);
            event.post_to_pid(pid);
            true
        })
    })
}

#[cfg(test)]
mod tests {
    use super::code;

    #[test]
    fn keys_are_where_the_system_has_them() {
        // From Carbon's list of virtual key codes
        for (key, at) in [
            ("A", 0), ("V", 9), ("B", 11), ("T", 17), ("1", 18), ("5", 23), ("=", 24), ("9", 25), ("-", 27), ("0", 29), ("O", 31),
            ("P", 35), ("L", 37), ("'", 39), ("K", 40), (";", 41), ("\\", 42), (",", 43), ("/", 44), ("M", 46), (".", 47), ("`", 50),
        ] {
            assert_eq!(code(key), Some(at), "{key}");
        }
        assert_eq!(code("F13"), None);
    }
}
