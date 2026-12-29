//! Sans-IO `str0m` + `tokio::select!` WebRTC engine (zero `SO_RCVTIMEO` polling).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::bwe::Bitrate;
use str0m::change::SdpOffer;
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::media::{Direction, KeyframeRequestKind, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;

use crate::ice::{
    build_stun_binding_request, build_turn_allocate_auth, build_turn_allocate_unauth,
    build_turn_create_permission, build_turn_send_indication, discover_local_ipv4,
    extract_stun_endpoints, extract_turn_endpoints, is_stun_packet, parse_stun_message,
    TurnAllocation, STUN_BINDING_RESPONSE, TURN_ALLOCATE_ERROR, TURN_ALLOCATE_RESPONSE,
    TURN_DATA_INDICATION,
};
use crate::input::InputInjector;
use crate::protocol::{
    ConnectionState, IceServer, InputMsg, MotionFrame, StdinCmd, StdoutEvt,
    MOTION_TYPE_ABS, MOTION_TYPE_REL,
};
use crate::video::{contains_idr, EncodedFrame, VideoSource};

struct BoundSocket {
    sock: Arc<UdpSocket>,
    local_addr: SocketAddr,
    turn: Option<TurnAllocation>,
}

/// Bind UDP sockets for active LAN IPv4 (if available) and loopback `127.0.0.1`.
async fn bind_sockets(ice_servers: &[IceServer]) -> Result<(Vec<BoundSocket>, Vec<Candidate>), String> {
    let mut bind_ips: Vec<Ipv4Addr> = Vec::new();
    if let Some(lan_ip) = discover_local_ipv4() {
        bind_ips.push(lan_ip);
    }
    bind_ips.push(Ipv4Addr::LOCALHOST);

    let mut sockets = Vec::new();
    let mut candidates = Vec::new();

    for ip in bind_ips {
        let Ok(sock) = UdpSocket::bind(SocketAddr::new(IpAddr::V4(ip), 0)).await else {
            continue;
        };
        let Ok(local_addr) = sock.local_addr() else {
            continue;
        };
        if let Ok(cand) = Candidate::host(local_addr, Protocol::Udp) {
            candidates.push(cand);
        }
        let sock = Arc::new(sock);
        let mut turn_alloc = None;

        // Gather STUN/TURN candidates on the non-loopback socket.
        if !ip.is_loopback() && !ice_servers.is_empty() {
            let stun_eps = extract_stun_endpoints(ice_servers);
            for ep in stun_eps.into_iter().take(2) {
                if let Some(mapped) = probe_stun(&sock, ep).await {
                    if let Ok(cand) = Candidate::server_reflexive(mapped, local_addr, Protocol::Udp) {
                        tracing::info!(%mapped, %local_addr, "gathered STUN srflx candidate");
                        candidates.push(cand);
                        break;
                    }
                }
            }
            let turn_eps = extract_turn_endpoints(ice_servers);
            for ep in turn_eps.into_iter().take(1) {
                if let Some(alloc) = allocate_turn(&sock, ep.addr, &ep.username, &ep.credential).await {
                    if let Ok(cand) = Candidate::relayed(alloc.relayed_addr, local_addr, Protocol::Udp) {
                        tracing::info!(relayed = %alloc.relayed_addr, "gathered TURN relay candidate");
                        candidates.push(cand);
                        turn_alloc = Some(alloc);
                        break;
                    }
                }
            }
        }

        sockets.push(BoundSocket {
            sock,
            local_addr,
            turn: turn_alloc,
        });
    }

    if sockets.is_empty() {
        return Err("failed to bind any UDP socket".into());
    }
    Ok((sockets, candidates))
}

fn random_tx_id() -> [u8; 12] {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let s1 = RandomState::new().build_hasher().finish();
    let s2 = RandomState::new().build_hasher().finish();
    let mut id = [0u8; 12];
    id[..8].copy_from_slice(&s1.to_le_bytes());
    id[8..12].copy_from_slice(&s2.to_le_bytes()[..4]);
    id
}

async fn probe_stun(sock: &UdpSocket, server: SocketAddr) -> Option<SocketAddr> {
    let tx = random_tx_id();
    let req = build_stun_binding_request(tx);
    sock.send_to(&req, server).await.ok()?;
    let mut buf = [0u8; 1500];
    let deadline = tokio::time::sleep(Duration::from_millis(800));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => return None,
            res = sock.recv_from(&mut buf) => {
                let (n, _) = res.ok()?;
                if let Some(resp) = parse_stun_message(&buf[..n]) {
                    if resp.msg_type == STUN_BINDING_RESPONSE && resp.tx_id == tx {
                        return resp.mapped_addr;
                    }
                }
            }
        }
    }
}

