//! The Rex tab this Neovim is in, and the `OpenCode` terminal app beside it.
//!
//! Each terminal app in Rex keeps a small file saying which block it is in and which session it
//! shows (`tui/index.ts` writes them). Rex tells which of those blocks share a tab with Neovim.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use tokio::process::Command;

use crate::ids::SessionId;
use crate::session::Processes;

const TIMEOUT: Duration = Duration::from_secs(3);
/// More terminal apps than this at once are not looked at.
const MAX_APPS: usize = 64;
/// How much of a split one press of Ctrl-w < or > moves its border.
const RESIZE_STEP: f64 = 0.03;

/// A running terminal app, as it describes itself.
#[derive(Debug, Hash, Deserialize)]
pub struct App {
    pub block: String,
    pub pid: u32,
    /// None on its home screen.
    pub session: Option<SessionId>,
    pub directory: Option<String>,
    /// When the user last went to it or changed its session, in milliseconds.
    #[serde(default)]
    pub seen: u64,
}

/// Every terminal app that left a file, in a fixed order.
pub async fn apps() -> Vec<App> {
    let mut found = Vec::new();
    let Some(folder) = folder() else {
        return found;
    };
    let Ok(mut files) = tokio::fs::read_dir(folder).await else {
        return found;
    };
    while let Ok(Some(file)) = files.next_entry().await {
        if found.len() == MAX_APPS {
            break;
        }
        let path = file.path();
        if path.extension().is_none_or(|extension| extension != "json") {
            continue;
        }
        if let Ok(bytes) = tokio::fs::read(&path).await
            && let Ok(app) = serde_json::from_slice::<App>(&bytes)
        {
            found.push(app);
        }
    }
    found.sort_unstable_by_key(|app| app.pid);
    found
}

fn folder() -> Option<PathBuf> {
    let state = std::env::var_os("XDG_STATE_HOME").map(PathBuf::from).filter(|path| path.is_absolute());
    let state = state.or_else(|| std::env::var_os("HOME").map(|home| Path::new(&home).join(".local/state")))?;
    Some(state.join("opencode-nvim/rex"))
}

/// The Rex block Neovim runs in.
pub struct Pane {
    bin: PathBuf,
    pub block: String,
}

#[derive(Deserialize)]
struct Inspected {
    session_id: String,
    block: Block,
}

#[derive(Deserialize)]
struct Listing {
    blocks: Vec<Block>,
}

#[derive(Deserialize)]
struct Block {
    block_id: String,
    window_id: Option<String>,
}

#[derive(Deserialize)]
struct Running {
    child: Option<Child>,
}

#[derive(Deserialize)]
struct Child {
    pid: u32,
}

impl Pane {
    /// Nothing outside Rex, and in a terminal that only inherited Rex's variables.
    pub async fn of(pid: u32) -> Option<Self> {
        let block = std::env::var("REX_BLOCK").ok().filter(|block| !block.is_empty())?;
        let bundled = std::env::var_os("REX_BIN_DIR").map(|dir| Path::new(&dir).join("rex"));
        let bin = bundled.filter(|path| path.exists()).unwrap_or_else(|| PathBuf::from("rex"));
        let pane = Self { bin, block };
        pane.runs(&pane.block, pid, &Processes::read().await).await.then_some(pane)
    }

    /// The terminal app in this tab; with several, the one the user went to last.
    pub async fn beside(&self, apps: Vec<App>) -> Option<App> {
        if apps.is_empty() {
            return None;
        }
        let own: Inspected = self.ask(&["block", "inspect", "--json", &self.block]).await?;
        let tab = own.block.window_id?;
        let listing: Listing = self.ask(&["block", "ls", "-s", &own.session_id, "--json"]).await?;
        let in_tab = |app: &App| {
            app.block != self.block
                && listing.blocks.iter().any(|block| block.block_id == app.block && block.window_id.as_ref() == Some(&tab))
        };
        let mut near: Vec<App> = apps.into_iter().filter(in_tab).collect();
        near.sort_unstable_by_key(|app| std::cmp::Reverse(app.seen));
        if near.is_empty() {
            return None;
        }
        let processes = Processes::read().await;
        for app in near {
            // A file outlives an app that crashed
            if self.runs(&app.block, app.pid, &processes).await {
                return Some(app);
            }
        }
        None
    }

    /// Whether `pid` runs in `block`.
    async fn runs(&self, block: &str, pid: u32, processes: &Processes) -> bool {
        let running: Option<Running> = self.ask(&["block", "call", "-b", block, "process"]).await;
        running.and_then(|running| running.child).is_some_and(|child| processes.ancestors(pid).contains(&child.pid))
    }

