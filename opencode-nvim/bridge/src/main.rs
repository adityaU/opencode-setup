//! `oc-nvim`: connects a Neovim instance to its `OpenCode` session.
//!
//! ```text
//! oc-nvim serve --pid <neovim pid> --cwd <dir>
//! ```

mod api;
mod complete;
mod diff;
mod ids;
mod index;
mod protocol;
mod rex;
mod serve;
mod session;
mod sse;

use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let Some("serve") = args.next().as_deref() else {
        eprintln!("usage: oc-nvim serve --pid <neovim pid> [--cwd <dir>]");
        return ExitCode::from(2);
    };
    let mut pid = None;
    let mut cwd = None;
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--pid" => pid = args.next().and_then(|raw| raw.parse::<u32>().ok()),
            "--cwd" => cwd = args.next(),
            _ => {}
        }
    }
    let Some(pid) = pid else {
        eprintln!("oc-nvim: --pid <neovim pid> is required");
        return ExitCode::from(2);
    };
    let cwd = cwd
        .or_else(|| std::env::current_dir().ok().map(|dir| dir.display().to_string()))
        .unwrap_or_default();
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("oc-nvim: {err}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(serve::run(serve::Options { pid, cwd })) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            println!("{}", serde_json::json!({ "ev": "error", "message": err.to_string() }));
            ExitCode::FAILURE
        }
    }
}
