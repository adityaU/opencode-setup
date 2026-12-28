//! Where Vim's keys lead on the text as it is drawn, line by line. `tui/motions.ts` has the same rules for
//! the terminal and `opencode-inline-ui/proxy/web/keys-web.js` for Web.

use crate::geometry::Rect;
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

/// Where a text's characters are drawn. Ranges are UTF-16 units, as the app counts.
pub trait Ruler {
    fn bounds(&self, text: usize, units: Range<usize>) -> Option<Rect>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// White space, and lines, blocks and icons drawn with characters.
    Blank,
    Word,
    Sign,
}

impl Kind {
    fn of(grapheme: &str) -> Self {
        match grapheme.chars().next() {
            None => Self::Blank,
            Some(c) if c.is_whitespace() || c.is_control() => Self::Blank,
            Some('\u{2500}'..='\u{259F}' | '\u{E000}'..='\u{F8FF}' | '\u{1FB00}'..='\u{1FBFF}' | '\u{F0000}'..='\u{FFFFD}') => {
                Self::Blank
            }
            Some(c) if c.is_alphanumeric() || c == '_' => Self::Word,
            Some(_) => Self::Sign,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Cell {
    unit: usize,
    kind: Kind,
}

/// One drawn line of one text.
#[derive(Debug)]
pub struct Run {
    /// The text, by its place in the list the rows were made from.
    pub text: usize,
    pub units: Range<usize>,
    pub area: Rect,
    cells: Vec<Cell>,
}

impl Run {
    pub fn new(text: usize, units: Range<usize>, area: Rect, line: &str) -> Self {
        let mut unit = units.start;
        let cells = line
            .graphemes(true)
            .map(|grapheme| {
                let cell = Cell { unit, kind: Kind::of(grapheme) };
                unit += grapheme.encode_utf16().count();
                cell
            })
            .collect();
        Self { text, units, area, cells }
    }

    /// The units of one character.
    fn cell(&self, at: usize) -> Range<usize> {
        let start = self.cells.get(at).map_or(self.units.end, |cell| cell.unit);
        start..self.cells.get(at + 1).map_or(self.units.end, |cell| cell.unit)
    }

    fn cell_at(&self, unit: usize) -> usize {
        self.cells.partition_point(|cell| cell.unit <= unit).saturating_sub(1)
    }
}

/// What is drawn side by side, such as the parts of a tool call's header.
#[derive(Debug)]
pub struct Row {
    pub runs: Vec<Run>,
    pub area: Rect,
    /// The part it scrolls in by itself, such as a tool's output, by its place in the list of those.
    pub boxed: Option<usize>,
}

impl Row {
    /// Characters from left to right.
    fn cells(&self) -> impl DoubleEndedIterator<Item = (usize, usize, Kind)> {
        self.runs.iter().enumerate().flat_map(|(run, on)| on.cells.iter().enumerate().map(move |(cell, at)| (run, cell, at.kind)))
    }

    fn first(&self) -> Option<(usize, usize)> {
        self.cells().find(|&(.., kind)| kind != Kind::Blank).map(|(run, cell, _)| (run, cell))
    }

    fn last(&self) -> Option<(usize, usize)> {
        self.cells().rfind(|&(.., kind)| kind != Kind::Blank).map(|(run, cell, _)| (run, cell))
    }

    fn has_text(&self) -> bool {
        self.first().is_some()
    }

    /// The first and last character of each word; signs in a row are a word too, as in Vim.
    fn words(&self) -> Vec<[(usize, usize); 2]> {
        let mut words: Vec<[(usize, usize); 2]> = Vec::new();
        let mut before = None;
        for (run, cell, kind) in self.cells() {
            if kind != Kind::Blank {
                match words.last_mut() {
                    Some([_, end]) if before == Some((run, kind)) => *end = (run, cell),
                    _ => words.push([(run, cell); 2]),
                }
            }
            before = Some((run, kind));
        }
        words
    }
}

/// Lines drawn at the same height become one row; `runs` are of one scrolling part, in any order.
pub fn rows(mut runs: Vec<Run>, boxed: Option<usize>) -> Vec<Row> {
    runs.sort_by(|a, b| a.area.center().1.total_cmp(&b.area.center().1));
    let mut rows: Vec<Row> = Vec::new();
    for run in runs {
        match rows.last_mut() {
            Some(row) if is_level(row.area, run.area) => {
                row.area = row.area.union(run.area);
                row.runs.push(run);
            }
            _ => rows.push(Row { area: run.area, runs: vec![run], boxed }),
        }
    }
    for row in &mut rows {
        row.runs.sort_by(|a, b| a.area.x.total_cmp(&b.area.x));
    }
    rows
}

fn is_level(a: Rect, b: Rect) -> bool {
    (a.center().1 - b.center().1).abs() < a.h.min(b.h) / 2.0
}

/// A character. Only valid for the rows it was made on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Spot {
    pub row: usize,
    run: usize,
    cell: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Motion {
    Left,
    Right,
    Up,
    Down,
    WordNext,
    WordBack,
    WordEnd,
    LineStart,
    LineEnd,
    BlockBack,
    BlockNext,
}

impl Motion {
    /// Whether it leads towards the end.
    pub fn is_onward(self) -> bool {
        !matches!(self, Self::Up | Self::WordBack | Self::BlockBack)
    }

    pub fn is_vertical(self) -> bool {
        matches!(self, Self::Up | Self::Down)
    }
}

/// The text and the units of the character at a spot.
pub fn units(rows: &[Row], at: Spot) -> Option<(usize, Range<usize>)> {
    let run = rows.get(at.row)?.runs.get(at.run)?;
    (at.cell < run.cells.len()).then(|| (run.text, run.cell(at.cell)))
}

/// The spot of a character of a text.
pub fn find(rows: &[Row], text: usize, unit: usize) -> Option<Spot> {
    let mut nearest = None;
    for (row, on) in rows.iter().enumerate() {
        for (run, on) in on.runs.iter().enumerate().filter(|(_, run)| run.text == text && !run.cells.is_empty()) {
            let spot = Spot { row, run, cell: on.cell_at(unit) };
            if on.units.contains(&unit) {
                return Some(spot);
            }
            if on.units.end <= unit || nearest.is_none() {
                nearest = Some(spot);
            }
        }
    }
    nearest
}

/// The nearest row with text from `row`, not counting `row`.
fn text_row(rows: &[Row], row: usize, down: bool) -> Option<usize> {
    if down {
        (row + 1..rows.len()).find(|&at| rows.get(at).is_some_and(Row::has_text))
    } else {
        (0..row.min(rows.len())).rfind(|&at| rows.get(at).is_some_and(Row::has_text))
    }
}

fn start(rows: &[Row], row: usize) -> Option<Spot> {
    rows.get(row)?.first().map(|(run, cell)| Spot { row, run, cell })
}

fn end(rows: &[Row], row: usize) -> Option<Spot> {
    rows.get(row)?.last().map(|(run, cell)| Spot { row, run, cell })
}

/// The character of a row's text nearest to a horizontal place.
fn at_x(rows: &[Row], row: usize, x: f64, ruler: &impl Ruler) -> Option<Spot> {
    let (first, last) = (start(rows, row)?, end(rows, row)?);
    let away = |area: Rect| (area.x - x).max(x - area.right()).max(0.0);
    let runs = &rows.get(row)?.runs;
    let (run, on) =
        runs.iter().enumerate().filter(|(_, run)| !run.cells.is_empty()).min_by(|(_, a), (_, b)| away(a.area).total_cmp(&away(b.area)))?;
    // The last character that starts at or before the place
    let (mut low, mut high) = (0, on.cells.len());
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        let Some(area) = ruler.bounds(on.text, on.cell(middle)) else { break };
        if area.x <= x { low = middle } else { high = middle }
    }
    Some(Spot { row, run, cell: low }.clamp(first, last))
}

/// The nearest text to a height, looking further down first. `within` tells the rows that count.
pub fn nearest(rows: &[Row], y: f64, x: f64, within: impl Fn(&Row) -> bool, ruler: &impl Ruler) -> Option<Spot> {
    let shown = || rows.iter().enumerate().filter(|(_, row)| row.has_text() && within(row));
    let row = shown()
        .find(|(_, row)| row.area.bottom() > y)
        .or_else(|| shown().last())
        .map(|(at, _)| at)?;
    at_x(rows, row, x, ruler)
}

/// Whether a paragraph starts at a row: there is an empty line above, or more room than between lines.
fn starts_block(rows: &[Row], at: usize) -> bool {
    const GAP: f64 = 0.5;
    let Some(row) = rows.get(at).filter(|row| row.has_text()) else { return false };
    let Some(above) = at.checked_sub(1).and_then(|above| rows.get(above)) else { return false };
    !above.has_text() || above.boxed != row.boxed || row.area.y - above.area.bottom() > row.area.h.min(above.area.h) * GAP
}

/// Where a key leads, or `None` if that is past the rows given. `x` is the place Up and Down keep to.
pub fn step(rows: &[Row], at: Spot, motion: Motion, x: f64, ruler: &impl Ruler) -> Option<Spot> {
    let row = rows.get(at.row)?;
    let spot = |(run, cell)| Spot { row: at.row, run, cell };
    match motion {
        Motion::Left => {
            let before = row.cells().map(|(run, cell, _)| spot((run, cell))).rfind(|&to| to < at);
            Some(before.unwrap_or(at).max(start(rows, at.row)?))
        }
        Motion::Right => {
            let after = row.cells().map(|(run, cell, _)| spot((run, cell))).find(|&to| to > at);
            Some(after.unwrap_or(at).min(end(rows, at.row)?))
        }
        Motion::LineStart => start(rows, at.row),
        Motion::LineEnd => end(rows, at.row),
        Motion::Up | Motion::Down => at_x(rows, text_row(rows, at.row, motion == Motion::Down)?, x, ruler),
        Motion::WordNext | Motion::WordEnd => {
            let edge = |[start, end]: [(usize, usize); 2]| if motion == Motion::WordNext { start } else { end };
            if let Some(here) = row.words().into_iter().map(|word| spot(edge(word))).find(|&to| to > at) {
                return Some(here);
            }
            let next = text_row(rows, at.row, true)?;
            let (run, cell) = rows.get(next)?.words().into_iter().next().map(edge)?;
            Some(Spot { row: next, run, cell })
        }
        Motion::WordBack => {
            if let Some(here) = row.words().into_iter().map(|[start, _]| spot(start)).rfind(|&to| to < at) {
                return Some(here);
            }
            let next = text_row(rows, at.row, false)?;
            let [(run, cell), _] = rows.get(next)?.words().pop()?;
            Some(Spot { row: next, run, cell })
        }
        Motion::BlockNext => (at.row + 1..rows.len()).find(|&to| starts_block(rows, to)).and_then(|to| start(rows, to)),
        Motion::BlockBack => (0..at.row).rfind(|&to| starts_block(rows, to)).and_then(|to| start(rows, to)),
    }
}

/// What is selected from one spot to another, both included: the units of each line.
pub fn between(rows: &[Row], from: Spot, to: Spot, lines: bool) -> impl Iterator<Item = (&Row, &Run, Range<usize>)> {
    let (from, to) = (from.min(to), from.max(to));
    rows.iter().enumerate().take(to.row + 1).skip(from.row).flat_map(move |(at, row)| {
        row.runs.iter().enumerate().filter_map(move |(run, on)| {
            let mut units = on.units.clone();
            if !lines {
                if at == from.row {
                    if run < from.run {
                        return None;
                    }
                    if run == from.run {
                        units.start = on.cell(from.cell).start;
                    }
                }
                if at == to.row {
                    if run > to.run {
                        return None;
                    }
                    if run == to.run {
                        units.end = on.cell(to.cell).end;
                    }
                }
            }
            (!units.is_empty()).then_some((row, on, units))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Characters 10 wide on lines 20 high; `|` starts another text on the same line.
    struct Page;

    impl Ruler for Page {
        fn bounds(&self, text: usize, units: Range<usize>) -> Option<Rect> {
            let at = |unit: usize| f64::from(u32::try_from(unit).unwrap_or(u32::MAX)) * 10.0;
            let y = f64::from(u32::try_from(text / 10).unwrap_or(u32::MAX)) * 20.0;
            let x = f64::from(u32::try_from(text % 10).unwrap_or(u32::MAX)) * 200.0;
            Some(Rect { x: x + at(units.start), y, w: at(units.len()), h: 20.0 })
        }
    }

    fn page(lines: &[&str]) -> Vec<Row> {
        let mut runs = Vec::new();
        for (row, line) in lines.iter().enumerate() {
            for (part, text) in line.split('|').enumerate() {
                let (id, units) = (row * 10 + part, 0..text.encode_utf16().count());
                runs.extend(Page.bounds(id, units.clone()).map(|area| Run::new(id, units, area, text)));
            }
        }
        rows(runs, None)
    }

    fn walk(lines: &[&str], from: (usize, usize), motion: Motion) -> Option<(usize, usize)> {
        let rows = page(lines);
        let at = find(&rows, from.0, from.1)?;
        let x = units(&rows, at).and_then(|(text, units)| Page.bounds(text, units))?.x;
        let (text, units) = units(&rows, step(&rows, at, motion, x, &Page)?)?;
        Some((text, units.start))
    }

    const TEXT: [&str; 6] = ["  Hello, big world", "second", "", "  indented here", "Shell|echo done|7ms", "end 日本🎉x"];

    #[test]
    fn stays_on_the_line() {
        assert_eq!(walk(&TEXT, (0, 2), Motion::Left), Some((0, 2)));
        assert_eq!(walk(&TEXT, (0, 17), Motion::Right), Some((0, 17)));
        assert_eq!(walk(&TEXT, (0, 9), Motion::LineStart), Some((0, 2)));
        assert_eq!(walk(&TEXT, (0, 3), Motion::LineEnd), Some((0, 17)));
        assert_eq!(walk(&TEXT, (50, 4), Motion::Right), Some((50, 5)));
        assert_eq!(walk(&TEXT, (50, 6), Motion::Right), Some((50, 8)));
    }

    #[test]
    fn crosses_the_parts_of_a_row() {
        assert_eq!(walk(&TEXT, (40, 4), Motion::Right), Some((41, 0)));
        assert_eq!(walk(&TEXT, (41, 0), Motion::Left), Some((40, 4)));
        assert_eq!(walk(&TEXT, (40, 0), Motion::LineEnd), Some((42, 2)));
        assert_eq!(walk(&TEXT, (42, 1), Motion::LineStart), Some((40, 0)));
        assert_eq!(walk(&TEXT, (40, 0), Motion::WordNext), Some((41, 0)));
    }

    #[test]
    fn up_and_down_pass_empty_lines() {
        assert_eq!(walk(&TEXT, (10, 3), Motion::Down), Some((30, 3)));
        assert_eq!(walk(&TEXT, (30, 3), Motion::Up), Some((10, 3)));
        assert_eq!(walk(&TEXT, (0, 17), Motion::Down), Some((10, 5)));
        assert_eq!(walk(&TEXT, (10, 0), Motion::Up), Some((0, 2)));
        assert_eq!(walk(&TEXT, (50, 0), Motion::Down), None);
        assert_eq!(walk(&TEXT, (0, 2), Motion::Up), None);
    }

    #[test]
    fn goes_by_words() {
        assert_eq!(walk(&TEXT, (0, 2), Motion::WordNext), Some((0, 7)));
        assert_eq!(walk(&TEXT, (0, 7), Motion::WordNext), Some((0, 9)));
        assert_eq!(walk(&TEXT, (0, 13), Motion::WordNext), Some((10, 0)));
        assert_eq!(walk(&TEXT, (0, 2), Motion::WordEnd), Some((0, 6)));
        assert_eq!(walk(&TEXT, (10, 0), Motion::WordBack), Some((0, 13)));
        assert_eq!(walk(&TEXT, (30, 2), Motion::WordBack), Some((10, 0)));
    }

    #[test]
    fn goes_by_paragraphs() {
        assert_eq!(walk(&TEXT, (0, 5), Motion::BlockNext), Some((30, 2)));
        assert_eq!(walk(&TEXT, (50, 0), Motion::BlockBack), Some((30, 2)));
        assert_eq!(walk(&TEXT, (30, 2), Motion::BlockNext), None);
    }

    #[test]
    fn selects_both_ends() -> Result<(), &'static str> {
        let rows = page(&TEXT);
        let (from, to) = (find(&rows, 10, 3).ok_or("from")?, find(&rows, 41, 3).ok_or("to")?);
        let parts = |lines| between(&rows, to, from, lines).map(|(_, run, units)| (run.text, units)).collect::<Vec<_>>();
        assert_eq!(parts(false), [(10, 3..6), (30, 0..15), (40, 0..5), (41, 0..4)]);
        assert_eq!(parts(true), [(10, 0..6), (30, 0..15), (40, 0..5), (41, 0..9), (42, 0..3)]);
        Ok(())
    }
}
