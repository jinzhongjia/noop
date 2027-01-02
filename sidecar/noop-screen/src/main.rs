//! `noop-screen`: Sans-IO WebRTC remote-control sidecar communicating over stdin/stdout NDJSON.
//!
//! All logging is strictly routed to `stderr`; `stdout` carries exclusively NDJSON events.

mod ice;
mod input;
mod protocol;
mod video;
mod webrtc;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

use crate::input::create_input_injector;
use crate::protocol::{emit, StdinCmd, StdoutEvt};
use crate::video::{create_video_source, SourceMode};
use crate::webrtc::{run_probe_client, run_server_session};

fn parse_args() -> (SourceMode, bool) {
    let mut source = SourceMode::Auto;
    let mut probe_client = false;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--source" => {
                if let Some(v) = args.get(i + 1) {
                    source = SourceMode::parse(v);
                    i += 1;
                }
            }
            "--probe-client" => {
                probe_client = true;
            }
            _ => {
                if let Some(v) = args[i].strip_prefix("--source=") {
                    source = SourceMode::parse(v);
                }
            }
        }
        i += 1;
    }
    (source, probe_client)
}

#[tokio::main]
async fn main() {
    // Route ALL logs to stderr so stdout remains clean NDJSON.
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();

    let (source_mode, probe_client) = parse_args();
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<StdinCmd>(64);

    // Spawn async stdin NDJSON reader.
    tokio::spawn(async move {
        let stdin = tokio::io::stdin();
        let mut lines = BufReader::new(stdin).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<StdinCmd>(trimmed) {
                Ok(cmd) => {
                    let is_stop = matches!(cmd, StdinCmd::Stop);
                    if cmd_tx.send(cmd).await.is_err() || is_stop {
                        break;
                    }
                }
                Err(e) => {
                    tracing::warn!(%e, "ignoring malformed stdin NDJSON command");
                }
            }
        }
    });

    if probe_client {
        if let Err(e) = run_probe_client(&mut cmd_rx, |evt| emit(&evt)).await {
            emit(&StdoutEvt::Error { message: e });
            std::process::exit(1);
        }
        return;
    }

    // Wait for `{"cmd":"start", ...}` command.
    let (ice_servers, fps, bitrate_kbps) = match cmd_rx.recv().await {
        Some(StdinCmd::Start { ice_servers, fps, bitrate_kbps }) => {
            (ice_servers, fps.unwrap_or(60), bitrate_kbps.unwrap_or(8000))
        }
        Some(StdinCmd::Stop) | None => return,
        Some(other) => {
            emit(&StdoutEvt::Error {
                message: format!("expected start command first, got {other:?}"),
            });
            std::process::exit(1);
        }
    };

    let use_mock_input = matches!(source_mode, SourceMode::Mock | SourceMode::MockOnDemand);
    let video_source = match create_video_source(source_mode) {
        Ok(v) => v,
        Err(e) => {
            emit(&StdoutEvt::Error { message: e });
            std::process::exit(1);
        }
    };
    let injector = create_input_injector(use_mock_input);

    if let Err(e) = run_server_session(
        ice_servers,
        fps,
        bitrate_kbps,
        video_source,
        injector,
        &mut cmd_rx,
        |evt| emit(&evt),
    )
    .await
    {
        emit(&StdoutEvt::Error { message: e });
        std::process::exit(1);
    }
}
