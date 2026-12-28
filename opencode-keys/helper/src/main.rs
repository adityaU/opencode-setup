//! `oc-keys`: the part of keyboard navigation the plugin can't do itself. It reads `OpenCode`'s window
//! through macOS accessibility, and clicks, scrolls and measures text there.
//!
//! ```text
//! oc-keys [--pid <OpenCode's pid>]     the parent process by default
//! ```
//! Requests and events are JSON lines, see `protocol.rs`.

mod chord;
mod clicks;
mod fold;
mod grid;
mod guess;
mod labels;
#[cfg(target_os = "macos")]
mod outside;

#[cfg(target_os = "macos")]
mod escape;
mod geometry;
#[cfg(target_os = "macos")]
mod held;
#[cfg(target_os = "macos")]
mod list;
mod protocol;
#[cfg(target_os = "macos")]
mod reading;
#[cfg(target_os = "macos")]
mod scan;
#[cfg(target_os = "macos")]
mod session;
#[cfg(target_os = "macos")]
mod shortcuts;
#[cfg(target_os = "macos")]
mod space;
#[cfg(target_os = "macos")]
mod typing;
mod wheel;

use protocol::Event;
use std::io::Write;
use std::process::ExitCode;

/// Writes one event as a line. A closed pipe means the plugin is gone; reading stdin ends then too.
fn emit(event: &Event) {
    let mut out = std::io::stdout().lock();
    if serde_json::to_writer(&mut out, event).is_ok() {
        let _ = out.write_all(b"\n").and_then(|()| out.flush());
    }
}

/// Requests as they arrive, until the plugin closes the pipe.
#[cfg(target_os = "macos")]
fn requests() -> std::sync::mpsc::Receiver<protocol::Request> {
    use std::io::BufRead;

    let (send, requests) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            match serde_json::from_str(&line) {
                Ok(request) => {
                    if send.send(request).is_err() {
                        return;
                    }
                }
                Err(err) => eprintln!("oc-keys: {err}"),
            }
        }
    });
    requests
}

#[cfg(target_os = "macos")]
fn main() -> ExitCode {
    use std::sync::mpsc::RecvTimeoutError;

    let mut args = std::env::args().skip_while(|arg| arg != "--pid").skip(1);
    let given = args.next().and_then(|pid| pid.parse().ok());
    let Some(pid) = given.or_else(|| i32::try_from(std::os::unix::process::parent_id()).ok()) else {
        return ExitCode::from(2);
    };
    let note = |message: &str| emit(&Event::Note { message: message.to_owned() });
    if !axuielement::is_process_trusted() {
        note("Allow OpenCode under System Settings > Privacy & Security > Accessibility, then restart it.");
        return ExitCode::from(3);
    }
    let Some(app) = axuielement::AXUIElement::from_pid(pid) else {
        note("OpenCode's window can't be read");
        return ExitCode::FAILURE;
    };
    let escape = escape::Watch::start(app.clone(), || emit(&Event::Escape));
    let space = space::Watch::start(app.clone(), || emit(&Event::Space));
    let outside = outside::Watch::start(app.clone(), |above| emit(&Event::Outside { above }));
    held::watch(app.clone(), |held| emit(&Event::Held { keys: held.iter().collect() }));
    let requests = requests();
    let mut session = session::Session::new(app, pid, escape, space, outside, emit);
    loop {
        // While the cursor shows, it is kept on its text as the page moves; otherwise nothing runs.
        let request = match session.wait() {
            Some(wait) => requests.recv_timeout(wait),
            None => requests.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match request {
            Ok(request) => session.handle(request),
            Err(RecvTimeoutError::Timeout) => session.tick(),
            Err(RecvTimeoutError::Disconnected) => return ExitCode::SUCCESS,
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn main() -> ExitCode {
    emit(&Event::Note { message: "Keyboard navigation needs OpenCode Desktop on a Mac".to_owned() });
    ExitCode::from(3)
}
