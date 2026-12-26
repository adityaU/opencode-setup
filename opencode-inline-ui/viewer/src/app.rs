//! Ties Chrome to the terminal.

use std::collections::VecDeque;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::process::Command as Process;
use tokio::signal::unix::{SignalKind, signal};
use tokio::time::{MissedTickBehavior, interval, sleep_until};

use crate::browser::{Browser, Message};
use crate::error::Error;
use crate::input::{Action, Event, Key, Mods, Mouse, Parser};
use crate::keys::{self, Command, Stroke, Zoom};
use crate::pointer::Pointer;
use crate::request::Request;
use crate::server::{Server, read_request};
use crate::terminal::{BarButton, Spot, Terminal};

/// Keys typed while the page says whether they are for it. More are dropped.
const MAX_KEYS: usize = 256;
/// Chrome may refuse to send pictures for a moment after a page opens.
const CAST_AGAIN: Duration = Duration::from_millis(30);
/// How long to wait for the terminal to say a picture is shown.
const DRAW_PATIENCE: Duration = Duration::from_millis(500);
const WATCH_EVERY: Duration = Duration::from_secs(1);
/// Lines per wheel step.
const WHEEL_LINES: i32 = 2;

/// Whether typing goes into the page. Frames count, as what's inside can't be seen from here.
const IS_TYPING: &str = "(() => { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; \
return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(a.tagName)) })()";
const SELECTION: &str = "String(getSelection())";

#[derive(Serialize)]
struct FrameAck {
    #[serde(rename = "sessionId")]
    number: u64,
}

#[derive(Deserialize)]
struct Evaluated<T> {
    result: EvaluatedValue<T>,
}
#[derive(Deserialize)]
struct EvaluatedValue<T> {
    value: T,
}
#[derive(Deserialize)]
struct NavigateResult {
    #[serde(rename = "errorText")]
    error: Option<Box<str>>,
}

/// What an awaited answer is about.
#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct Awaited {
    navigation: Option<u64>,
    typing: Option<u64>,
    selection: Option<u64>,
    screencast: Option<u64>,
}

/// The picture the terminal is busy with, and the newest one after it.
#[derive(Default)]
struct Frames {
    drawing: Option<(u64, Instant)>,
    next: Option<u64>,
    png: Vec<u8>,
    /// When to ask Chrome for pictures again.
    ask_at: Option<Instant>,
}

#[derive(PartialEq, Eq)]
enum Flow {
    Continue,
    Quit,
}

/// What a message from Chrome leaves to do, once it's no longer borrowed.
enum Todo {
    Nothing,
    Navigated,
    AskAgain,
    Draw,
    Skip(u64),
    Answered(u64),
    Typing(bool),
    Copy(Box<str>),
    Failed(Box<str>),
    Outside(Box<str>),
    CloseTab(Box<str>),
    Dialog(bool),
}

pub struct App {
    browser: Browser,
    terminal: Terminal,
    request: Request,
    modified: Option<SystemTime>,
    parser: Parser,
    pixel_mouse: bool,
    pointer: Pointer,
    keys: VecDeque<(Key, Mods)>,
    awaited: Awaited,
    frames: Frames,
}

impl App {
    pub fn new(browser: Browser, terminal: Terminal, request: Request) -> Self {
        Self {
            browser,
            terminal,
            request,
            modified: None,
            parser: Parser::default(),
            pixel_mouse: false,
            pointer: Pointer::default(),
            keys: VecDeque::new(),
            awaited: Awaited::default(),
            frames: Frames::default(),
        }
    }

    pub async fn run(mut self, server: &Server) -> Result<(), Error> {
        let mut resized = signal(SignalKind::window_change())?;
        let mut closed = signal(SignalKind::hangup())?;
        let mut stopped = signal(SignalKind::terminate())?;
        let mut watch = interval(WATCH_EVERY);
        watch.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut stdin = tokio::io::stdin();
        let mut typed = [0u8; 4096];

        self.show().await?;
        loop {
            let ask_at = self.frames.ask_at;
            let draw_deadline = self.frames.drawing.map(|(_, since)| since + DRAW_PATIENCE);
            let flow = tokio::select! {
                received = self.browser.receive() => {
                    received?;
                    self.on_message().await?
                }
                read = stdin.read(&mut typed) => match read? {
                    0 => Flow::Quit,
                    len => {
                        self.parser.feed(typed.get(..len).unwrap_or_default());
                        self.on_input().await?
                    }
                },
                stream = server.accept() => {
                    // A request that makes no sense is the sender's problem
                    if let Ok(request) = read_request(stream?).await {
                        self.request = request;
                        self.show().await?;
                    }
                    Flow::Continue
                }
                _ = resized.recv() => {
                    if self.terminal.resize()? {
                        self.apply_size().await?;
                        self.draw_bar(true).await?;
                    }
                    Flow::Continue
                }
                () = until(draw_deadline), if draw_deadline.is_some() => {
                    self.on_drawn().await?;
                    Flow::Continue
                }
                () = until(ask_at), if ask_at.is_some() => {
                    self.start_screencast().await?;
                    Flow::Continue
                }
                _ = watch.tick() => {
                    self.reload_if_changed().await?;
                    Flow::Continue
                }
                _ = closed.recv() => Flow::Quit,
                _ = stopped.recv() => Flow::Quit,
            };
            if flow == Flow::Quit {
                return Ok(());
            }
        }
    }

