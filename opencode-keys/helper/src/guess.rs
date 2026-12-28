//! Where the letters of a heading are. The app tells only the place of all of it, so this goes by how wide
//! its font draws each letter. Off by a few pixels at most, on lines of usual length.

use crate::geometry::Rect;
use std::ops::Range;

/// From the space to `~` in Inter `SemiBold`, in thousandths of the font's size.
const WIDTHS: [u16; 95] = [
    248, 308, 396, 643, 649, 844, 662, 213, 394, 394, 543, 673, 295, 465, 290, 379, 666, 481, 621, 653, 665, 632, 648, 587, 646, 648, 290,
    295, 672, 673, 673, 545, 999, 724, 658, 743, 725, 608, 586, 755, 744, 275, 561, 677, 566, 906, 741, 774, 644, 775, 651, 649, 660, 734,
    724, 1007, 690, 705, 652, 394, 379, 394, 482, 468, 497, 574, 631, 578, 631, 594, 377, 625, 613, 261, 260, 569, 261, 898, 610, 609, 625,
    625, 397, 549, 380, 608, 576, 837, 563, 577, 562, 394, 357, 394, 673,
];
/// The font's size in a line's height.
const SIZE: f64 = 1.0 / 1.5;
/// Higher than this it has more than one line.
const LINE: f64 = 44.0;

fn width(c: char) -> f64 {
    let known = u32::from(c).checked_sub(32).and_then(|at| WIDTHS.get(usize::try_from(at).ok()?));
    let part = match known {
        Some(&width) => f64::from(width),
        // Of the scripts drawn in squares
        None if matches!(c, '\u{1100}'..='\u{11FF}' | '\u{2E80}'..='\u{D7FF}' | '\u{F900}'..='\u{FAFF}' | '\u{1F000}'..) => 1000.0,
        None => 600.0,
    };
    part / 1000.0
}

/// The place of some of a heading's UTF-16 units; `None` when it doesn't fit on one line.
pub fn bounds(text: &str, all: Rect, units: &Range<usize>) -> Option<Rect> {
    let size = all.h * SIZE;
    let (mut unit, mut x, mut start, mut end) = (0, 0.0, None, 0.0);
    for c in text.chars() {
        if units.contains(&unit) {
            start = start.or(Some(x));
        }
        x += width(c) * size;
        if units.contains(&unit) {
            end = x;
        }
        unit += c.len_utf16();
    }
    let start = start?;
    (all.h <= LINE && x <= all.w + size).then_some(Rect { x: all.x + start, w: end - start, ..all })
}

#[cfg(test)]
mod tests {
    use super::bounds;
    use crate::geometry::Rect;

    #[test]
    fn letters_are_side_by_side() {
        let all = Rect { x: 100.0, y: 0.0, w: 700.0, h: 22.5 };
        // The app draws this 109.3 wide
        let drawn = bounds("A heading here", all, &(0..14)).map(|area| area.w);
        assert!(drawn.is_some_and(|w| (w - 109.3).abs() < 1.0));
        let first = bounds("A heading here", all, &(0..2));
        let next = bounds("A heading here", all, &(2..3));
        assert_eq!(first.map(Rect::right), next.map(|area| area.x));
        assert_eq!(bounds("A heading here", Rect { w: 60.0, ..all }, &(0..1)), None);
        assert_eq!(bounds("A", all, &(1..2)), None);
    }
}
