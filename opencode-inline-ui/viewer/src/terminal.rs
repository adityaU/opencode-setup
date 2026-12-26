//! The terminal: raw input, the bar along the top, and the page's picture below it.

use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::{env, fs, process};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use rustix::termios::{self, OptionalActions, Termios, Winsize};
use tokio::io::{AsyncWriteExt, Stdout};

use crate::error::Error;
use crate::request::Theme;

/// Alternate screen, no cursor, mouse with movement in pixels, pasted text marked, unambiguous Escape.
const ENTER: &[u8] = b"\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[?1016h\x1b[?2004h\x1b[>1u\x1b[?1016$p";
const LEAVE: &[u8] = b"\x1b_Ga=d,d=A,q=2\x1b\\\x1b[<u\x1b[?2004l\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l";

/// Rows above the page.
const BAR_ROWS: u16 = 1;
/// Cells this wide hold two pixels for each of the page's.
const RETINA_CELL_WIDTH: u32 = 13;
/// For terminals that don't tell their size in pixels.
const FALLBACK_CELL: (u32, u32) = (10, 20);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Geometry {
    cols: u16,
    rows: u16,
    cell: (u32, u32),
    /// Terminal pixels for each of the page's.
    scale: u32,
}

/// Where in the terminal something happened.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Spot {
    /// A column of the bar, from zero.
    Bar(u16),
    /// A point of the page.
    Page { x: u32, y: u32 },
}

impl Geometry {
    fn new(size: Winsize) -> Self {
        let (cols, rows) = (size.ws_col.max(20), size.ws_row.max(4));
        let cell = |pixels: u16, count: u16, fallback| match u32::from(pixels) / u32::from(count) {
            0 => fallback,
            measured => measured,
        };
        let cell = (cell(size.ws_xpixel, cols, FALLBACK_CELL.0), cell(size.ws_ypixel, rows, FALLBACK_CELL.1));
        Self { cols, rows, cell, scale: if cell.0 >= RETINA_CELL_WIDTH { 2 } else { 1 } }
    }

    const fn page_rows(self) -> u16 {
        self.rows.saturating_sub(BAR_ROWS)
    }

    /// The page's width and height, in its own pixels.
    pub fn page_size(self) -> (u32, u32) {
        let (width, height) = (u32::from(self.cols).saturating_mul(self.cell.0), u32::from(self.page_rows()).saturating_mul(self.cell.1));
        ((width / self.scale).max(1), (height / self.scale).max(1))
    }

    /// The height of a line of text, in the page's pixels.
    pub const fn line(self) -> u32 {
        self.cell.1 / self.scale
    }