    /// Opens what was asked for.
    async fn show(&mut self) -> Result<(), Error> {
        self.modified = modified(self.request.watch.as_deref()).await;
        self.pointer.reset();
        self.keys.clear();
        self.draw_bar(true).await?;
        let theme = self.request.theme.name();
        self.browser
            .send("Emulation.setEmulatedMedia", json!({ "features": [{ "name": "prefers-color-scheme", "value": theme }] }))
            .await?;
        self.apply_size().await?;
        let id = self.browser.send("Page.navigate", json!({ "url": self.request.url.as_str() })).await?;
        self.awaited = Awaited { navigation: Some(id), ..Awaited::default() };
        Ok(())
    }

    async fn apply_size(&mut self) -> Result<(), Error> {
        let (width, height) = self.terminal.geometry.page_size();
        let metrics = json!({ "width": width, "height": height, "deviceScaleFactor": 0, "mobile": false });
        self.browser.send("Emulation.setDeviceMetricsOverride", metrics).await?;
        Ok(())
    }

    async fn draw_bar(&mut self, clear: bool) -> Result<(), Error> {
        self.terminal.draw_bar(&self.request.title, self.request.theme, clear).await
    }

    async fn reload_if_changed(&mut self) -> Result<(), Error> {
        let now = modified(self.request.watch.as_deref()).await;
        // A file being replaced is missing for a moment
        if now.is_some() && now != self.modified {
            self.modified = now;
            self.reload().await?;
        }
        Ok(())
    }

    async fn reload(&mut self) -> Result<(), Error> {
        self.browser.send("Page.reload", json!({ "ignoreCache": true })).await?;
        Ok(())
    }

    // ── Chrome ──

    async fn on_message(&mut self) -> Result<Flow, Error> {
        match self.read_message()? {
            Todo::Nothing => {}
            Todo::Navigated => self.start_screencast().await?,
            Todo::AskAgain => self.frames.ask_at = Some(Instant::now() + CAST_AGAIN),
            Todo::Draw => self.draw_next().await?,
            Todo::Skip(number) => {
                self.browser.send("Page.screencastFrameAck", FrameAck { number }).await?;
            }
            Todo::Answered(id) => {
                self.pointer.answered(id);
                self.send_pointer().await?;
            }
            Todo::Typing(typing) => return self.send_keys(typing).await,
            Todo::Copy(text) if text.is_empty() => {}
            Todo::Copy(text) => self.terminal.copy(&text).await?,
            Todo::Failed(why) => {
                // "Aborted" only says that Chrome wanted to download it
                let why = if why.ends_with("ERR_ABORTED") { String::new() } else { format!(" ({why})") };
                let title = format!("{} can't be shown here{why}. Press o to open it outside.", self.request.title);
                self.terminal.draw_bar(&title, self.request.theme, true).await?;
            }
            Todo::Outside(url) => open_outside(&url).await,
            Todo::CloseTab(id) => {
                self.browser.send_global("Target.closeTarget", json!({ "targetId": id })).await?;
            }
            Todo::Dialog(alert) => {
                self.browser.send("Page.handleJavaScriptDialog", json!({ "accept": alert })).await?;
            }
        }
        Ok(Flow::Continue)
    }

