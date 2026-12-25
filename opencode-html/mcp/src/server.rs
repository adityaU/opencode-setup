//! Answers `OpenCode`: which tool there is, what it draws, and the frame it is drawn in.

use crate::protocol::{Asked, Call, Code, Draw, Follow, Out, Request, Show, read};
use crate::templates::{self, Store};
use crate::theme::Theme;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use std::io;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

const VIEW: &str = "ui://html/view";
const VIEW_MIME: &str = "text/html;profile=mcp-app";
/// Where libraries and fonts may come from. `OpenCode` blocks every other address.
const LIBRARIES: [&str; 6] = [
    "https://cdn.jsdelivr.net",
    "https://unpkg.com",
    "https://cdnjs.cloudflare.com",
    "https://esm.sh",
    "https://fonts.googleapis.com",
    "https://fonts.gstatic.com",
];
/// Shorter than `OpenCode` waits for a tool.
const HOLD: Duration = Duration::from_secs(20);
/// How often the files are looked at: while a frame waits for a new theme, and otherwise.
const SOON: Duration = Duration::from_millis(250);
const LATER: Duration = Duration::from_secs(3);

/// A frame waiting for another theme than the one it has.
struct Waiting {
    id: Box<RawValue>,
    seen: String,
    until: Instant,
}

/// When the files last changed.
#[derive(Debug, Default, PartialEq, Eq)]
struct Stamp {
    theme: Option<SystemTime>,
    templates: Option<SystemTime>,
}

pub struct Server<W: io::Write> {
    out: Out<W>,
    theme_file: PathBuf,
    store: Store,
    /// More addresses pictures and libraries may come from.
    allowed: Vec<String>,
    theme: Theme,
    stamp: Stamp,
    /// `OpenCode` has the list of tools, so it wants to hear of changes.
    listed: bool,
    waiting: Vec<Waiting>,
}

impl<W: io::Write> Server<W> {
    pub fn new(out: W, theme_file: PathBuf, templates: PathBuf, allowed: Vec<String>) -> Self {
        let mut server = Self {
            out: Out(out),
            theme_file,
            store: Store::new(templates),
            allowed,
            theme: Theme::fallback(),
            stamp: Stamp::default(),
            listed: false,
            waiting: Vec::new(),
        };
        server.stamp = server.look();
        server.read_theme();
        server
    }

    /// How long until the next `tick`.
    pub fn wait(&self) -> Duration {
        if self.waiting.is_empty() { LATER } else { SOON }
    }

    fn look(&self) -> Stamp {
        let changed = |path: &std::path::Path| path.metadata().and_then(|file| file.modified()).ok();
        Stamp { theme: changed(&self.theme_file), templates: changed(self.store.dir()) }
    }

    fn read_theme(&mut self) {
        let Ok(json) = std::fs::read_to_string(&self.theme_file) else { return };
        match Theme::parse(&json) {
            Ok(theme) => self.theme = theme,
            Err(err) => eprintln!("oc-html: {}: {err}", self.theme_file.display()),
        }
    }

    /// Passes on a new theme or template, and lets no frame wait too long.
    pub fn tick(&mut self) -> io::Result<()> {
        let stamp = self.look();
        if stamp != self.stamp {
            if stamp.theme != self.stamp.theme {
                self.read_theme();
            }
            self.stamp = stamp;
            if self.listed {
                self.out.tools_changed()?;
            }
        }
        let now = Instant::now();
        let ready = |frame: &mut Waiting| frame.seen != self.theme.rev || frame.until <= now;
        for frame in self.waiting.extract_if(.., ready) {
            self.out.result(&frame.id, &theme_result(&self.theme))?;
        }
        Ok(())
    }

    pub fn handle(&mut self, line: &str) -> io::Result<()> {
        let Some(Asked { id, request }) = read(line) else { return Ok(()) };
        let result = match request {
            Err(err) => return self.out.error(id, Code::InvalidParams, &err.to_string()),
            Ok(Request::Unknown) => return self.out.error(id, Code::MethodNotFound, "not supported"),
            Ok(Request::CallTool(Call::Theme(Follow { seen }))) if seen == self.theme.rev => {
                self.waiting.push(Waiting { id: id.to_owned(), seen, until: Instant::now() + HOLD });
                return Ok(());
            }
            Ok(Request::CallTool(Call::Theme(_))) => theme_result(&self.theme),
            Ok(Request::CallTool(Call::Show(show))) => self.show(show),
            Ok(Request::Initialize(client)) => json!({
                "protocolVersion": client.protocol_version,
                "capabilities": {"tools": {"listChanged": true}, "resources": {}},
                "serverInfo": {"name": env!("CARGO_PKG_NAME"), "version": env!("CARGO_PKG_VERSION")},
            }),
            Ok(Request::Ping) => json!({}),
            Ok(Request::ListTools) => {
                self.listed = true;
                self.tools()
            }
            Ok(Request::ListResources) => {
                json!({"resources": [{"uri": VIEW, "name": "HTML frame", "mimeType": VIEW_MIME}]})
            }
            Ok(Request::ReadResource) => self.view(),
        };
        self.out.result(id, &result)
    }

