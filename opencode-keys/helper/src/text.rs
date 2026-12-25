//! Selecting text with Vim's keys. Positions are characters as the reader sees them; the app counts
//! UTF-16 units, so each character knows both.

use crate::geometry::Rect;
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

/// Where the app drew a block's text. Ranges are UTF-16 units.
pub trait Ruler {
    fn line_of(&self, block: usize, unit: usize) -> Option<usize>;
    fn line_range(&self, block: usize, line: usize) -> Option<Range<usize>>;
    fn bounds(&self, block: usize, units: Range<usize>) -> Option<Rect>;
    /// The part of `area`, a place in the block, that shows in the box the block scrolls in, if any.
    fn shown(&self, block: usize, area: Rect) -> Option<Rect>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Space,
    Word,
    Mark,
}

#[derive(Debug, Clone, Copy)]
struct Cell {
    byte: usize,
    unit: usize,
    kind: Kind,
}

/// One paragraph, heading or code block. Never empty.
#[derive(Debug)]
pub struct Block {
    text: String,
    cells: Vec<Cell>,
    units: usize,
    /// Part of a clickable row, such as a tool call's header, which is copied as one.
    in_row: bool,
}

impl Block {
    pub fn new(text: String, in_row: bool) -> Option<Self> {
        let mut unit = 0;
        let cells: Vec<Cell> = text
            .grapheme_indices(true)
            .map(|(byte, grapheme)| {
                let kind = match grapheme.chars().next() {
                    Some(c) if c.is_whitespace() => Kind::Space,
                    Some(c) if c.is_alphanumeric() || c == '_' => Kind::Word,
                    _ => Kind::Mark,
                };
                let cell = Cell { byte, unit, kind };
                unit += grapheme.encode_utf16().count();
                cell
            })
            .collect();
        (!cells.is_empty()).then_some(Self { text, cells, units: unit, in_row })
    }

    /// One that the cursor takes in a single step, as nobody knows where its characters are.
    pub fn whole(text: String, in_row: bool) -> Self {
        let units = text.encode_utf16().count();
        Self { text, cells: vec![Cell { byte: 0, unit: 0, kind: Kind::Word }], units, in_row }
    }

    fn last(&self) -> usize {
        self.cells.len().saturating_sub(1)
    }

    fn unit(&self, cell: usize) -> usize {
        self.cells.get(cell).map_or(self.units, |cell| cell.unit)
    }

    fn byte(&self, cell: usize) -> usize {
        self.cells.get(cell).map_or(self.text.len(), |cell| cell.byte)
    }

