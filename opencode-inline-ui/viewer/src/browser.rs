//! Headless Chrome, driven over a pair of pipes (the `DevTools` protocol, one JSON message per NUL), so
//! nothing else on the machine can reach it.

use std::borrow::Cow;
use std::ffi::OsString;
use std::io::{self, PipeReader, PipeWriter};
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::{env, fs, process};

use command_fds::{CommandFdExt, FdMapping};

use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::RawValue;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::pipe;
use tokio::process::{Child, Command};

use crate::error::Error;

/// A frame of a large pane is a few MB.
const MAX_MESSAGE: usize = 128 << 20;
const READ_BUFFER: usize = 256 << 10;
/// Pages report web links they won't open themselves through `window.opencode`, as in Desktop.
const HOST_SCRIPT: &str = "window.opencode ??= { postMessage: (message) => ocView(JSON.stringify(message)) }";

const CHROMES: [&str; 8] = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
];

fn find_chrome() -> Option<PathBuf> {
    let own = env::var_os("OPENCODE_CHROME_BIN").filter(|path| !path.is_empty()).map(PathBuf::from);
    own.into_iter().chain(CHROMES.iter().map(PathBuf::from)).find(|path| path.is_file())
}

/// Chrome's own folder, gone when we are.
struct Profile(PathBuf);

impl Profile {
    fn create() -> io::Result<Self> {
        let dir = env::temp_dir().join(format!("oc-view-{}", process::id()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        // Chrome may still be writing its last files; the system clears this folder anyway
        let _leftover = fs::remove_dir_all(&self.0).or_else(|_| fs::remove_dir_all(&self.0));
    }
}

#[derive(Serialize)]
struct Outgoing<'a, P> {
    id: u64,
    method: &'static str,
    params: P,
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    session: Option<&'a str>,
}

/// Which side of a message's fields we know about.
#[derive(Deserialize)]
struct Raw<'a> {
    id: Option<u64>,
    #[serde(borrow)]
    method: Option<Cow<'a, str>>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
    #[serde(borrow)]
    result: Option<&'a RawValue>,
    #[serde(borrow)]
    error: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct FrameParams<'a> {
    #[serde(borrow)]
    data: Cow<'a, str>,
    #[serde(rename = "sessionId")]
    number: u64,
}
#[derive(Deserialize)]
struct NavigatedParams<'a> {
    #[serde(borrow)]
    frame: NavigatedFrame<'a>,
}
#[derive(Deserialize)]
struct NavigatedFrame<'a> {
    #[serde(borrow)]
    url: Cow<'a, str>,
    #[serde(rename = "parentId")]
    parent: Option<&'a RawValue>,
}
#[derive(Deserialize)]
struct UrlParams<'a> {
    #[serde(borrow)]
    url: Cow<'a, str>,
}
#[derive(Deserialize)]
struct DialogParams<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
}
#[derive(Deserialize)]
struct BindingParams<'a> {
    #[serde(borrow)]
    payload: Cow<'a, str>,
}
#[derive(Deserialize)]
struct HostMessage<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    url: Option<Cow<'a, str>>,
}
#[derive(Deserialize)]
struct TargetCreated<'a> {
    #[serde(borrow, rename = "targetInfo")]
    info: TargetInfo<'a>,
}
#[derive(Deserialize)]
struct TargetInfo<'a> {
    #[serde(borrow, rename = "targetId")]
    id: Cow<'a, str>,
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(rename = "openerId")]
    opener: Option<&'a RawValue>,
}
#[derive(Deserialize)]
struct Targets<'a> {
    #[serde(borrow, rename = "targetInfos")]
    infos: Vec<TargetInfo<'a>>,
}
#[derive(Deserialize)]
struct Attached {
    #[serde(rename = "sessionId")]
    session: Box<str>,
}

pub enum Message<'a> {
    /// The answer to a command, or why Chrome refused it.
    Reply { id: u64, result: Result<&'a str, &'a str> },
    /// A picture of the page: a PNG in base64.
    Frame { data: Cow<'a, str>, number: u64 },
    /// The page itself went to another address.
    Navigated,
    /// The page asks for a web link to be opened outside.
    Link(Box<str>),
    /// The page opened a tab nobody can see.
    Tab(Box<str>),
    /// `alert`, `confirm` and the like, which hold the page up.
    Dialog { alert: bool },
    Other,
}