    /// Takes a position in terminal pixels, or in cells.
    pub fn spot(self, x: u32, y: u32, in_pixels: bool) -> Spot {
        let (x, y) = if in_pixels {
            (x, y)
        } else {
            let middle = |cells: u32, size: u32| cells.saturating_mul(size).saturating_add(size / 2);
            (middle(x, self.cell.0), middle(y, self.cell.1))
        };
        let bar = u32::from(BAR_ROWS).saturating_mul(self.cell.1);
        if y < bar {
            return Spot::Bar(u16::try_from(x / self.cell.0).unwrap_or(u16::MAX));
        }
        let (width, height) = self.page_size();
        Spot::Page { x: (x / self.scale).min(width.saturating_sub(1)), y: ((y - bar) / self.scale).min(height.saturating_sub(1)) }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BarButton {
    Reload,
    Outside,
    Close,
}

/// From left to right, with the icons the cards use.
const BUTTONS: [(BarButton, &str, u16); 3] = [
    (BarButton::Reload, " \u{f0453} Reload ", 10),
    (BarButton::Outside, " \u{f03cc} Open outside ", 16),
    (BarButton::Close, " \u{f0156} Close ", 9),
];

/// The first column of each button, from zero.
fn button_columns(cols: u16) -> impl Iterator<Item = (BarButton, &'static str, u16, u16)> {
    let total: u16 = BUTTONS.iter().map(|(_, _, width)| *width).sum();
    let mut next = cols.saturating_sub(total);
    BUTTONS.iter().map(move |&(button, label, width)| {
        let start = next;
        next = next.saturating_add(width);
        (button, label, start, width)
    })
}

/// A file the terminal reads a picture from, and deletes.
struct Slot {
    path: PathBuf,
    encoded: String,
}

pub struct Terminal {
    saved: Termios,
    out: Stdout,
    pub geometry: Geometry,
    text: Vec<u8>,
    slots: Arc<[Slot; 2]>,
    /// Pictures take turns, so the old one stays until the new one is there.
    turn: bool,
}

impl Terminal {
    pub fn open() -> Result<Self, Error> {
        let stdin = rustix::stdio::stdin();
        let saved = termios::tcgetattr(stdin).map_err(io::Error::from)?;
        let geometry = measure()?;
        let mut raw = saved.clone();
        raw.make_raw();
        termios::tcsetattr(stdin, OptionalActions::Now, &raw).map_err(io::Error::from)?;
        // From here on dropping this puts the terminal back
        let terminal = Self {
            saved,
            out: tokio::io::stdout(),
            geometry,
            text: Vec::with_capacity(1024),
            slots: Arc::new([slot(0), slot(1)]),
            turn: false,
        };
        write_now(ENTER)?;
        Ok(terminal)
    }

    /// Reads the size again; true when it changed.
    pub fn resize(&mut self) -> Result<bool, Error> {
        let geometry = measure()?;
        Ok(std::mem::replace(&mut self.geometry, geometry) != geometry)
    }

    pub fn button_at(&self, column: u16) -> Option<BarButton> {
        button_columns(self.geometry.cols)
            .find(|(_, _, start, width)| (*start..start.saturating_add(*width)).contains(&column))
            .map(|(button, ..)| button)
    }

    pub async fn draw_bar(&mut self, title: &str, theme: Theme, clear: bool) -> Result<(), Error> {
        let (colors, muted) = match theme {
            Theme::Dark => ("48;2;27;28;32;38;2;228;228;231", "38;2;154;154;162"),
            Theme::Light => ("48;2;240;241;244;38;2;32;33;38", "38;2;98;100;110"),
        };
        self.text.clear();
        if clear {
            self.text.extend_from_slice(b"\x1b_Ga=d,d=A,q=2\x1b\\\x1b[0m\x1b[2J");
        }
        write!(self.text, "\x1b[1;1H\x1b[0;{colors}m\x1b[2K ")?;
        let room = button_columns(self.geometry.cols).next().map_or(0, |(_, _, start, _)| start.saturating_sub(2));
        for c in title.chars().filter(|c| !c.is_control()).take(usize::from(room)) {
            write!(self.text, "{c}")?;
        }
        for (_, label, start, _) in button_columns(self.geometry.cols) {
            write!(self.text, "\x1b[1;{}H\x1b[{muted}m{label}", start.saturating_add(1))?;
        }
        self.text.extend_from_slice(b"\x1b[0m");
        self.flush().await
    }

    /// Puts `png` where the page goes. The terminal says when it's done.
    pub async fn draw_page(&mut self, png: &mut Vec<u8>) -> Result<(), Error> {
        self.turn = !self.turn;
        let (index, new, old) = if self.turn { (0, 1, 2) } else { (1, 2, 1) };
        let slots = Arc::clone(&self.slots);
        let bytes = std::mem::take(png);
        let written = tokio::task::spawn_blocking(move || {
            let result = slots.get(index).map_or(Ok(()), |slot| fs::write(&slot.path, &bytes));
            (bytes, result)
        });
        let (bytes, result) = written.await.map_err(io::Error::other)?;
        *png = bytes;
        result?;
        let Some(slot) = self.slots.get(index) else { return Ok(()) };
        self.text.clear();
        write!(
            self.text,
            "\x1b[?2026h\x1b[{};1H\x1b_Ga=T,f=100,t=t,i={new},p=1,C=1,c={},r={};{}\x1b\\\x1b_Ga=d,d=I,i={old},q=2\x1b\\\x1b[?2026l",
            BAR_ROWS.saturating_add(1),
            self.geometry.cols,
            self.geometry.page_rows(),
            slot.encoded,
        )?;
        self.flush().await
    }

    /// Puts text on the clipboard of whoever looks at this terminal.
    pub async fn copy(&mut self, text: &str) -> Result<(), Error> {
        self.text.clear();
        write!(self.text, "\x1b]52;c;{}\x1b\\", STANDARD.encode(text))?;
        self.flush().await
    }

    async fn flush(&mut self) -> Result<(), Error> {
        self.out.write_all(&self.text).await?;
        self.out.flush().await?;
        Ok(())
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        // The terminal may be gone already, and there is nobody left to tell
        let _restored = write_now(LEAVE);
        let _restored = termios::tcsetattr(rustix::stdio::stdin(), OptionalActions::Flush, &self.saved);
        for slot in self.slots.iter() {
            let _missing = fs::remove_file(&slot.path);
        }
    }
}

fn write_now(bytes: &[u8]) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(bytes)?;
    out.flush()
}

fn measure() -> Result<Geometry, Error> {
    Ok(Geometry::new(termios::tcgetwinsize(rustix::stdio::stdout()).map_err(io::Error::from)?))
}

/// Terminals only delete pictures from the temporary folder with this in their name.
fn slot(number: u8) -> Slot {
    let path = env::temp_dir().join(format!("tty-graphics-protocol-oc-view-{}-{number}.png", process::id()));
    let encoded = STANDARD.encode(Path::as_os_str(&path).as_encoded_bytes());
    Slot { path, encoded }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry(cols: u16, rows: u16, x: u16, y: u16) -> Geometry {
        Geometry::new(Winsize { ws_col: cols, ws_row: rows, ws_xpixel: x, ws_ypixel: y })
    }

    #[test]
    fn maps_the_terminal_to_the_page() {
        let retina = geometry(100, 41, 2000, 1640);
        assert_eq!(retina.page_size(), (1000, 800));
        assert_eq!(retina.spot(200, 39, true), Spot::Bar(10));
        assert_eq!(retina.spot(200, 240, true), Spot::Page { x: 100, y: 100 });
        assert_eq!(retina.spot(9999, 9999, true), Spot::Page { x: 999, y: 799 });
        let plain = geometry(100, 41, 0, 0);
        assert_eq!(plain.page_size(), (1000, 800));
        assert_eq!(plain.spot(10, 5, false), Spot::Page { x: 105, y: 90 });
    }

    #[test]
    fn buttons_end_at_the_right_edge() {
        let last = button_columns(80).last().map(|(button, _, start, width)| (button, start + width));
        assert_eq!(last, Some((BarButton::Close, 80)));
        for (_, label, _, width) in button_columns(80) {
            assert_eq!(label.chars().count(), usize::from(width));
        }
    }
}
