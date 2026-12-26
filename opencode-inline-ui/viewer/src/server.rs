//! Takes further things to show from the TUI plugin, so one block serves every preview: a line of JSON
//! in, and this block's Rex ID back for bringing it into focus.

use std::env;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::error::Error;
use crate::request::Request;

const MAX_REQUEST: u64 = 64 << 10;
const PATIENCE: Duration = Duration::from_secs(2);

/// The socket file goes away with this.
pub struct Server {
    listener: UnixListener,
    path: PathBuf,
}

impl Server {
    /// The plugin only starts a viewer when nothing answers at `path`, so a file there is a leftover.
    pub fn bind(path: PathBuf) -> Result<Self, Error> {
        match fs::remove_file(&path) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err.into()),
            Ok(()) | Err(_) => {}
        }
        Ok(Self { listener: UnixListener::bind(&path)?, path })
    }

    pub async fn accept(&self) -> io::Result<UnixStream> {
        self.listener.accept().await.map(|(stream, _)| stream)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _missing = fs::remove_file(&self.path);
    }
}

pub async fn read_request(stream: UnixStream) -> Result<Request, Error> {
    let exchange = async {
        let (from, mut to) = stream.into_split();
        let mut line = String::new();
        BufReader::new(from).take(MAX_REQUEST).read_line(&mut line).await?;
        let request = Request::parse(&line)?;
        to.write_all(env::var("REX_BLOCK").unwrap_or_default().as_bytes()).await?;
        to.write_all(b"\n").await?;
        Ok(request)
    };
    tokio::time::timeout(PATIENCE, exchange).await.map_err(|_| Error::Io(io::ErrorKind::TimedOut.into()))?
}