    fn read_message(&mut self) -> Result<Todo, Error> {
        Ok(match self.browser.message()? {
            Message::Other => Todo::Nothing,
            Message::Navigated => Todo::Navigated,
            Message::Link(url) => Todo::Outside(url),
            Message::Tab(id) => Todo::CloseTab(id),
            Message::Dialog { alert } => Todo::Dialog(alert),
            Message::Frame { data, number } => {
                self.frames.png.clear();
                if STANDARD.decode_vec(data.as_bytes(), &mut self.frames.png).is_err() {
                    return Ok(Todo::Skip(number));
                }
                match (self.frames.next.replace(number), self.frames.drawing) {
                    (Some(older), _) => Todo::Skip(older),
                    (None, Some(_)) => Todo::Nothing,
                    (None, None) => Todo::Draw,
                }
            }
            Message::Reply { id, result } => {
                if self.awaited.typing == Some(id) {
                    self.awaited.typing = None;
                    let typing = result.ok().and_then(|json| serde_json::from_str::<Evaluated<bool>>(json).ok());
                    return Ok(Todo::Typing(typing.is_some_and(|answer| answer.result.value)));
                }
                if self.awaited.selection == Some(id) {
                    self.awaited.selection = None;
                    let text = result.ok().and_then(|json| serde_json::from_str::<Evaluated<Box<str>>>(json).ok());
                    return Ok(text.map_or(Todo::Nothing, |answer| Todo::Copy(answer.result.value)));
                }
                if self.awaited.screencast == Some(id) {
                    self.awaited.screencast = None;
                    return Ok(if result.is_ok() { Todo::Nothing } else { Todo::AskAgain });
                }
                if self.awaited.navigation == Some(id) {
                    self.awaited.navigation = None;
                    let failed = match result {
                        Ok(json) => serde_json::from_str::<NavigateResult>(json)?.error,
                        Err(error) => Some(error.into()),
                    };
                    return Ok(failed.map_or(Todo::Nothing, Todo::Failed));
                }
                Todo::Answered(id)
            }
        })
    }

    async fn start_screencast(&mut self) -> Result<(), Error> {
        self.frames.ask_at = None;
        self.awaited.screencast = Some(self.browser.send("Page.startScreencast", json!({ "format": "png" })).await?);
        Ok(())
    }

    async fn draw_next(&mut self) -> Result<(), Error> {
        if let Some(number) = self.frames.next.take() {
            self.frames.drawing = Some((number, Instant::now()));
            self.terminal.draw_page(&mut self.frames.png).await?;
        }
        Ok(())
    }

    /// Chrome sends more once a picture is on screen, so a slow terminal slows it down.
    async fn on_drawn(&mut self) -> Result<(), Error> {
        if let Some((number, _)) = self.frames.drawing.take() {
            self.browser.send("Page.screencastFrameAck", FrameAck { number }).await?;
            self.draw_next().await?;
        }
        Ok(())
    }

    // ── The terminal ──

    async fn on_input(&mut self) -> Result<Flow, Error> {
        while let Some(event) = self.parser.next_event() {
            let flow = match event {
                Event::ImageDone => {
                    self.on_drawn().await?;
                    Flow::Continue
                }
                Event::PixelMouse(supported) => {
                    self.pixel_mouse = supported;
                    Flow::Continue
                }
                Event::Paste(text) => {
                    self.browser.send("Input.insertText", json!({ "text": text })).await?;
                    Flow::Continue
                }
                Event::Key(key, mods) => self.on_key(key, mods).await?,
                Event::Mouse(mouse) => self.on_mouse(mouse).await?,
            };
            if flow == Flow::Quit {
                return Ok(flow);
            }
        }
        // After the whole batch, so its wheel steps and moves go as one
        self.send_pointer().await?;
        Ok(Flow::Continue)
    }

    async fn on_key(&mut self, key: Key, mods: Mods) -> Result<Flow, Error> {
        if keys::always(key, mods) == Some(Command::Close) {
            return Ok(Flow::Quit);
        }
        // Keys keep their order: once one waits for the page's answer, so do those after it
        if self.awaited.typing.is_none() && keys::while_reading(key, mods).is_none() {
            self.press(key, mods).await?;
            return Ok(Flow::Continue);
        }
        if self.keys.len() < MAX_KEYS {
            self.keys.push_back((key, mods));
        }
        if self.awaited.typing.is_none() {
            self.awaited.typing = Some(self.evaluate(IS_TYPING).await?);
        }
        Ok(Flow::Continue)
    }

    async fn send_keys(&mut self, typing: bool) -> Result<Flow, Error> {
        while let Some((key, mods)) = self.keys.pop_front() {
            match keys::while_reading(key, mods) {
                Some(command) if !typing => {
                    if self.perform(command).await? == Flow::Quit {
                        return Ok(Flow::Quit);
                    }
                }
                Some(_) | None => self.press(key, mods).await?,
            }
        }
        Ok(Flow::Continue)
    }

    async fn press(&mut self, key: Key, mods: Mods) -> Result<(), Error> {
        for event in Stroke::new(key, mods).events() {
            self.browser.send("Input.dispatchKeyEvent", event).await?;
        }
        Ok(())
    }

