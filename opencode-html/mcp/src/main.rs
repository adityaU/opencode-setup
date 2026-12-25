//! `oc-html`: an MCP server that draws the model's HTML in `OpenCode`'s chat, and keeps its templates.
//!
//! `--allow https://*.example.com` lets it load pictures and libraries from more addresses.

mod protocol;
mod server;
mod shape;
mod templates;
mod theme;

use std::io::{self, BufRead};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};

/// A folder of the XDG kind: the variable's, or the usual place in the home folder.
fn folder(variable: &str, usual: &str) -> Option<PathBuf> {
    let set = std::env::var_os(variable).filter(|path| !path.is_empty()).map(PathBuf::from);
    Some(set.or_else(|| Some(std::env::home_dir()?.join(usual)))?.join("opencode"))
}

fn allowed(mut args: impl Iterator<Item = String>) -> Result<Vec<String>, String> {
    let mut addresses = Vec::new();
    while let Some(arg) = args.next() {
        match (arg.as_str(), args.next()) {
            ("--allow", Some(address)) if address.starts_with("https://") => addresses.push(address),
            _ => return Err(format!("{arg}: only --allow https://… is known")),
        }
    }
    Ok(addresses)
}

/// Lines as they arrive, until `OpenCode` closes the pipe.
fn lines() -> Receiver<String> {
    let (send, lines) = channel();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                return;
            }
        }
    });
    lines
}

fn serve(state: &Path, config: &Path, allowed: Vec<String>) -> io::Result<()> {
    let out = io::BufWriter::new(io::stdout().lock());
    let mut server = server::Server::new(out, state.join("html-theme.json"), config.join("html-templates"), allowed);
    let lines = lines();
    loop {
        match lines.recv_timeout(server.wait()) {
            Ok(line) => server.handle(&line)?,
            Err(RecvTimeoutError::Timeout) => server.tick()?,
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}

fn main() -> ExitCode {
    let folders = folder("XDG_STATE_HOME", ".local/state").zip(folder("XDG_CONFIG_HOME", ".config"));
    let done = match (folders, allowed(std::env::args().skip(1))) {
        (Some((state, config)), Ok(allowed)) => serve(&state, &config, allowed).map_err(|err| err.to_string()),
        (None, _) => Err("no home folder".to_owned()),
        (_, Err(problem)) => Err(problem),
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(problem) => {
            eprintln!("oc-html: {problem}");
            ExitCode::FAILURE
        }
    }
}
