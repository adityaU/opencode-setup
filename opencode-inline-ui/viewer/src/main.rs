//! `oc-view --socket PATH '{"url":…,"title":…,"outside":…}'`: shows a page or file preview in this
//! terminal, with the mouse and keyboard. Chrome draws it, so it looks and works as it does in a browser.

mod app;
mod browser;
mod error;
mod input;
mod keys;
mod pointer;
mod request;
mod server;
mod terminal;

use std::env;
use std::io::Write as _;
use std::path::PathBuf;
use std::process::ExitCode;

use app::App;
use browser::Browser;
use error::Error;
use request::Request;
use server::Server;
use terminal::Terminal;

fn main() -> ExitCode {
    let result = start();
    let Err(error) = result else { return ExitCode::SUCCESS };
    let _unread = writeln!(std::io::stderr().lock(), "oc-view: {error}");
    ExitCode::FAILURE
}

fn start() -> Result<(), Error> {
    let mut args = env::args_os().skip(1);
    let (Some(flag), Some(socket), Some(json), None) = (args.next(), args.next(), args.next(), args.next()) else {
        return Err(Error::Usage);
    };
    if flag != "--socket" {
        return Err(Error::Usage);
    }
    let request = Request::parse(json.to_str().ok_or(Error::Usage)?)?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let result = runtime.block_on(show(PathBuf::from(socket), request));
    // A read of the terminal never ends by itself
    runtime.shutdown_background();
    result
}

async fn show(socket: PathBuf, request: Request) -> Result<(), Error> {
    let server = Server::bind(socket)?;
    let browser = match Browser::launch().await {
        Ok(browser) => browser,
        Err(error) => {
            app::open_outside(&request.outside).await;
            return Err(error);
        }
    };
    let terminal = Terminal::open()?;
    App::new(browser, terminal, request).run(&server).await
}