async fn allocate_turn(
    sock: &UdpSocket,
    server: SocketAddr,
    username: &str,
    password: &str,
) -> Option<TurnAllocation> {
    let tx1 = random_tx_id();
    let req1 = build_turn_allocate_unauth(tx1);
    sock.send_to(&req1, server).await.ok()?;

    let mut buf = [0u8; 2048];
    let mut realm: Option<String> = None;
    let mut nonce: Option<String> = None;
    let deadline1 = tokio::time::sleep(Duration::from_millis(1000));
    tokio::pin!(deadline1);
    loop {
        tokio::select! {
            _ = &mut deadline1 => break,
            res = sock.recv_from(&mut buf) => {
                let Ok((n, _)) = res else { break };
                if let Some(resp) = parse_stun_message(&buf[..n]) {
                    if resp.tx_id == tx1 && resp.msg_type == TURN_ALLOCATE_ERROR && resp.error_code == Some(401) {
                        realm = resp.realm;
                        nonce = resp.nonce;
                        break;
                    }
                }
            }
        }
    }

    let (realm, nonce) = (realm?, nonce?);
    let tx2 = random_tx_id();
    let req2 = build_turn_allocate_auth(tx2, username, &realm, &nonce, password, 600);
    sock.send_to(&req2, server).await.ok()?;

    let deadline2 = tokio::time::sleep(Duration::from_millis(1200));
    tokio::pin!(deadline2);
    loop {
        tokio::select! {
            _ = &mut deadline2 => return None,
            res = sock.recv_from(&mut buf) => {
                let (n, _) = res.ok()?;
                if let Some(resp) = parse_stun_message(&buf[..n]) {
                    if resp.tx_id == tx2 && resp.msg_type == TURN_ALLOCATE_RESPONSE {
                        let relayed_addr = resp.relayed_addr?;
                        return Some(TurnAllocation {
                            server_addr: server,
                            relayed_addr,
                            username: username.to_string(),
                            realm,
                            nonce,
                            password: password.to_string(),
                        });
                    }
                }
            }
        }
    }
}

/// Spawn async UDP reader tasks feeding into a single channel (no `SO_RCVTIMEO`).
struct UdpRxPacket {
    local_addr: SocketAddr,
    from: SocketAddr,
    data: Vec<u8>,
}

fn spawn_udp_readers(sockets: &[BoundSocket]) -> (mpsc::Receiver<UdpRxPacket>, Vec<tokio::task::JoinHandle<()>>) {
    let (tx, rx) = mpsc::channel(512);
    let mut handles = Vec::new();
    for bs in sockets {
        let sock = bs.sock.clone();
        let local_addr = bs.local_addr;
        let turn_info = bs.turn.as_ref().map(|t| (t.server_addr, t.relayed_addr));
        let tx = tx.clone();
        handles.push(tokio::spawn(async move {
            let mut buf = vec![0u8; 65536];
            loop {
                match sock.recv_from(&mut buf).await {
                    Ok((n, from)) => {
                        let slice = &buf[..n];
                        // Unwrap TURN Data Indication into inner peer packet targeting relayed address.
                        if let Some((turn_srv, relayed)) = turn_info {
                            if from == turn_srv && is_stun_packet(slice) {
                                if let Some(msg) = parse_stun_message(slice) {
                                    if msg.msg_type == TURN_DATA_INDICATION {
                                        if let (Some(peer), Some(data)) = (msg.peer_addr, msg.data) {
                                            let _ = tx.send(UdpRxPacket { local_addr: relayed, from: peer, data }).await;
                                        }
                                    }
                                }
                                continue;
                            }
                        }
                        if tx.send(UdpRxPacket { local_addr, from, data: slice.to_vec() }).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::debug!(?e, "udp recv_from exited");
                        break;
                    }
                }
            }
        }));
    }
    (rx, handles)
}

