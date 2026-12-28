#![forbid(unsafe_code)]

mod assistant_widgets;
mod audio;
mod config;
mod file_view;
mod folds;
mod history;
mod html_view;
mod mcp_app;
mod media;
mod mesh;
mod outline;
mod pdf_view;
mod preview;
mod preview_token;
mod proxy;
mod push;
mod render3d;
mod sources;
mod step;
mod tool_cards;
mod upstream;

use std::process::ExitCode;
use std::sync::Arc;

use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;

use crate::config::ProxyConfig;

#[tokio::main]
async fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    if let (Some(flag), Some(path)) = (args.next(), args.next())
        && flag == step::WORKER_FLAG
    {
        return step::worker_main(&path);
    }
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("opencode-web-proxy error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let config = Arc::new(ProxyConfig::from_env()?);
    let listener = TcpListener::bind(config.bind_addr).await?;

    eprintln!(
        "opencode-web-proxy listening on http://{} -> http://{} (native OpenCode auth passthrough)",
        config.bind_addr, config.upstream_addr
    );

    tokio::spawn(push::watch(Arc::clone(&config)));

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                eprintln!("opencode-web-proxy shutting down");
                break;
            }
            accepted = listener.accept() => {
                let Ok((stream, peer)) = accepted else {
                    continue;
                };
                let is_loopback = peer.ip().is_loopback();
                let cfg = Arc::clone(&config);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req| {
                        let req_cfg = Arc::clone(&cfg);
                        proxy::handle_request(req, req_cfg, is_loopback)
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, service)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }

    Ok(())
}