    fn cell_at(&self, unit: usize) -> usize {
        self.cells.partition_point(|cell| cell.unit <= unit).saturating_sub(1)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Pos {
    block: usize,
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
    First,
    Last,
}

/// A selection over the blocks of one scrolling part. Both ends are included, as in Vim.
#[derive(Debug)]
pub struct Selection {
    blocks: Vec<Block>,
    anchor: Pos,
    head: Pos,
    lines: bool,
    /// The column Up and Down keep to.
    goal: Option<f64>,
}

impl Selection {
    /// At the start of a block. `None` when there is no such block.
    pub fn new(blocks: Vec<Block>, start: usize) -> Option<Self> {
        let at = Pos { block: start, cell: 0 };
        (start < blocks.len()).then_some(Self { blocks, anchor: at, head: at, lines: false, goal: None })
    }

    pub fn lines(&self) -> bool {
        self.lines
    }

    pub fn toggle_lines(&mut self) {
        self.lines = !self.lines;
    }

    pub fn swap_ends(&mut self) {
        std::mem::swap(&mut self.anchor, &mut self.head);
        self.goal = None;
    }

    /// Drops the selected part and starts again at the cursor.
    pub fn restart(&mut self) {
        self.anchor = self.head;
        self.lines = false;
    }

    /// The same places in blocks read again. `moved` tells where an old block is now.
    pub fn moved(&self, blocks: Vec<Block>, moved: impl Fn(usize) -> Option<usize>) -> Option<Self> {
        let place = |at: Pos| {
            let block = moved(at.block)?;
            Some(Pos { block, cell: at.cell.min(blocks.get(block)?.last()) })
        };
        let (anchor, head) = (place(self.anchor)?, place(self.head)?);
        Some(Self { blocks, anchor, head, lines: self.lines, goal: self.goal })
    }

    /// The blocks the selection starts and ends in.
    pub fn ends(&self) -> [usize; 2] {
        [self.anchor.block, self.head.block]
    }

    /// The block the cursor is in.
    pub fn at(&self) -> usize {
        self.head.block
    }

    /// Whether the cursor is so close to an end that there may be more text beyond it.
    pub fn near_end(&self) -> bool {
        const NEAR: usize = 2;
        self.head.block < NEAR || self.head.block + NEAR >= self.blocks.len()
    }

    /// The block under the cursor, or the whole row it is part of: its text and where it is drawn.
    pub fn block(&self, ruler: &impl Ruler) -> Option<(String, Rect)> {
        let at = self.head.block;
        let block = self.blocks.get(at)?;
        let area = ruler.bounds(at, 0..block.units)?;
        if !block.in_row {
            return Some((block.text.clone(), area));
        }
        let row = self.row(self.head, ruler).map_or(at..=at, |(from, to)| from.block..=to.block);
        let (mut text, mut around) = (String::new(), area);
        for index in row {
            let Some(part) = self.blocks.get(index).filter(|part| part.in_row) else { continue };
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(&part.text);
            around = ruler.bounds(index, 0..part.units).map_or(around, |area| around.union(area));
        }
        Some((text, around))
    }

    /// Puts the cursor at the start of the drawn line nearest to a height.
    pub fn begin(&mut self, y: f64, ruler: &impl Ruler) {
        self.goal = Some(0.0);
        self.reach(y, ruler);
        self.goal = None;
        self.restart();
    }

    /// Puts the cursor on the drawn line nearest to a height, at the column it keeps to.
    pub fn reach(&mut self, y: f64, ruler: &impl Ruler) {
        if self.goal.is_none() {
            self.goal = self.caret(ruler).map(|area| area.x);
        }
        if let Some(to) = self.nearest(y, ruler) {
            self.head = to;
        }
    }

    fn nearest(&self, y: f64, ruler: &impl Ruler) -> Option<Pos> {
        let away = |area: Rect| (area.y - y).max(y - area.bottom()).max(0.0);
        let goal = self.goal.unwrap_or_default();
        let beside = |area: Rect| (area.x - goal).max(goal - area.right()).max(0.0);
        let (index, block, area) = self
            .blocks
            .iter()
            .enumerate()
            .filter_map(|(index, block)| {
                Some((index, block, ruler.shown(index, ruler.bounds(index, 0..block.units)?)?))
            })
            .filter(|(.., area)| !area.is_empty())
            .min_by(|(.., a), (.., b)| away(*a).total_cmp(&away(*b)).then(beside(*a).total_cmp(&beside(*b))))?;
        // Lines scrolled out of the block's box are drawn over what is around it.
        let y = y.clamp(area.y, (area.bottom() - 1.0).max(area.y));
        let (mut low, mut high) = (0, ruler.line_of(index, block.unit(block.last()))?);
        while low < high {
            let middle = low + (high - low) / 2;
            if ruler.bounds(index, ruler.line_range(index, middle)?)?.bottom() <= y {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        self.column(index, self.line_cells(index, low, ruler)?, ruler)
    }

    pub fn apply(&mut self, motion: Motion, ruler: &impl Ruler) {
        let vertical = matches!(motion, Motion::Up | Motion::Down);
        if vertical && self.goal.is_none() {
            self.goal = self.caret(ruler).map(|area| area.x);
        }
        if let Some(to) = self.target(motion, ruler) {
            self.head = to;
        }
        if !vertical {
            self.goal = None;
        }
    }

    fn target(&self, motion: Motion, ruler: &impl Ruler) -> Option<Pos> {
        let head = self.head;
        match motion {
            Motion::Left => self.before(head),
            Motion::Right => self.after(head),
            Motion::Up | Motion::Down => self.vertical(motion == Motion::Down, ruler),
            Motion::WordNext => {
                let kind = self.kind(head)?;
                let mut at = head;
                loop {
                    let next = self.after(at)?;
                    let here = self.kind(next)?;
                    let gap = next.block != at.block || self.kind(at)? == Kind::Space;
                    at = next;
                    if here != Kind::Space && (here != kind || gap) {
                        return Some(at);
                    }
                }
            }
            Motion::WordEnd => {
                let mut at = self.after(head)?;
                while self.kind(at)? == Kind::Space {
                    at = self.after(at)?;
                }
                Some(self.run(at, Self::after))
            }
            Motion::WordBack => {
                let mut at = self.before(head)?;
                while self.kind(at)? == Kind::Space {
                    at = self.before(at)?;
                }
                Some(self.run(at, Self::before))
            }
            Motion::LineStart => Some(self.row(head, ruler)?.0),
            Motion::LineEnd => {
                let last = self.row(head, ruler)?.1;
                let block = self.blocks.get(last.block)?;
                let line = self.line(last, ruler)?;
                // The line break itself isn't a place to stop at.
                let end = line.clone().rev().find(|&cell| block.cells.get(cell).is_some_and(|c| c.kind != Kind::Space));
                Some(Pos { cell: end.unwrap_or(line.start), ..last })
            }
            Motion::BlockBack => {
                let block = if head.cell > 0 { head.block } else { head.block.checked_sub(1)? };
                Some(Pos { block, cell: 0 })
            }
            Motion::BlockNext => match self.blocks.get(head.block + 1) {
                Some(_) => Some(Pos { block: head.block + 1, cell: 0 }),
                None => self.end(),
            },
            Motion::First => Some(Pos { block: 0, cell: 0 }),
            Motion::Last => self.end(),
        }
    }

    fn end(&self) -> Option<Pos> {
        let block = self.blocks.len().checked_sub(1)?;
        Some(Pos { block, cell: self.blocks.get(block)?.last() })
    }

    fn kind(&self, at: Pos) -> Option<Kind> {
        self.blocks.get(at.block)?.cells.get(at.cell).map(|cell| cell.kind)
    }

    fn after(&self, at: Pos) -> Option<Pos> {
        if at.cell < self.blocks.get(at.block)?.last() {
            return Some(Pos { cell: at.cell + 1, ..at });
        }
        self.blocks.get(at.block + 1).map(|_| Pos { block: at.block + 1, cell: 0 })
    }

    fn before(&self, at: Pos) -> Option<Pos> {
        if let Some(cell) = at.cell.checked_sub(1) {
            return Some(Pos { cell, ..at });
        }
        let block = at.block.checked_sub(1)?;
        Some(Pos { block, cell: self.blocks.get(block)?.last() })
    }

    /// The far end of the run of like characters `at` is in, going one way within its block.
    fn run(&self, mut at: Pos, step: fn(&Self, Pos) -> Option<Pos>) -> Pos {
        while let Some(next) = step(self, at) {
            if next.block != at.block || self.kind(next) != self.kind(at) {
                break;
            }
            at = next;
        }
        at
    }

    /// The characters of the drawn line `at` is on.
    fn line(&self, at: Pos, ruler: &impl Ruler) -> Option<Range<usize>> {
        let block = self.blocks.get(at.block)?;
        let line = ruler.line_of(at.block, block.unit(at.cell))?;
        self.line_cells(at.block, line, ruler)
    }

    fn line_cells(&self, block: usize, line: usize, ruler: &impl Ruler) -> Option<Range<usize>> {
        let units = ruler.line_range(block, line)?;
        let text = self.blocks.get(block)?;
        (units.start < units.end && units.start < text.units)
            .then(|| text.cell_at(units.start)..text.cell_at(units.end.saturating_sub(1)) + 1)
    }

    fn vertical(&self, down: bool, ruler: &impl Ruler) -> Option<Pos> {
        let head = self.head;
        let block = self.blocks.get(head.block)?;
        let line = ruler.line_of(head.block, block.unit(head.cell))?;
        let near = if down { Some(line + 1) } else { line.checked_sub(1) };
        let (block, cells) = match near.and_then(|line| self.line_cells(head.block, line, ruler)) {
            Some(cells) => (head.block, cells),
            None => self.beyond(down, ruler)?,
        };
        self.column(block, cells, ruler)
    }

    /// The nearest line below or above the cursor's in another block. Of the texts on that line it is the one at
    /// the column the cursor keeps to; those on the cursor's own line are passed.
    fn beyond(&self, down: bool, ruler: &impl Ruler) -> Option<(usize, Range<usize>)> {
        let here = self.area(self.head.block, self.line(self.head, ruler)?, ruler);
        let goal = self.goal.unwrap_or_default();
        let away = |area: Rect| (area.x - goal).max(goal - area.right()).max(0.0);
        let mut best: Option<(usize, Range<usize>, Rect)> = None;
        let mut index = self.head.block;
        loop {
            index = if down {
                index + 1
            } else if let Some(above) = index.checked_sub(1) {
                above
            } else {
                break;
            };
            if index >= self.blocks.len() {
                break;
            }
            // A text that is gone from the page is passed too.
            let Some((cells, area)) = self.edge(index, down, ruler) else { continue };
            match &best {
                None if here.is_some_and(|here| area.is_beside(here)) => {}
                None => best = Some((index, cells, area)),
                Some((.., first)) if !area.is_beside(*first) => break,
                Some((.., known)) if away(area) < away(*known) => best = Some((index, cells, area)),
                Some(_) => {}
            }
        }
        best.map(|(index, cells, _)| (index, cells))
    }

    /// The first or last line of a block.
    fn edge(&self, block: usize, first: bool, ruler: &impl Ruler) -> Option<(Range<usize>, Rect)> {
        let cell = if first { 0 } else { self.blocks.get(block)?.last() };
        let cells = self.line(Pos { block, cell }, ruler)?;
        let area = self.area(block, cells.clone(), ruler)?;
        Some((cells, area))
    }

    fn area(&self, block: usize, cells: Range<usize>, ruler: &impl Ruler) -> Option<Rect> {
        let text = self.blocks.get(block)?;
        ruler.bounds(block, text.unit(cells.start)..text.unit(cells.end))
    }

    /// The first and last character of the line `at` is on, with the texts beside it, as in a tool call's header.
    fn row(&self, at: Pos, ruler: &impl Ruler) -> Option<(Pos, Pos)> {
        let cells = self.line(at, ruler)?;
        let mut from = Pos { cell: cells.start, ..at };
        let mut to = Pos { cell: cells.end.saturating_sub(1), ..at };
        let Some(area) = self.area(at.block, cells, ruler) else {
            return Some((from, to));
        };
        let beside = |block: usize, first: bool| {
            self.edge(block, first, ruler).filter(|(_, other)| other.is_beside(area)).map(|(cells, _)| cells)
        };
        while let Some(block) = from.block.checked_sub(1)
            && let Some(cells) = beside(block, false)
        {
            from = Pos { block, cell: cells.start };
        }
        while let Some(cells) = beside(to.block + 1, true) {
            to = Pos { block: to.block + 1, cell: cells.end.saturating_sub(1) };
        }
        Some((from, to))
    }

    /// The character of a line at the column the cursor keeps to.
    fn column(&self, block: usize, cells: Range<usize>, ruler: &impl Ruler) -> Option<Pos> {
        let text = self.blocks.get(block)?;
        let goal = self.goal.unwrap_or_default();
        let (mut low, mut high) = (cells.start, cells.end.saturating_sub(1));
        while low < high {
            let middle = low + (high - low) / 2;
            let ends = ruler.bounds(block, text.unit(middle)..text.unit(middle + 1))?.right();
            if ends <= goal { low = middle + 1 } else { high = middle }
        }
        Some(Pos { block, cell: low })
    }

    /// First character and the one after the last, whole lines when selecting by line.
    fn span(&self, ruler: &impl Ruler) -> (Pos, Pos) {
        let (mut from, mut to) = (self.anchor.min(self.head), self.anchor.max(self.head));
        to.cell += 1;
        if self.lines {
            from = self.row(from, ruler).map_or(from, |(start, _)| start);
            to = self
                .row(Pos { cell: to.cell - 1, ..to }, ruler)
                .map_or(to, |(_, end)| Pos { cell: end.cell + 1, ..end });
        }
        (from, to)
    }

    /// Each block the selection touches, with its selected characters.
    fn parts(&self, ruler: &impl Ruler) -> impl Iterator<Item = (usize, &Block, Range<usize>)> {
        let (from, to) = self.span(ruler);
        self.blocks.iter().enumerate().take(to.block + 1).skip(from.block).map(move |(index, block)| {
            let start = if index == from.block { from.cell } else { 0 };
            let end = if index == to.block { to.cell } else { block.cells.len() };
            (index, block, start..end)
        })
    }

    pub fn text(&self, ruler: &impl Ruler) -> String {
        let mut out = String::new();
        let mut above: Option<Rect> = None;
        for (index, block, cells) in self.parts(ruler) {
            let first = self.edge(index, true, ruler).map(|(_, area)| area);
            if !out.is_empty() && !out.ends_with('\n') {
                out.push(if above.zip(first).is_some_and(|(above, first)| above.is_beside(first)) {
                    ' '
                } else {
                    '\n'
                });
            }
            above = self.edge(index, false, ruler).map(|(_, area)| area);
            out.push_str(block.text.get(block.byte(cells.start)..block.byte(cells.end)).unwrap_or_default());
        }
        out.truncate(out.trim_end_matches('\n').len());
        out
    }

    /// The rectangles to highlight inside `clip`, one per drawn line.
    pub fn areas(&self, clip: Rect, ruler: &impl Ruler) -> Vec<Rect> {
        let mut areas = Vec::new();
        for (index, block, cells) in self.parts(ruler) {
            let units = block.unit(cells.start)..block.unit(cells.end);
            let seen = ruler.bounds(index, units.clone()).and_then(|area| ruler.shown(index, area)?.intersect(clip));
            let (Some(seen), Some(first)) = (seen, ruler.line_of(index, units.start)) else {
                continue;
            };
            for line in first.. {
                let Some(range) = ruler.line_range(index, line) else {
                    break;
                };
                if range.is_empty() || range.start >= units.end {
                    break;
                }
                let shared = range.start.max(units.start)..range.end.min(units.end);
                let area = ruler.bounds(index, shared).map(|area| Rect { w: area.w.max(4.0), ..area });
                areas.extend(area.and_then(|area| area.intersect(seen)));
            }
        }
        areas
    }

    pub fn caret(&self, ruler: &impl Ruler) -> Option<Rect> {
        let block = self.blocks.get(self.head.block)?;
        let units = block.unit(self.head.cell)..block.unit(self.head.cell + 1);
        // On a text taken as a whole it stands at the start.
        let widest = if block.cells.len() == 1 && block.units > 1 { 8.0 } else { f64::MAX };
        ruler.bounds(self.head.block, units).map(|area| Rect { w: area.w.clamp(2.0, widest), ..area })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Text drawn 10 wide and 20 high per UTF-16 unit, one line per line break.
    struct Page(Vec<&'static str>);

    impl Page {
        fn ranges(&self, block: usize) -> Vec<Range<usize>> {
            let mut start = 0;
            let text = self.0.get(block).copied().unwrap_or_default();
            text.split_inclusive('\n')
                .map(|line| {
                    let from = start;
                    start += line.encode_utf16().count();
                    from..start
                })
                .collect()
        }

        fn select(&self, start: usize) -> Selection {
            let blocks = self.0.iter().filter_map(|text| Block::new((*text).to_owned(), false)).collect();
            Selection::new(blocks, start).expect_block()
        }
    }

    trait ExpectBlock {
        fn expect_block(self) -> Selection;
    }

    impl ExpectBlock for Option<Selection> {
        fn expect_block(self) -> Selection {
            self.unwrap_or(Selection {
                blocks: Vec::new(),
                anchor: Pos { block: 0, cell: 0 },
                head: Pos { block: 0, cell: 0 },
                lines: false,
                goal: None,
            })
        }
    }

    #[allow(clippy::cast_precision_loss)]
    impl Ruler for Page {
        fn line_of(&self, block: usize, unit: usize) -> Option<usize> {
            self.ranges(block).iter().position(|range| range.contains(&unit))
        }

        fn line_range(&self, block: usize, line: usize) -> Option<Range<usize>> {
            // The app answers an empty range past the end.
            Some(self.ranges(block).get(line).cloned().unwrap_or(0..0))
        }

        fn bounds(&self, block: usize, units: Range<usize>) -> Option<Rect> {
            let line = self.line_of(block, units.start)?;
            let last = self.line_of(block, units.end.saturating_sub(1).max(units.start))?;
            let from = self.line_range(block, line)?.start;
            Some(Rect {
                x: if last > line { 0.0 } else { (units.start - from) as f64 * 10.0 },
                y: block as f64 * 200.0 + line as f64 * 20.0,
                w: units.len() as f64 * 10.0,
                h: (last + 1 - line) as f64 * 20.0,
            })
        }

        fn shown(&self, _block: usize, area: Rect) -> Option<Rect> {
            Some(area)
        }
    }

    /// A page whose second block scrolls in a box that shows only its first line.
    struct Boxed(Page);

    impl Ruler for Boxed {
        fn line_of(&self, block: usize, unit: usize) -> Option<usize> {
            self.0.line_of(block, unit)
        }

        fn line_range(&self, block: usize, line: usize) -> Option<Range<usize>> {
            self.0.line_range(block, line)
        }

        fn bounds(&self, block: usize, units: Range<usize>) -> Option<Rect> {
            self.0.bounds(block, units)
        }

        fn shown(&self, block: usize, area: Rect) -> Option<Rect> {
            if block == 1 { area.intersect(Rect { x: 0.0, y: 200.0, w: 100.0, h: 20.0 }) } else { Some(area) }
        }
    }

    #[test]
    fn hidden_lines_of_a_box() {
        let page = Boxed(Page(vec!["above", "one\ntwo\nthree", "below"]));
        let mut on = page.0.select(1);
        for _ in 0..2 {
            on.apply(Motion::Down, &page);
        }
        // All of it is copied, and only the line in view is marked.
        on.toggle_lines();
        assert_eq!(on.text(&page), "one\ntwo\nthree");
        assert_eq!(on.areas(ALL, &page).len(), 1);
        // Below the box is nearer to its last line in view than to a hidden one.
        on.begin(230.0, &page);
        on.toggle_lines();
        assert_eq!(on.text(&page), "one");
    }

    const ALL: Rect = Rect { x: 0.0, y: 0.0, w: 9999.0, h: 9999.0 };

    fn after(page: &Page, start: usize, motions: &[Motion]) -> String {
        let mut selection = page.select(start);
        for &motion in motions {
            selection.apply(motion, page);
        }
        selection.text(page)
    }

    #[test]
    fn words() {
        let page = Page(vec!["let timer = go(x);", "next one"]);
        assert_eq!(after(&page, 0, &[Motion::WordEnd]), "let");
        assert_eq!(after(&page, 0, &[Motion::WordNext]), "let t");
        assert_eq!(after(&page, 0, &[Motion::WordEnd, Motion::WordEnd]), "let timer");
        assert_eq!(
            after(&page, 0, &[Motion::WordNext, Motion::WordNext, Motion::WordNext, Motion::WordNext]),
            "let timer = go("
        );
        assert_eq!(after(&page, 1, &[Motion::WordBack]), ");\nn");
        assert_eq!(after(&page, 1, &[Motion::WordNext, Motion::WordNext]), "next o");
    }

    #[test]
    fn lines_and_columns() {
        let page = Page(vec!["one\nlonger line\nab", "after"]);
        assert_eq!(after(&page, 0, &[Motion::LineEnd]), "one");
        assert_eq!(after(&page, 0, &[Motion::LineEnd, Motion::Down]), "one\nlon");
        // The column survives a shorter line.
        let mut selection = page.select(0);
        for motion in [Motion::Down, Motion::Right, Motion::Right, Motion::Right, Motion::Down, Motion::Down] {
            selection.apply(motion, &page);
        }
        assert_eq!(selection.text(&page), "one\nlonger line\nab\nafte");
        selection.apply(Motion::Up, &page);
        selection.apply(Motion::Up, &page);
        assert_eq!(selection.text(&page), "one\nlong");
    }

    #[test]
    fn whole_lines() {
        let page = Page(vec!["one\nlonger line\nab", "after"]);
        let mut selection = page.select(0);
        selection.apply(Motion::Down, &page);
        selection.toggle_lines();
        assert_eq!(selection.text(&page), "one\nlonger line");
        assert_eq!(selection.areas(ALL, &page).len(), 2);
        selection.apply(Motion::BlockNext, &page);
        assert_eq!(selection.text(&page), "one\nlonger line\nab\nafter");
        assert_eq!(selection.areas(ALL, &page).len(), 4);
    }

    #[test]
    fn reaches_heights() {
        let page = Page(vec!["one\nlonger line\nab", "after"]);
        let mut selection = page.select(0);
        for (y, expected) in [(25.0, "l"), (-50.0, "o"), (50.0, "a"), (150.0, "a"), (900.0, "a")] {
            selection.reach(y, &page);
            selection.restart();
            assert_eq!(selection.text(&page), expected, "at {y}");
        }
        assert_eq!(selection.ends(), [1, 1]);
        assert_eq!(selection.block(&page).map(|(text, _)| text).as_deref(), Some("after"));
    }

    #[test]
    fn stays_put_when_read_again() {
        let page = Page(vec!["new", "one two", "after"]);
        let old = Page(vec!["one two", "after"]);
        let mut selection = old.select(0);
        selection.apply(Motion::WordEnd, &old);
        let blocks = page.0.iter().filter_map(|text| Block::new((*text).to_owned(), false)).collect();
        let again = selection.moved(blocks, |block| Some(block + 1));
        assert_eq!(again.map(|selection| selection.text(&page)).as_deref(), Some("one"));
        assert!(selection.moved(Vec::new(), Some).is_none());
    }

    #[test]
    fn wide_characters_stay_whole() {
        let page = Page(vec!["a👩‍👩‍👧é b"]);
        assert_eq!(after(&page, 0, &[Motion::Right]), "a👩‍👩‍👧");
        assert_eq!(after(&page, 0, &[Motion::Right, Motion::Right]), "a👩‍👩‍👧é");
        assert_eq!(after(&page, 0, &[Motion::Last]), "a👩‍👩‍👧é b");
    }

    #[test]
    fn ends_swap_and_stay_inside() {
        let page = Page(vec!["abc"]);
        let mut selection = page.select(0);
        for motion in [Motion::Left, Motion::Up, Motion::Down, Motion::Right, Motion::Right, Motion::Right] {
            selection.apply(motion, &page);
        }
        assert_eq!(selection.text(&page), "abc");
        selection.swap_ends();
        selection.apply(Motion::Right, &page);
        assert_eq!(selection.text(&page), "bc");
        selection.restart();
        assert_eq!(selection.text(&page), "b");
    }

    /// Texts with a place each: a paragraph, a header of three texts, a header known by name, and one more row.
    struct Rows(Page, Vec<Rect>);

    impl Rows {
        fn new() -> (Self, Selection) {
            let at = |x: f64, y: f64, w: f64| Rect { x, y, w, h: 20.0 };
            let texts = vec!["before", "Edited", "shape.rs", "+3", "Used html", "Read", "a.txt", "after"];
            let places = vec![
                at(0.0, 0.0, 60.0),
                at(20.0, 40.0, 60.0),
                at(100.0, 40.0, 80.0),
                at(400.0, 42.0, 20.0),
                at(0.0, 80.0, 500.0),
                at(20.0, 120.0, 40.0),
                at(100.0, 120.0, 50.0),
                at(0.0, 160.0, 50.0),
            ];
            let blocks = texts.iter().enumerate().filter_map(|(index, text)| match index {
                4 => Some(Block::whole((*text).to_owned(), true)),
                _ => Block::new((*text).to_owned(), (1..7).contains(&index)),
            });
            let selection = Selection::new(blocks.collect(), 0).expect_block();
            (Self(Page(texts), places), selection)
        }
    }

    #[allow(clippy::cast_precision_loss)]
    impl Ruler for Rows {
        fn line_of(&self, block: usize, unit: usize) -> Option<usize> {
            self.0.line_of(block, unit)
        }

        fn line_range(&self, block: usize, line: usize) -> Option<Range<usize>> {
            self.0.line_range(block, line)
        }

        fn bounds(&self, block: usize, units: Range<usize>) -> Option<Rect> {
            let area = *self.1.get(block)?;
            Some(if block == 4 {
                area
            } else {
                Rect { x: area.x + units.start as f64 * 10.0, w: units.len() as f64 * 10.0, ..area }
            })
        }

        fn shown(&self, _block: usize, area: Rect) -> Option<Rect> {
            Some(area)
        }
    }

    #[test]
    fn headers_are_one_row() {
        let (page, mut on) = Rows::new();
        let mut seen = Vec::new();
        for motion in [Motion::Down; 5] {
            on.apply(motion, &page);
            on.restart();
            seen.push(on.block(&page).map(|(text, _)| text).unwrap_or_default());
        }
        assert_eq!(seen, ["Edited shape.rs +3", "Used html", "Read a.txt", "after", "after"]);
        // Up again, at the column of the name
        on.apply(Motion::Up, &page);
        on.apply(Motion::LineEnd, &page);
        assert_eq!(on.at(), 6);
        on.apply(Motion::Up, &page);
        assert_eq!(on.at(), 4);
        on.apply(Motion::Up, &page);
        assert_eq!(on.at(), 2);
        on.apply(Motion::LineEnd, &page);
        assert_eq!(on.at(), 3);
        on.apply(Motion::LineStart, &page);
        assert_eq!(on.at(), 1);
    }

    #[test]
    fn headers_are_selected() {
        let (page, mut on) = Rows::new();
        on.apply(Motion::Down, &page);
        on.apply(Motion::WordNext, &page);
        on.restart();
        on.apply(Motion::WordEnd, &page);
        assert_eq!(on.text(&page), "shape");
        on.toggle_lines();
        assert_eq!(on.text(&page), "Edited shape.rs +3");
        on.apply(Motion::Down, &page);
        assert_eq!(on.text(&page), "Edited shape.rs +3\nUsed html");
        assert_eq!(on.areas(ALL, &page).len(), 4);
        assert_eq!(on.caret(&page).map(|area| area.w), Some(8.0));
    }
}