async fn send_packet(
    sockets: &[BoundSocket],
    source: SocketAddr,
    destination: SocketAddr,
    contents: &[u8],
) {
    for bs in sockets {
        if bs.local_addr == source {
            let _ = bs.sock.send_to(contents, destination).await;
            return;
        }
        if let Some(ref turn) = bs.turn {
            if turn.relayed_addr == source {
                let pkt = build_turn_send_indication(random_tx_id(), destination, contents);
                let _ = bs.sock.send_to(&pkt, turn.server_addr).await;
                return;
            }
        }
    }
    // Fallback: pick first socket matching IP version.
    if let Some(bs) = sockets.first() {
        let _ = bs.sock.send_to(contents, destination).await;
    }
}

async fn ensure_turn_permission(sockets: &[BoundSocket], peer_addr: SocketAddr) {
    for bs in sockets {
        if let Some(ref turn) = bs.turn {
            let pkt = build_turn_create_permission(
                random_tx_id(),
                peer_addr,
                &turn.username,
                &turn.realm,
                &turn.nonce,
                &turn.password,
            );
            let _ = bs.sock.send_to(&pkt, turn.server_addr).await;
        }
    }
}

fn find_h264_pt(rtc: &mut Rtc, mid: Mid) -> Option<Pt> {
    let writer = rtc.writer(mid)?;
    let mut fallback = None;
    for pp in writer.payload_params() {
        let spec = pp.spec();
        if spec.codec == str0m::format::Codec::H264 {
            // Prefer Constrained Baseline packetization-mode=1 when available.
            if fallback.is_none() {
                fallback = Some(pp.pt());
            }
            if spec.format.packetization_mode == Some(1) {
                return Some(pp.pt());
            }
        }
    }
    fallback
}