    /// Moves the nearest border at Neovim's side; false when nothing is beside it.
    pub async fn resize(&self, wider: bool) -> bool {
        let Some(own) = self.ask::<Inspected>(&["block", "inspect", "--json", &self.block]).await else {
            return false;
        };
        let input = json!({ "session_id": own.session_id }).to_string();
        let Some(view) = self.ask::<View>(&["api", "call", "session.view", &input]).await else {
            return false;
        };
        let layouts = view.windows.iter().flat_map(|window| &window.layers).filter_map(|layer| layer.layout.as_ref());
        let Some(border) = layouts.into_iter().find_map(|layout| layout.border(&self.block)) else {
            return false;
        };
        let by = if wider == border.first { RESIZE_STEP } else { -RESIZE_STEP };
        let input = json!({
            "session_id": own.session_id, "direction": "horizontal",
            "before_block_id": border.before, "after_block_id": border.after,
            "ratio": (border.ratio + by).clamp(0.1, 0.9),
        });
        self.run(&["api", "call", "session.resize_pane", &input.to_string()]).await.is_some()
    }

    async fn ask<T: DeserializeOwned>(&self, args: &[&str]) -> Option<T> {
        serde_json::from_slice(&self.run(args).await?).ok()
    }

    async fn run(&self, args: &[&str]) -> Option<Vec<u8>> {
        let output = Command::new(&self.bin).args(args).kill_on_drop(true).output();
        let output = tokio::time::timeout(TIMEOUT, output).await.ok()?.ok()?;
        output.status.success().then_some(output.stdout)
    }
}

#[derive(Deserialize)]
struct View {
    #[serde(default)]
    windows: Vec<Window>,
}

#[derive(Deserialize)]
struct Window {
    #[serde(default)]
    layers: Vec<Layer>,
}

#[derive(Deserialize)]
struct Layer {
    layout: Option<Layout>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Layout {
    Split { split: Box<Split> },
    Leaf { block_id: String },
}

#[derive(Deserialize)]
struct Split {
    direction: Axis,
    ratio: f64,
    before: Layout,
    after: Layout,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Axis {
    Horizontal,
    Vertical,
}

#[derive(Debug, PartialEq)]
struct Border<'a> {
    before: &'a str,
    after: &'a str,
    ratio: f64,
    /// Whether the block is left of it.
    first: bool,
}

impl Layout {
    fn holds(&self, block: &str) -> bool {
        match self {
            Self::Leaf { block_id } => block_id == block,
            Self::Split { split } => split.before.holds(block) || split.after.holds(block),
        }
    }

    fn any(&self) -> &str {
        match self {
            Self::Leaf { block_id } => block_id,
            Self::Split { split } => split.before.any(),
        }
    }

    /// The innermost border between left and right with `block` on one side.
    fn border(&self, block: &str) -> Option<Border<'_>> {
        let Self::Split { split } = self else {
            return None;
        };
        let first = split.before.holds(block);
        if !first && !split.after.holds(block) {
            return None;
        }
        let inner = if first { &split.before } else { &split.after };
        inner.border(block).or_else(|| {
            (split.direction == Axis::Horizontal).then(|| Border {
                before: split.before.any(),
                after: split.after.any(),
                ratio: split.ratio,
                first,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{App, Border, Layout};

    #[test]
    fn an_app_may_show_no_session() {
        let app = serde_json::from_str::<App>(r#"{"block":"block:a","pid":7,"session":null,"directory":"/x","seen":3}"#);
        assert!(app.is_ok_and(|app| app.session.is_none() && app.seen == 3));
    }

    #[test]
    fn the_nearest_border_beside_a_block() {
        let layout = r#"{"rect":[0,0,1,1],"split":{"direction":"horizontal","ratio":0.5,
            "before":{"rect":[0,0,0.5,1],"block_id":"a"},
            "after":{"rect":[0.5,0,0.5,1],"split":{"direction":"vertical","ratio":0.4,
                "before":{"rect":[0.5,0,0.5,0.4],"block_id":"b"},"after":{"rect":[0.5,0.4,0.5,0.6],"block_id":"c"}}}}}"#;
        let layout = serde_json::from_str::<Layout>(layout);
        let border = layout.as_ref().ok().and_then(|layout| layout.border("c"));
        assert_eq!(border, Some(Border { before: "a", after: "b", ratio: 0.5, first: false }));
        assert_eq!(layout.ok().and_then(|layout| layout.border("z").map(|_| ())), None);
    }
}