    fn tools(&self) -> Value {
        let description = format!(
            "Draws your HTML/CSS/JS in the chat. Use only when no `ui` widget can show it, or a template below is for it.\n\
            Things that come up again (issue, PR, person, booking…) use a template, so they always look the same: if one below is for it, \
            send template+data, no html. Else send a new template name, html and data once: that saves it. Make it take a list, for one or many. One-off: html only.\n\
            Templates (Jinja, values are escaped; in <script> use {{{{x|tojson}}}}): {}\n\
            Colors: only these CSS variables, so theme switches work: {}. Also --border-strong, --accent-bg, --success-bg, --warning-bg, --danger-bg, --info-bg; charts --c1..--c6; --font, --mono.\n\
            Already styled, don't restyle: headings, p, a, table, button(.primary), inputs, pre; classes card row grid stack badge muted right success warning danger info. \
            Send a short fragment: no <html>, reset or comments. For canvas, css('--accent') gives a color; redraw on window event `themechange`. \
            Libraries: jsdelivr, unpkg, cdnjs, esm.sh, Google Fonts. No fetch, and it can't answer the chat.",
            self.store.brief(),
            self.theme.brief,
        );
        json!({"tools": [
            {
                "name": "show",
                "description": description,
                "inputSchema": {"type": "object", "properties": {
                    "template": {"type": "string", "description": "kebab-case"},
                    "data": {"type": "object", "additionalProperties": true},
                    "html": {"type": "string"},
                    "height": {"type": "integer", "description": "px, only for canvas or 100% layouts; max 640"},
                    "replace": {"type": "boolean", "description": "Change a saved template; only if the user asks"},
                }},
                "annotations": {"title": "HTML", "readOnlyHint": true},
                "_meta": {"ui": {"resourceUri": VIEW, "visibility": ["model"]}},
            },
            {
                "name": "theme",
                "inputSchema": {"type": "object", "properties": {"seen": {"type": "string"}}},
                "annotations": {"readOnlyHint": true},
                "_meta": {"ui": {"visibility": ["app"]}},
            },
        ]})
    }

    /// The model hears only what it needs; the HTML goes to the frame.
    fn show(&mut self, Show { draw, height }: Show) -> Value {
        match self.draw(draw) {
            Ok((html, note)) => {
                json!({"content": [{"type": "text", "text": note}], "_meta": {"html": html, "height": height}})
            }
            Err(problem) => json!({"isError": true, "content": [{"type": "text", "text": problem}]}),
        }
    }

    fn draw(&mut self, draw: Draw) -> Result<(String, &'static str), String> {
        let render = |source: &str, data: &_| templates::render(source, data).map_err(|err| format!("{err:#}"));
        let load =
            |store: &Store, name: &_| store.load(name).map_err(|err| format!("Can't read template {name}: {err}"));
        match draw {
            Draw::Once { html } => Ok((html, "Shown")),
            Draw::Filled { html, data } => Ok((render(&html, &data)?, "Shown")),
            Draw::Saved { template, data } => {
                let source = load(&self.store, &template)?
                    .ok_or_else(|| format!("No template {template}. Send its html too, to save it."))?;
                Ok((render(&source, &data)?, "Shown"))
            }
            Draw::Save { template, html, data, replace } => {
                if !replace && load(&self.store, &template)?.is_some() {
                    return Err(format!("Template {template} exists. Send template and data without html."));
                }
                // Only one that works is kept.
                let filled = render(&html, &data)?;
                self.store
                    .save(&template, &html, &templates::shape(&data))
                    .map_err(|err| format!("Can't save template {template}: {err}"))?;
                Ok((filled, "Shown and saved"))
            }
        }
    }

    fn view(&self) -> Value {
        let html = format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><style id=\"oc-theme\">{}</style><style id=\"oc-base\">{}</style></head><body><script>{}</script></body></html>",
            self.theme.css,
            include_str!("../view/base.css"),
            include_str!("../view/view.js"),
        );
        let addresses: Vec<&str> = LIBRARIES.into_iter().chain(self.allowed.iter().map(String::as_str)).collect();
        json!({"contents": [{
            "uri": VIEW,
            "mimeType": VIEW_MIME,
            "text": html,
            "_meta": {"ui": {"csp": {"resourceDomains": addresses}, "prefersBorder": false}},
        }]})
    }
}

fn theme_result(theme: &Theme) -> Value {
    json!({"content": [], "structuredContent": {"rev": theme.rev, "css": theme.css}})
}