/// Run the remote-control WebRTC server (Offerer / H.264 SendOnly + `motion` & `input` DataChannels).
pub async fn run_server_session(
    ice_servers: Vec<IceServer>,
    fps: u32,
    bitrate_kbps: u32,
    mut video_source: Box<dyn VideoSource>,
    injector: Box<dyn InputInjector>,
    cmd_rx: &mut mpsc::Receiver<StdinCmd>,
    emit_fn: impl Fn(StdoutEvt),
) -> Result<(), String> {
    let (sockets, candidates) = bind_sockets(&ice_servers).await?;
    let (mut udp_rx, reader_handles) = spawn_udp_readers(&sockets);

    let now = Instant::now();
    let mut rtc = Rtc::builder()
        .clear_codecs()
        .enable_h264(true)
        .enable_bwe(Some(Bitrate::kbps(bitrate_kbps as u64)))
        .set_stats_interval(Some(Duration::from_secs(1)))
        .build(now);

    for cand in &candidates {
        rtc.add_local_candidate(cand.clone());
    }

    let mut api = rtc.sdp_api();
    let video_mid = api.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
    let _motion_init_id = api.add_channel_with_config(ChannelConfig {
        label: "motion".into(),
        ordered: false,
        reliability: Reliability::MaxRetransmits { retransmits: 0 },
        ..Default::default()
    });
    let _input_init_id = api.add_channel("input".into());

    let (offer, pending) = api.apply().ok_or("sdp_api().apply() returned None")?;
    let mut pending_opt = Some(pending);

    emit_fn(StdoutEvt::State { state: ConnectionState::Connecting });
    emit_fn(StdoutEvt::Offer { sdp: offer.to_sdp_string() });

    // Emit local candidates as Trickle ICE events for interoperability.
    for cand in &candidates {
        emit_fn(StdoutEvt::Ice {
            candidate: cand.to_sdp_string(),
            sdp_mid: Some("0".into()),
            sdp_mline_index: Some(0),
        });
    }

    let (video_tx, mut video_rx) = mpsc::channel::<EncodedFrame>(8);
    let mut video_started = false;
    let mut current_fps = fps.clamp(5, 120);
    let mut current_bitrate = bitrate_kbps.clamp(250, 30_000);
    let mut motion_cid: Option<ChannelId> = None;
    let mut input_cid: Option<ChannelId> = None;
    let mut h264_pt: Option<Pt> = None;

    let mut last_rtt_ms = 0.0f64;
    let mut frames_this_sec = 0u64;
    let mut bytes_this_sec = 0u64;
    let mut stats_tick = tokio::time::interval(Duration::from_secs(1));
    stats_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut next_timeout = Instant::now() + Duration::from_millis(20);
    let mut turn_perms_sent: HashMap<SocketAddr, bool> = HashMap::new();
    let media_epoch = Instant::now();

    let result = loop {
        // Drain all str0m outputs until Output::Timeout.
        let mut should_stop = false;
        while rtc.is_alive() {
            match rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    next_timeout = t;
                    break;
                }
                Ok(Output::Transmit(tx)) => {
                    send_packet(&sockets, tx.source, tx.destination, &tx.contents).await;
                }
                Ok(Output::Event(ev)) => match ev {
                    Event::IceConnectionStateChange(state) => {
                        let mapped = match state {
                            IceConnectionState::Connected | IceConnectionState::Completed => {
                                if !video_started {
                                    if let Err(e) = video_source.start(current_fps, current_bitrate, video_tx.clone()) {
                                        emit_fn(StdoutEvt::Error { message: e.clone() });
                                        should_stop = true;
                                    } else {
                                        video_started = true;
                                        tracing::info!(source = video_source.name(), "video source started");
                                    }
                                }
                                ConnectionState::Connected
                            }
                            IceConnectionState::Disconnected => ConnectionState::Disconnected,
                            IceConnectionState::New | IceConnectionState::Checking => ConnectionState::Connecting,
                        };
                        emit_fn(StdoutEvt::State { state: mapped });
                    }
                    Event::ChannelOpen(cid, label) => {
                        tracing::info!(?cid, %label, "data channel open");
                        if label == "motion" {
                            motion_cid = Some(cid);
                        } else if label == "input" {
                            input_cid = Some(cid);
                        }
                    }
                    Event::ChannelClose(cid) => {
                        if motion_cid == Some(cid) { motion_cid = None; }
                        if input_cid == Some(cid) { input_cid = None; }
                    }
                    Event::ChannelData(data) => {
                        if Some(data.id) == motion_cid && data.binary {
                            if let Some(frame) = MotionFrame::decode(&data.data) {
                                if frame.msg_type == MOTION_TYPE_ABS {
                                    injector.mouse_move_abs(frame.x, frame.y);
                                } else if frame.msg_type == MOTION_TYPE_REL {
                                    injector.mouse_move_rel(frame.dx, frame.dy);
                                }
                            }
                        } else if Some(data.id) == input_cid && !data.binary {
                            if let Ok(text) = std::str::from_utf8(&data.data) {
                                if let Ok(msg) = serde_json::from_str::<InputMsg>(text) {
                                    match msg {
                                        InputMsg::Key { action, code, key, modifiers } => {
                                            injector.key_event(action, &code, key.as_deref(), modifiers.as_ref());
                                        }
                                        InputMsg::MouseButton { action, button, x, y } => {
                                            injector.mouse_button(action, button, x, y);
                                        }
                                        InputMsg::Wheel { dx, dy, x, y } => {
                                            injector.mouse_wheel(dx, dy, x, y);
                                        }
                                        InputMsg::Clipboard { text } => {
                                            injector.set_clipboard(&text);
                                        }
                                        InputMsg::Quality { fps, bitrate_kbps, .. } => {
                                            if let Some(f) = fps { current_fps = f.clamp(5, 120); }
                                            if let Some(b) = bitrate_kbps { current_bitrate = b.clamp(250, 30_000); }
                                            video_source.reconfigure(current_fps, current_bitrate);
                                        }
                                        InputMsg::Keyframe => {
                                            video_source.force_keyframe();
                                        }
                                        InputMsg::Ping { id, ts_ms } => {
                                            if let Some(mut ch) = rtc.channel(data.id) {
                                                let pong = serde_json::json!({
                                                    "type": "pong",
                                                    "id": id,
                                                    "ts_ms": ts_ms,
                                                });
                                                let _ = ch.write(false, pong.to_string().as_bytes());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Event::KeyframeRequest(req) => {
                        if req.mid == video_mid {
                            tracing::debug!(kind = ?req.kind, "received keyframe request (PLI/FIR)");
                            video_source.force_keyframe();
                        }
                    }
                    Event::PeerStats(stats) => {
                        if let Some(rtt) = stats.rtt {
                            last_rtt_ms = rtt.as_secs_f64() * 1000.0;
                        }
                    }
                    Event::MediaEgressStats(stats) => {
                        if let Some(rtt) = stats.rtt {
                            last_rtt_ms = rtt.as_secs_f64() * 1000.0;
                        }
                    }
                    _ => {}
                },
                Err(e) => {
                    tracing::error!(?e, "str0m poll_output error");
                    emit_fn(StdoutEvt::Error { message: format!("webrtc error: {e}") });
                    should_stop = true;
                    break;
                }
            }
        }
        if should_stop || !rtc.is_alive() {
            break Ok(());
        }

        let sleep_dur = next_timeout.saturating_duration_since(Instant::now());
        tokio::select! {
            _ = tokio::time::sleep(sleep_dur) => {
                let _ = rtc.handle_input(Input::Timeout(Instant::now()));
            }
            Some(pkt) = udp_rx.recv() => {
                if let Ok(contents) = pkt.data.as_slice().try_into() {
                    let recv = Receive {
                        proto: Protocol::Udp,
                        source: pkt.from,
                        destination: pkt.local_addr,
                        contents,
                    };
                    let _ = rtc.handle_input(Input::Receive(Instant::now(), recv));
                }
            }
            Some(frame) = video_rx.recv() => {
                if h264_pt.is_none() {
                    h264_pt = find_h264_pt(&mut rtc, video_mid);
                }
                if let (Some(pt), Some(writer)) = (h264_pt, rtc.writer(video_mid)) {
                    let rtp_90k = (media_epoch.elapsed().as_micros() as u64).saturating_mul(90) / 1000;
                    let len = frame.data.len() as u64;
                    if writer.write(pt, Instant::now(), MediaTime::from_90khz(rtp_90k), frame.data).is_ok() {
                        frames_this_sec += 1;
                        bytes_this_sec += len;
                    }
                }
            }
            cmd_opt = cmd_rx.recv() => {
                match cmd_opt {
                    Some(StdinCmd::Answer { sdp }) => {
                        if let Some(pending) = pending_opt.take() {
                            match str0m::change::SdpAnswer::from_sdp_string(&sdp) {
                                Ok(answer) => {
                                    if let Err(e) = rtc.sdp_api().accept_answer(pending, answer) {
                                        emit_fn(StdoutEvt::Error { message: format!("accept_answer failed: {e}") });
                                    } else {
                                        h264_pt = find_h264_pt(&mut rtc, video_mid);
                                    }
                                }
                                Err(e) => {
                                    emit_fn(StdoutEvt::Error { message: format!("invalid answer SDP: {e}") });
                                }
                            }
                        }
                    }
                    Some(StdinCmd::Ice { candidate, .. }) => {
                        if let Ok(cand) = Candidate::from_sdp_string(&candidate) {
                            let addr = cand.addr();
                            if !turn_perms_sent.contains_key(&addr) {
                                turn_perms_sent.insert(addr, true);
                                ensure_turn_permission(&sockets, addr).await;
                            }
                            rtc.add_remote_candidate(cand);
                        }
                    }
                    Some(StdinCmd::SetQuality { fps, bitrate_kbps }) => {
                        if let Some(f) = fps { current_fps = f.clamp(5, 120); }
                        if let Some(b) = bitrate_kbps { current_bitrate = b.clamp(250, 30_000); }
                        video_source.reconfigure(current_fps, current_bitrate);
                    }
                    Some(StdinCmd::Stop) | None => {
                        break Ok(());
                    }
                    _ => {}
                }
            }
            _ = stats_tick.tick() => {
                emit_fn(StdoutEvt::Stats {
                    fps: frames_this_sec as f64,
                    bitrate_kbps: (bytes_this_sec as f64 * 8.0) / 1000.0,
                    rtt_ms: last_rtt_ms,
                });
                frames_this_sec = 0;
                bytes_this_sec = 0;
            }
        }
    };

    video_source.stop();
    for h in reader_handles {
        h.abort();
    }
    emit_fn(StdoutEvt::State { state: ConnectionState::Disconnected });
    result
}

/// Real `str0m` Answerer/Receiver probe client (`--probe-client`) for E2E verification.
pub async fn run_probe_client(
    cmd_rx: &mut mpsc::Receiver<StdinCmd>,
    emit_fn: impl Fn(StdoutEvt),
) -> Result<(), String> {
    let (sockets, candidates) = bind_sockets(&[]).await?;
    let (mut udp_rx, reader_handles) = spawn_udp_readers(&sockets);

    let mut rtc = Rtc::builder()
        .clear_codecs()
        .enable_h264(true)
        .enable_bwe(Some(Bitrate::kbps(4000)))
        .build(Instant::now());

    for cand in &candidates {
        rtc.add_local_candidate(cand.clone());
    }

    let mut video_mid: Option<Mid> = None;
    let mut motion_cid: Option<ChannelId> = None;
    let mut input_cid: Option<ChannelId> = None;
    let mut video_frames = 0u64;
    let mut keyframes = 0u64;
    let mut video_bytes = 0u64;
    let mut last_input_ack: Option<serde_json::Value> = None;

    let mut next_timeout = Instant::now() + Duration::from_millis(20);
    let mut report_tick = tokio::time::interval(Duration::from_millis(250));
    report_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let res = loop {
        while rtc.is_alive() {
            match rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    next_timeout = t;
                    break;
                }
                Ok(Output::Transmit(tx)) => {
                    send_packet(&sockets, tx.source, tx.destination, &tx.contents).await;
                }
                Ok(Output::Event(ev)) => match ev {
                    Event::IceConnectionStateChange(state) => {
                        let mapped = match state {
                            IceConnectionState::Connected | IceConnectionState::Completed => ConnectionState::Connected,
                            IceConnectionState::Disconnected => ConnectionState::Disconnected,
                            IceConnectionState::New | IceConnectionState::Checking => ConnectionState::Connecting,
                        };
                        emit_fn(StdoutEvt::State { state: mapped });
                    }
                    Event::MediaAdded(ma) => {
                        if ma.kind == MediaKind::Video {
                            video_mid = Some(ma.mid);
                        }
                    }
                    Event::MediaData(md) => {
                        video_frames += 1;
                        video_bytes += md.data.len() as u64;
                        if contains_idr(&md.data) {
                            keyframes += 1;
                        }
                    }
                    Event::ChannelOpen(cid, label) => {
                        if label == "motion" { motion_cid = Some(cid); }
                        else if label == "input" { input_cid = Some(cid); }
                    }
                    Event::ChannelData(data) => {
                        if Some(data.id) == input_cid && !data.binary {
                            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&data.data) {
                                last_input_ack = Some(v);
                            }
                        }
                    }
                    _ => {}
                },
                Err(e) => {
                    emit_fn(StdoutEvt::Error { message: format!("probe error: {e}") });
                    return Err(format!("{e}"));
                }
            }
        }
        if !rtc.is_alive() {
            break Ok(());
        }

        let sleep_dur = next_timeout.saturating_duration_since(Instant::now());
        tokio::select! {
            _ = tokio::time::sleep(sleep_dur) => {
                let _ = rtc.handle_input(Input::Timeout(Instant::now()));
            }
            Some(pkt) = udp_rx.recv() => {
                if let Ok(contents) = pkt.data.as_slice().try_into() {
                    let recv = Receive {
                        proto: Protocol::Udp,
                        source: pkt.from,
                        destination: pkt.local_addr,
                        contents,
                    };
                    let _ = rtc.handle_input(Input::Receive(Instant::now(), recv));
                }
            }
            cmd_opt = cmd_rx.recv() => {
                match cmd_opt {
                    Some(StdinCmd::Offer { sdp }) => {
                        let offer = SdpOffer::from_sdp_string(&sdp).map_err(|e| format!("bad offer: {e}"))?;
                        let answer = rtc.sdp_api().accept_offer(offer).map_err(|e| format!("accept_offer: {e}"))?;
                        emit_fn(StdoutEvt::Answer { sdp: answer.to_sdp_string() });
                        for cand in &candidates {
                            emit_fn(StdoutEvt::Ice {
                                candidate: cand.to_sdp_string(),
                                sdp_mid: Some("0".into()),
                                sdp_mline_index: Some(0),
                            });
                        }
                    }
                    Some(StdinCmd::Ice { candidate, .. }) => {
                        if let Ok(cand) = Candidate::from_sdp_string(&candidate) {
                            rtc.add_remote_candidate(cand);
                        }
                    }
                    Some(StdinCmd::SendMotion { msg_type, x, y, dx, dy, ts_ms }) => {
                        if let Some(cid) = motion_cid {
                            if let Some(mut ch) = rtc.channel(cid) {
                                let frame = MotionFrame { msg_type, x, y, dx, dy, ts_ms };
                                let _ = ch.write(true, &frame.encode());
                            }
                        }
                    }
                    Some(StdinCmd::SendInput { payload }) => {
                        if let Some(cid) = input_cid {
                            if let Some(mut ch) = rtc.channel(cid) {
                                let _ = ch.write(false, payload.to_string().as_bytes());
                            }
                        }
                    }
                    Some(StdinCmd::RequestKeyframe) => {
                        if let Some(mid) = video_mid {
                            if let Some(mut w) = rtc.writer(mid) {
                                let _ = w.request_keyframe(None, KeyframeRequestKind::Pli);
                            }
                        }
                    }
                    Some(StdinCmd::Stop) | None => break Ok(()),
                    _ => {}
                }
            }
            _ = report_tick.tick() => {
                emit_fn(StdoutEvt::Probe {
                    video_frames,
                    keyframes,
                    video_bytes,
                    last_input_ack: last_input_ack.clone(),
                    motion_open: motion_cid.is_some(),
                    input_open: input_cid.is_some(),
                });
            }
        }
    };

    for h in reader_handles {
        h.abort();
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{MockInputInjector, RecordedInput};
    use crate::protocol::{KeyAction, MouseButton};
    use crate::video::mock::MockVideoSource;

    #[tokio::test]
    async fn full_webrtc_loopback_video_motion_input_and_pli() {
        let (srv_cmd_tx, mut srv_cmd_rx) = mpsc::channel::<StdinCmd>(32);
        let (cli_cmd_tx, mut cli_cmd_rx) = mpsc::channel::<StdinCmd>(32);
        let (srv_evt_tx, mut srv_evt_rx) = mpsc::unbounded_channel::<StdoutEvt>();
        let (cli_evt_tx, mut cli_evt_rx) = mpsc::unbounded_channel::<StdoutEvt>();

        let injector = MockInputInjector::new();
        let injector_check = injector.clone();
        let source = MockVideoSource::new(160, 128);

        let srv_task = tokio::spawn(async move {
            run_server_session(
                vec![],
                30,
                2000,
                Box::new(source),
                Box::new(injector),
                &mut srv_cmd_rx,
                move |evt| { let _ = srv_evt_tx.send(evt); },
            )
            .await
        });

        let cli_task = tokio::spawn(async move {
            run_probe_client(&mut cli_cmd_rx, move |evt| { let _ = cli_evt_tx.send(evt); }).await
        });

        let mut motion_open = false;
        let mut input_open = false;
        let mut video_frames = 0u64;
        let mut keyframes = 0u64;
        let mut got_pong = false;
        let mut sent_controls = false;
        let mut sent_pli = false;

        let mut timeout = std::pin::pin!(tokio::time::sleep(Duration::from_secs(12)));

        loop {
            tokio::select! {
                _ = &mut timeout => panic!("WebRTC loopback timed out (frames={video_frames}, kf={keyframes}, motion={motion_open}, input={input_open}, pong={got_pong})"),
                Some(ev) = srv_evt_rx.recv() => match ev {
                    StdoutEvt::Offer { sdp } => { let _ = cli_cmd_tx.send(StdinCmd::Offer { sdp }).await; }
                    StdoutEvt::Ice { candidate, sdp_mid, sdp_mline_index } => {
                        let _ = cli_cmd_tx.send(StdinCmd::Ice { candidate, sdp_mid, sdp_mline_index }).await;
                    }
                    StdoutEvt::Error { message } => panic!("server error: {message}"),
                    _ => {}
                },
                Some(ev) = cli_evt_rx.recv() => match ev {
                    StdoutEvt::Answer { sdp } => { let _ = srv_cmd_tx.send(StdinCmd::Answer { sdp }).await; }
                    StdoutEvt::Ice { candidate, sdp_mid, sdp_mline_index } => {
                        let _ = srv_cmd_tx.send(StdinCmd::Ice { candidate, sdp_mid, sdp_mline_index }).await;
                    }
                    StdoutEvt::Probe { video_frames: vf, keyframes: kf, last_input_ack, motion_open: mo, input_open: io, .. } => {
                        video_frames = vf;
                        keyframes = kf;
                        motion_open = mo;
                        input_open = io;
                        if last_input_ack.is_some() {
                            got_pong = true;
                        }
                        if mo && io && !sent_controls {
                            sent_controls = true;
                            let _ = cli_cmd_tx.send(StdinCmd::SendMotion {
                                msg_type: MOTION_TYPE_ABS,
                                x: 12345,
                                y: 54321,
                                dx: 4,
                                dy: -3,
                                ts_ms: 99,
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"mouse_button","action":"down","button":"left","x":12345,"y":54321}),
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"key","action":"down","code":"KeyA"}),
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"wheel","dx":0,"dy":-120}),
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"clipboard","text":"noop-test"}),
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"quality","fps":24,"bitrate_kbps":1500}),
                            }).await;
                            let _ = cli_cmd_tx.send(StdinCmd::SendInput {
                                payload: serde_json::json!({"type":"ping","id":"p1","ts_ms":1}),
                            }).await;
                        }
                        if vf >= 2 && !sent_pli {
                            sent_pli = true;
                            let _ = cli_cmd_tx.send(StdinCmd::RequestKeyframe).await;
                        }
                        if vf >= 4 && kf >= 2 && got_pong {
                            break;
                        }
                    }
                    StdoutEvt::Error { message } => panic!("client error: {message}"),
                    _ => {}
                },
            }
        }

        // Wait briefly for all queued input events to hit MockInputInjector.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let recorded = injector_check.snapshot();
        assert!(recorded.contains(&RecordedInput::MoveAbs { x: 12345, y: 54321 }), "missing motion: {recorded:?}");
        assert!(recorded.contains(&RecordedInput::Button { action: KeyAction::Down, button: MouseButton::Left, x: Some(12345), y: Some(54321) }), "missing button: {recorded:?}");
        assert!(recorded.contains(&RecordedInput::Key { action: KeyAction::Down, code: "KeyA".into() }), "missing key: {recorded:?}");
        assert!(recorded.contains(&RecordedInput::Wheel { dx: 0.0, dy: -120.0 }), "missing wheel: {recorded:?}");
        assert!(recorded.contains(&RecordedInput::Clipboard { text: "noop-test".into() }), "missing clipboard: {recorded:?}");

        let _ = cli_cmd_tx.send(StdinCmd::Stop).await;
        let _ = srv_cmd_tx.send(StdinCmd::Stop).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), srv_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), cli_task).await;
    }
}
