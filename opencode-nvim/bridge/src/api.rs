//! The `OpenCode` server: where it is, how to sign in, and the few routes the bridge uses.

use std::fmt;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;

use crate::ids::{ModelRef, SessionId};

#[derive(Debug)]
pub enum Error {
    NoServer,
    Http(reqwest::Error),
    Status { path: String, status: u16 },
    /// A model turned a request down.
    Model(String),
    /// The server doesn't know the model, or not yet: it loads its models again after a while without use.
    UnknownModel(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoServer => f.write_str("no OpenCode server found (set OCNVIM_SERVER or start `opencode service`)"),
            Self::Http(err) => write!(f, "{err}"),
            Self::Status { path, status } => write!(f, "{path} answered {status}"),
            Self::Model(message) | Self::UnknownModel(message) => f.write_str(message),
        }
    }
}

impl From<reqwest::Error> for Error {
    fn from(err: reqwest::Error) -> Self {
        Self::Http(err)
    }
}

pub struct Server {
    base: String,
    password: Option<String>,
    http: reqwest::Client,
}

#[derive(Deserialize)]
struct ServiceFile {
    password: Option<String>,
}

impl Server {
    /// `OCNVIM_SERVER` / `OPENCODE_SERVER_PASSWORD`, else the local background service.
    pub async fn discover() -> Result<Self, Error> {
        let base = match std::env::var("OCNVIM_SERVER") {
            Ok(url) if url.starts_with("http") => url,
            _ => service_url().await.ok_or(Error::NoServer)?,
        };
        let password = match std::env::var("OPENCODE_SERVER_PASSWORD") {
            Ok(password) if !password.is_empty() => Some(password),
            _ => service_password().await,
        };
        let http = reqwest::Client::builder().build()?;
        Ok(Self { base: base.trim_end_matches('/').to_owned(), password, http })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let builder = self.http.request(method, format!("{}{path}", self.base));
        match &self.password {
            Some(password) => builder.basic_auth("opencode", Some(password)),
            None => builder,
        }
    }

    async fn send(&self, builder: reqwest::RequestBuilder, path: &str) -> Result<reqwest::Response, Error> {
        let response = builder.send().await?;
        let status = response.status();
        if status.is_success() {
            Ok(response)
        } else {
            Err(Error::Status { path: path.to_owned(), status: status.as_u16() })
        }
    }

    pub async fn get(&self, path: &str) -> Result<Value, Error> {
        let response = self.send(self.request(reqwest::Method::GET, path), path).await?;
        Ok(response.json().await?)
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value, Error> {
        let response = self.send(self.request(reqwest::Method::POST, path).json(body), path).await?;
        let bytes = response.bytes().await?;
        Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// One answer from a model, without a session.
    pub async fn generate(&self, model: &ModelRef, prompt: &str) -> Result<String, Error> {
        #[derive(Deserialize)]
        struct Reply {
            data: Text,
        }
        #[derive(Deserialize)]
        struct Text {
            text: String,
        }
        #[derive(Deserialize)]
        struct Refusal {
            message: String,
        }
        let path = "/api/experimental/generate/text";
        let body = json!({ "prompt": prompt, "model": model.to_api() });
        let response = self.request(reqwest::Method::POST, path).json(&body).send().await?;
        let status = response.status();
        if status.is_success() {
            return Ok(response.json::<Reply>().await?.data.text);
        }
        Err(match response.json::<Refusal>().await {
            Ok(Refusal { message }) if message.starts_with("Model not found") => Error::UnknownModel(message),
            Ok(Refusal { message }) => Error::Model(message),
            Err(_) => Error::Status { path: path.to_owned(), status: status.as_u16() },
        })
    }

    /// The live event stream.
    pub async fn events(&self) -> Result<reqwest::Response, Error> {
        let builder = self
            .request(reqwest::Method::GET, "/api/event")
            .header(reqwest::header::ACCEPT, "text/event-stream");
        self.send(builder, "/api/event").await
    }

    /// Calls the server plugin's RPC in the instance that serves `directory`, where the
    /// session's agent tools run too.
    pub async fn rpc(&self, method: &str, directory: Option<&str>, input: &Value) -> Result<Value, Error> {
        let path = format!("/api/rpc/ocnvim/{method}");
        let mut builder = self.request(reqwest::Method::POST, &path).json(&json!({ "input": input }));
        if let Some(directory) = directory {
            builder = builder.query(&[("location[directory]", directory)]);
        }
        let bytes = self.send(builder, &path).await?.bytes().await?;
        Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// The workspace folder `session` runs in.
    pub async fn directory(&self, session: &SessionId) -> Option<String> {
        let info = self.get(&format!("/api/session/{session}")).await.ok()?;
        let data = info.get("data")?;
        let directory = data.get("location").and_then(|at| at.get("directory")).or_else(|| data.get("directory"));
        directory.and_then(Value::as_str).map(str::to_owned)
    }

    pub async fn prompt(&self, session: &SessionId, text: &str) -> Result<Value, Error> {
        self.post(&format!("/api/session/{session}/prompt"), &json!({ "text": text })).await
    }

    pub async fn interrupt(&self, session: &SessionId) -> Result<Value, Error> {
        self.post(&format!("/api/session/{session}/interrupt"), &json!({})).await
    }

    pub async fn diff(&self, session: &SessionId) -> Result<Value, Error> {
        self.get(&format!("/api/session/{session}/diff?context=0")).await
    }
}

/// The first `http://…` line of `opencode service status`.
async fn service_url() -> Option<String> {
    let output = Command::new(opencode_bin()).args(["service", "status"]).output().await.ok()?;
    let text = String::from_utf8(output.stdout).ok()?;
    text.lines()
        .map(str::trim)
        .find(|line| line.starts_with("http://") || line.starts_with("https://"))
        .and_then(|line| line.split_whitespace().next())
        .map(str::to_owned)
}

async fn service_password() -> Option<String> {
    let path = home()?.join(".config/opencode/service.json");
    let bytes = tokio::fs::read(path).await.ok()?;
    serde_json::from_slice::<ServiceFile>(&bytes).ok()?.password
}

fn opencode_bin() -> PathBuf {
    let installed = home().map(|home| home.join(".opencode/bin/opencode"));
    installed.filter(|path| path.exists()).unwrap_or_else(|| PathBuf::from("opencode"))
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}