impl<'a> Message<'a> {
    fn parse(json: &'a [u8]) -> Result<Self, serde_json::Error> {
        let raw: Raw<'a> = serde_json::from_slice(json)?;
        if let Some(id) = raw.id {
            let result = match raw.error {
                Some(error) => Err(error.get()),
                None => Ok(raw.result.map_or("{}", RawValue::get)),
            };
            return Ok(Self::Reply { id, result });
        }
        let (Some(method), Some(params)) = (raw.method, raw.params.map(RawValue::get)) else { return Ok(Self::Other) };
        Ok(match method.as_ref() {
            "Page.screencastFrame" => {
                let FrameParams { data, number } = serde_json::from_str(params)?;
                Self::Frame { data, number }
            }
            "Page.frameNavigated" => {
                let NavigatedParams { frame } = serde_json::from_str(params)?;
                if frame.parent.is_none() && frame.url != "about:blank" { Self::Navigated } else { Self::Other }
            }
            "Page.windowOpen" => web_link(&serde_json::from_str::<UrlParams>(params)?.url),
            "Page.javascriptDialogOpening" => {
                let DialogParams { kind } = serde_json::from_str(params)?;
                Self::Dialog { alert: matches!(kind.as_ref(), "alert" | "beforeunload") }
            }
            "Runtime.bindingCalled" => {
                let BindingParams { payload } = serde_json::from_str(params)?;
                match serde_json::from_str::<HostMessage>(&payload) {
                    Ok(HostMessage { kind, url: Some(url) }) if kind == "link" => web_link(&url),
                    Ok(_) | Err(_) => Self::Other,
                }
            }
            "Target.targetCreated" => {
                let TargetCreated { info } = serde_json::from_str(params)?;
                if info.opener.is_some() && info.kind == "page" { Self::Tab(info.id.into()) } else { Self::Other }
            }
            _ => Self::Other,
        })
    }
}

/// A page may only have web and mail addresses opened outside.
fn web_link(url: &str) -> Message<'static> {
    if ["http://", "https://", "mailto:"].iter().any(|scheme| url.starts_with(scheme)) {
        Message::Link(url.into())
    } else {
        Message::Other
    }
}

pub struct Browser {
    /// Stops Chrome when dropped, and only then may its profile go.
    _child: Child,
    _profile: Profile,
    to: pipe::Sender,
    from: BufReader<pipe::Receiver>,
    session: Option<Box<str>>,
    last_id: u64,
    outgoing: Vec<u8>,
    incoming: Vec<u8>,
    complete: bool,
}

impl Browser {
    pub async fn launch() -> Result<Self, Error> {
        let chrome = find_chrome().ok_or(Error::NoBrowser)?;
        let profile = Profile::create()?;
        let (its_input, our_output): (PipeReader, PipeWriter) = io::pipe()?;
        let (our_input, its_output) = io::pipe()?;
        let child = spawn(&chrome, &profile.0, its_input.into(), its_output.into())?;
        let mut browser = Self {
            _child: child,
            _profile: profile,
            to: pipe::Sender::from_owned_fd(our_output.into())?,
            from: BufReader::with_capacity(READ_BUFFER, pipe::Receiver::from_owned_fd(our_input.into())?),
            session: None,
            last_id: 0,
            outgoing: Vec::with_capacity(1024),
            incoming: Vec::with_capacity(READ_BUFFER),
            complete: false,
        };
        browser.attach().await?;
        Ok(browser)
    }

    /// Takes over the tab Chrome starts with.
    async fn attach(&mut self) -> Result<(), Error> {
        let targets = self.ask("Target.getTargets", json!({})).await?;
        let Targets { infos } = serde_json::from_str(&targets)?;
        let page = infos.iter().find(|target| target.kind == "page").ok_or(Error::BrowserClosed)?;
        let attached = self.ask("Target.attachToTarget", json!({ "targetId": page.id, "flatten": true })).await?;
        let Attached { session } = serde_json::from_str(&attached)?;
        self.send_global("Target.setDiscoverTargets", json!({ "discover": true })).await?;
        // A file Chrome can't show would otherwise land in the Downloads folder
        self.send_global("Browser.setDownloadBehavior", json!({ "behavior": "deny" })).await?;
        self.session = Some(session);
        self.send("Page.enable", json!({})).await?;
        self.send("Runtime.enable", json!({})).await?;
        self.send("Runtime.addBinding", json!({ "name": "ocView" })).await?;
        self.send("Page.addScriptToEvaluateOnNewDocument", json!({ "source": HOST_SCRIPT })).await?;
        Ok(())
    }

    /// Sends a command to the page. Its reply carries the returned number.
    pub async fn send<P: Serialize>(&mut self, method: &'static str, params: P) -> Result<u64, Error> {
        self.last_id = self.last_id.saturating_add(1);
        let command = Outgoing { id: self.last_id, method, params, session: self.session.as_deref() };
        write_command(&mut self.outgoing, &mut self.to, &command).await?;
        Ok(self.last_id)
    }

