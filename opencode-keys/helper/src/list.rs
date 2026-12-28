//! The cursor on the rows of the sidebar.

use crate::geometry::Rect;
use crate::protocol::Event;
use crate::reading::{Frame, scrolled};
use crate::scan::{self, Click, Pane, Scan, Target, Want};
use crate::wheel::{self, Way};
use axuielement::AXUIElement;
use std::time::{Duration, Instant};

const FRESH: Duration = Duration::from_millis(400);

pub struct List {
    frame: Frame,
    rows: Vec<Target>,
    at: usize,
    /// The part of the sidebar that scrolls.
    clip: Option<Rect>,
    leader: bool,
    read_at: Instant,
}

/// One target per row, the widest: a row's own small buttons are left to the letters.
fn rows(targets: impl Iterator<Item = Target>) -> Vec<Target> {
    let mut rows: Vec<Target> = Vec::new();
    for target in targets {
        let middle = target.area.center().1;
        match rows.iter_mut().find(|row| middle >= row.area.y && middle < row.area.bottom()) {
            Some(row) if row.area.w < target.area.w => *row = target,
            Some(_) => {}
            None => rows.push(target),
        }
    }
    rows.sort_by(|a, b| a.area.y.total_cmp(&b.area.y));
    rows
}

fn nearest(rows: &[Target], y: f64) -> usize {
    let away = |row: &Target| (row.area.center().1 - y).abs();
    rows.iter().enumerate().min_by(|(_, a), (_, b)| away(a).total_cmp(&away(b))).map_or(0, |(index, _)| index)
}

/// Where the cursor starts.
pub enum Place<'a> {
    /// At the row nearest to it.
    Height(f64),
    /// At its row, or the first.
    Session(Option<&'a str>),
}

impl List {
    pub fn read(app: &AXUIElement, width: f64, place: &Place) -> Option<Self> {
        let Scan { window, targets, regions, .. } = scan::scan(app, Want::Clickable)?;
        let rows = rows(targets.into_iter().filter(|target| target.pane == Pane::Sidebar));
        let at = match place {
            Place::Height(y) => nearest(&rows, *y),
            Place::Session(open) => {
                let is_open =
                    |row: &Target| open.is_some_and(|id| row.session.as_ref().is_some_and(|row| row.contains(id)));
                rows.iter().position(is_open).unwrap_or(0)
            }
        };
        (!rows.is_empty()).then(|| Self {
            frame: Frame::new(window, width),
            at,
            rows,
            clip: scrolled(&regions, Pane::Sidebar, None).and_then(|at| regions.get(at)).map(|region| region.area),
            leader: false,
            read_at: Instant::now(),
        })
    }

    pub fn is_stale(&self) -> bool {
        self.read_at.elapsed() > FRESH
    }

    fn row(&self) -> Option<&Target> {
        self.rows.get(self.at)
    }

    /// The height of the cursor, to find the row again.
    pub fn y(&self) -> f64 {
        self.row().map_or(0.0, |row| row.area.center().1)
    }

    pub fn event(&self) -> Option<Event> {
        self.row().map(|row| Event::List { row: self.frame.area(row.area) })
    }

    /// The row to open, if that is what the key does.
    pub fn press(&mut self, key: &str, front: bool) -> Option<&Click> {
        const PAGE: usize = 8;
        let leader = std::mem::take(&mut self.leader);
        let last = self.rows.len().saturating_sub(1);
        let to = match key {
            "j" | "ArrowDown" => self.at + 1,
            "k" | "ArrowUp" => self.at.saturating_sub(1),
            "d" => self.at + PAGE,
            "u" => self.at.saturating_sub(PAGE),
            "g" if leader => 0,
            "g" => {
                self.leader = true;
                return None;
            }
            "G" => last,
            "Enter" | "o" => return self.row().map(|row| &row.click),
            _ => return None,
        };
        let was = self.y();
        self.at = to.min(last);
        self.scroll(key, was, front);
        None
    }

    /// Past the first or last row in view, the list scrolls instead.
    fn scroll(&self, key: &str, was: f64, front: bool) {
        const NEAR: f64 = 40.0;
        let (true, Some(clip), Some(row)) = (front, self.clip, self.row()) else {
            return;
        };
        let far = match key {
            "G" => 100_000.0,
            "g" => -100_000.0,
            "j" | "d" | "ArrowDown" if clip.bottom() - row.area.bottom() < NEAR => row.area.h * 3.0,
            "k" | "u" | "ArrowUp" if was - row.area.h >= clip.y && row.area.y - clip.y < NEAR => -row.area.h * 3.0,
            _ => return,
        };
        wheel::turn(clip, &[], Way::Down(far));
    }
}

#[cfg(test)]
mod tests {
    use super::nearest;

    #[test]
    fn nothing_to_choose_from() {
        assert_eq!(nearest(&[], 10.0), 0);
    }
}