    async fn evaluate(&mut self, expression: &str) -> Result<u64, Error> {
        self.browser.send("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true })).await
    }

    async fn perform(&mut self, command: Command) -> Result<Flow, Error> {
        match command {
            Command::Close => return Ok(Flow::Quit),
            Command::Reload => self.reload().await?,
            Command::Outside => open_outside(&self.request.outside).await,
            Command::Copy => self.awaited.selection = Some(self.evaluate(SELECTION).await?),
            Command::Find => self.press(Key::Char('f'), Mods::CTRL).await?,
            Command::Zoom(zoom) => {
                self.evaluate(zoom_script(zoom)).await?;
            }
            Command::Scroll(lines) => self.scroll(lines.saturating_mul(self.line())).await?,
            Command::HalfPages(count) => {
                let half = i32::try_from(self.terminal.geometry.page_size().1 / 2).unwrap_or(i32::MAX);
                self.scroll(count.saturating_mul(half)).await?;
            }
            Command::Top => self.press(Key::Home, Mods::NONE).await?,
            Command::Bottom => self.press(Key::End, Mods::NONE).await?,
        }
        Ok(Flow::Continue)
    }

    fn line(&self) -> i32 {
        i32::try_from(self.terminal.geometry.line()).unwrap_or(20)
    }

    async fn scroll(&mut self, down: i32) -> Result<(), Error> {
        let (width, height) = self.terminal.geometry.page_size();
        self.pointer.wheel(width / 2, height / 2, Mods::NONE, (0, down));
        self.send_pointer().await
    }

    async fn on_mouse(&mut self, mouse: Mouse) -> Result<Flow, Error> {
        let Mouse { action, x, y, mods } = mouse;
        let (x, y) = match self.terminal.geometry.spot(x, y, self.pixel_mouse) {
            Spot::Page { x, y } => (x, y),
            // A drag that leaves the page still belongs to it
            Spot::Bar(_) if self.pointer.is_held() => (x, 0),
            Spot::Bar(column) => {
                return match (action, self.terminal.button_at(column)) {
                    (Action::Press(_), Some(BarButton::Close)) => Ok(Flow::Quit),
                    (Action::Press(_), Some(BarButton::Reload)) => self.perform(Command::Reload).await,
                    (Action::Press(_), Some(BarButton::Outside)) => self.perform(Command::Outside).await,
                    (Action::Press(_) | Action::Release(_) | Action::Move(_) | Action::Wheel(..), _) => Ok(Flow::Continue),
                };
            }
        };
        match action {
            Action::Press(button) => self.pointer.press(button, x, y, mods, Instant::now()),
            Action::Release(button) => self.pointer.release(button, x, y, mods),
            Action::Move(_) => self.pointer.hover(x, y, mods),
            Action::Wheel(right, down) => {
                let step = self.line().saturating_mul(WHEEL_LINES);
                self.pointer.wheel(x, y, mods, (i32::from(right).saturating_mul(step), i32::from(down).saturating_mul(step)));
            }
        }
        Ok(Flow::Continue)
    }

    async fn send_pointer(&mut self) -> Result<(), Error> {
        if let Some(event) = self.pointer.take() {
            let id = self.browser.send("Input.dispatchMouseEvent", event).await?;
            self.pointer.sent(id);
        }
        Ok(())
    }
}

/// The PDF page has a zoom of its own.
const fn zoom_script(zoom: Zoom) -> &'static str {
    match zoom {
        Zoom::In => "window.ocPdf ? ocPdf.zoomIn() : void (document.documentElement.style.zoom = Math.min(5, (+document.documentElement.style.zoom || 1) * 1.15))",
        Zoom::Out => "window.ocPdf ? ocPdf.zoomOut() : void (document.documentElement.style.zoom = Math.max(0.2, (+document.documentElement.style.zoom || 1) / 1.15))",
        Zoom::Reset => "window.ocPdf ? ocPdf.fit() : void (document.documentElement.style.zoom = '')",
    }
}

async fn until(at: Option<Instant>) {
    if let Some(at) = at {
        sleep_until(at.into()).await;
    }
}

async fn modified(path: Option<&Path>) -> Option<SystemTime> {
    tokio::fs::metadata(path?).await.ok()?.modified().ok()
}

/// Opens an address or file in its own app: on the computer Rex runs on, or else on this one.
pub async fn open_outside(target: &str) {
    for program in ["rex-open", "open", "xdg-open"] {
        let status = Process::new(program).arg(target).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if matches!(tokio::time::timeout(Duration::from_secs(5), status).await, Ok(Ok(status)) if status.success()) {
            return;
        }
    }
}