    /// Sends a command to Chrome itself.
    pub async fn send_global<P: Serialize>(&mut self, method: &'static str, params: P) -> Result<u64, Error> {
        self.last_id = self.last_id.saturating_add(1);
        let command = Outgoing { id: self.last_id, method, params, session: None };
        write_command(&mut self.outgoing, &mut self.to, &command).await?;
        Ok(self.last_id)
    }

    /// Sends a command and waits for its answer, skipping everything else. Only for starting up.
    async fn ask<P: Serialize>(&mut self, method: &'static str, params: P) -> Result<Box<str>, Error> {
        let asked = self.send(method, params).await?;
        loop {
            self.receive().await?;
            if let Message::Reply { id, result } = self.message()?
                && id == asked
            {
                return result.map(Into::into).map_err(|detail| Error::Refused { method, detail: detail.into() });
            }
        }
    }

    /// Waits for a whole message, which [`Self::message`] then reads. May be dropped and called again.
    pub async fn receive(&mut self) -> Result<(), Error> {
        if self.complete {
            self.incoming.clear();
            self.complete = false;
        }
        while !self.complete {
            let chunk = self.from.fill_buf().await?;
            if chunk.is_empty() {
                return Err(Error::BrowserClosed);
            }
            let end = chunk.iter().position(|byte| *byte == 0);
            self.complete = end.is_some();
            let len = end.unwrap_or(chunk.len());
            self.incoming.extend_from_slice(chunk.get(..len).unwrap_or_default());
            self.from.consume(len.saturating_add(usize::from(self.complete)));
            if self.incoming.len() > MAX_MESSAGE {
                return Err(Error::TooLarge);
            }
        }
        Ok(())
    }

    pub fn message(&self) -> Result<Message<'_>, Error> {
        Ok(Message::parse(&self.incoming)?)
    }
}

async fn write_command<P: Serialize>(buffer: &mut Vec<u8>, to: &mut pipe::Sender, command: &Outgoing<'_, P>) -> Result<(), Error> {
    buffer.clear();
    serde_json::to_writer(&mut *buffer, command)?;
    buffer.push(0);
    to.write_all(buffer).await?;
    Ok(())
}

fn spawn(chrome: &Path, profile: &Path, input: OwnedFd, output: OwnedFd) -> Result<Child, Error> {
    let mut data_dir = OsString::from("--user-data-dir=");
    data_dir.push(profile);
    let mut command = Command::new(chrome);
    command
        .args([
            "--headless=new",
            "--remote-debugging-pipe",
            // Frames come out at twice the page's size, sharp on a Retina screen
            "--force-device-scale-factor=2",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-sync",
            "--disable-background-networking",
            "--disable-component-update",
            "--use-mock-keychain",
        ])
        .arg(data_dir)
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .fd_mappings(vec![FdMapping { parent_fd: input, child_fd: 3 }, FdMapping { parent_fd: output, child_fd: 4 }])
        .map_err(|_| io::Error::from(io::ErrorKind::AlreadyExists))?;
    Ok(command.spawn()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(json: &str) -> Option<Box<str>> {
        match Message::parse(json.as_bytes()) {
            Ok(Message::Link(url)) => Some(url),
            Ok(_) | Err(_) => None,
        }
    }

    #[test]
    fn opens_only_web_links_outside() {
        let binding = |payload: &str| {
            json!({ "method": "Runtime.bindingCalled", "params": { "name": "ocView", "payload": payload } }).to_string()
        };
        assert_eq!(link(&binding(r#"{"type":"link","url":"https://a.dev"}"#)).as_deref(), Some("https://a.dev"));
        assert_eq!(link(&binding(r#"{"type":"link","url":"file:///etc/passwd"}"#)), None);
        assert_eq!(link(&binding(r#"{"type":"pdf","page":2}"#)), None);
        assert_eq!(link(r#"{"method":"Page.windowOpen","params":{"url":"javascript:1"}}"#), None);
    }

    #[test]
    fn reads_frames_and_replies() {
        let frame = br#"{"method":"Page.screencastFrame","params":{"data":"AAAA","metadata":{},"sessionId":7},"sessionId":"S"}"#;
        assert!(matches!(Message::parse(frame), Ok(Message::Frame { data: Cow::Borrowed("AAAA"), number: 7 })));
        assert!(matches!(Message::parse(br#"{"id":3,"result":{"a":1}}"#), Ok(Message::Reply { id: 3, result: Ok(r#"{"a":1}"#) })));
        assert!(matches!(Message::parse(br#"{"id":3,"error":{"code":1}}"#), Ok(Message::Reply { id: 3, result: Err(_) })));
        let inner = br#"{"method":"Page.frameNavigated","params":{"frame":{"id":"b","parentId":"a","url":"https://x"}}}"#;
        assert!(matches!(Message::parse(inner), Ok(Message::Other)));
    }
}
