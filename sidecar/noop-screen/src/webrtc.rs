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
    build_turn_create_permission, build_turn_refresh, build_turn_send_indication,
    discover_local_ipv4, extract_stun_endpoints, extract_turn_endpoints, is_stun_packet,
    parse_stun_message, StunResponse, TurnAllocation, STUN_BINDING_RESPONSE, TURN_ALLOCATE_ERROR,
    TURN_ALLOCATE_RESPONSE, TURN_CREATE_PERMISSION_ERROR, TURN_CREATE_PERMISSION_RESPONSE,
    TURN_DATA_INDICATION, TURN_REFRESH_ERROR, TURN_REFRESH_RESPONSE,
};
use crate::input::InputInjector;
use crate::protocol::{
    ConnectionState, IceServer, InputMsg, MotionFrame, StdinCmd, StdoutEvt,
    MOTION_TYPE_ABS, MOTION_TYPE_REL,
};
use crate::video::{contains_idr, EncodedFrame, VideoSource};

/// Total time budget for TURN allocation attempts across all endpoints of one socket.
const TURN_ALLOCATE_BUDGET: Duration = Duration::from_secs(6);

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
            // Try every configured endpoint until one allocates, within a bounded startup budget.
            let turn_deadline = tokio::time::Instant::now() + TURN_ALLOCATE_BUDGET;
            for ep in turn_eps {
                let attempt = tokio::time::timeout_at(
                    turn_deadline,
                    allocate_turn(&sock, ep.addr, &ep.username, &ep.credential),
                )
                .await;
                let Ok(alloc) = attempt else {
                    tracing::warn!("TURN allocation budget exhausted");
                    break;
                };
                if let Some(alloc) = alloc {
                    if let Ok(cand) = Candidate::relayed(alloc.relayed_addr, local_addr, Protocol::Udp) {
                        tracing::info!(relayed = %alloc.relayed_addr, "gathered TURN relay candidate");
                        candidates.push(cand);
                        turn_alloc = Some(alloc);
                        break;
                    }
                } else {
                    tracing::warn!(server = %ep.addr, "TURN allocation failed; trying next endpoint");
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
                            lifetime_secs: resp.lifetime.unwrap_or(600),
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

enum UdpEvent {
    Packet(UdpRxPacket),
    /// Non-data STUN message from a TURN server (responses to Refresh / CreatePermission).
    TurnResponse { local_addr: SocketAddr, msg: StunResponse },
}

fn spawn_udp_readers(sockets: &[BoundSocket]) -> (mpsc::Receiver<UdpEvent>, Vec<tokio::task::JoinHandle<()>>) {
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
                                            let _ = tx.send(UdpEvent::Packet(UdpRxPacket { local_addr: relayed, from: peer, data })).await;
                                        }
                                    } else {
                                        let _ = tx.send(UdpEvent::TurnResponse { local_addr, msg }).await;
                                    }
                                }
                                continue;
                            }
                        }
                        if tx.send(UdpEvent::Packet(UdpRxPacket { local_addr, from, data: slice.to_vec() })).await.is_err() {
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

/// TURN permission lifetime is 300 s (RFC 8656 section 9); renew well before expiry.
const TURN_PERM_LIFETIME: Duration = Duration::from_secs(300);
const TURN_PERM_RENEW_AFTER: Duration = Duration::from_secs(240);
/// Initial retransmission timeout for TURN transactions (doubles each attempt).
const TURN_RTO: Duration = Duration::from_millis(500);
const TURN_MAX_ATTEMPTS: u32 = 5;
const TURN_RETRY_BACKOFF: Duration = Duration::from_secs(5);

struct PendingTx {
    tx_id: [u8; 12],
    sent: Instant,
    attempts: u32,
}

enum TxAction {
    None,
    SendNew([u8; 12]),
    Resend([u8; 12]),
    GaveUp,
}

/// Decide what to do for a (possibly pending) transaction that is due at `due_at`.
fn next_tx_action(pending: &mut Option<PendingTx>, due_at: Instant, now: Instant) -> TxAction {
    match pending {
        None if now >= due_at => {
            let tx_id = random_tx_id();
            *pending = Some(PendingTx { tx_id, sent: now, attempts: 1 });
            TxAction::SendNew(tx_id)
        }
        Some(p) if now.duration_since(p.sent) >= TURN_RTO * (1u32 << (p.attempts - 1).min(4)) => {
            if p.attempts >= TURN_MAX_ATTEMPTS {
                *pending = None;
                TxAction::GaveUp
            } else {
                p.attempts += 1;
                p.sent = now;
                TxAction::Resend(p.tx_id)
            }
        }
        _ => TxAction::None,
    }
}

struct PermEntry {
    renew_at: Instant,
    pending: Option<PendingTx>,
    /// Permission is usable until this instant; set only after a success response.
    granted_until: Option<Instant>,
}

/// Per-socket TURN client state: allocation refresh and per-peer permission lifecycle.
struct TurnClient {
    sock: Arc<UdpSocket>,
    local_addr: SocketAddr,
    alloc: TurnAllocation,
    refresh_at: Instant,
    refresh_pending: Option<PendingTx>,
    perms: HashMap<SocketAddr, PermEntry>,
}

impl TurnClient {
    fn new(sock: Arc<UdpSocket>, local_addr: SocketAddr, alloc: TurnAllocation, now: Instant) -> Self {
        let refresh_at = now + Duration::from_secs((alloc.lifetime_secs / 2).max(1) as u64);
        Self { sock, local_addr, alloc, refresh_at, refresh_pending: None, perms: HashMap::new() }
    }

    /// Register a peer address that needs a permission (idempotent).
    fn add_peer(&mut self, peer: SocketAddr, now: Instant) {
        self.perms.entry(peer).or_insert(PermEntry { renew_at: now, pending: None, granted_until: None });
    }

    #[cfg(test)]
    fn is_granted(&self, peer: SocketAddr, now: Instant) -> bool {
        self.perms.get(&peer).and_then(|p| p.granted_until).map(|t| t > now).unwrap_or(false)
    }

    async fn send_refresh(&self, tx_id: [u8; 12]) {
        let a = &self.alloc;
        let pkt = build_turn_refresh(tx_id, &a.username, &a.realm, &a.nonce, &a.password, 600);
        let _ = self.sock.send_to(&pkt, a.server_addr).await;
    }

    async fn send_permission(&self, tx_id: [u8; 12], peer: SocketAddr) {
        let a = &self.alloc;
        let pkt = build_turn_create_permission(tx_id, peer, &a.username, &a.realm, &a.nonce, &a.password);
        let _ = self.sock.send_to(&pkt, a.server_addr).await;
    }

    /// Drive timers: allocation refresh, permission (re)creation, retransmission.
    async fn tick(&mut self, now: Instant) {
        match next_tx_action(&mut self.refresh_pending, self.refresh_at, now) {
            TxAction::SendNew(id) | TxAction::Resend(id) => self.send_refresh(id).await,
            TxAction::GaveUp => {
                tracing::warn!("TURN refresh unanswered; will retry");
                self.refresh_at = now + TURN_RETRY_BACKOFF;
            }
            TxAction::None => {}
        }
        let peers: Vec<SocketAddr> = self.perms.keys().copied().collect();
        for peer in peers {
            let Some(entry) = self.perms.get_mut(&peer) else { continue };
            match next_tx_action(&mut entry.pending, entry.renew_at, now) {
                TxAction::SendNew(id) | TxAction::Resend(id) => self.send_permission(id, peer).await,
                TxAction::GaveUp => {
                    tracing::warn!(%peer, "TURN CreatePermission unanswered; will retry");
                    entry.renew_at = now + TURN_RETRY_BACKOFF;
                }
                TxAction::None => {}
            }
        }
    }

    /// Process a TURN response; returns whether it matched one of our transactions.
    fn handle_response(&mut self, msg: &StunResponse, now: Instant) -> bool {
        let is_error = msg.msg_type == TURN_REFRESH_ERROR || msg.msg_type == TURN_CREATE_PERMISSION_ERROR;
        // 401/438: server rotated the nonce; adopt it only when the response matches one of our
        // pending transactions (a stray/late packet must not poison the credentials).
        let nonce_retry = is_error && matches!(msg.error_code, Some(401) | Some(438));
        let matches_pending = self.refresh_pending.as_ref().map(|p| p.tx_id == msg.tx_id).unwrap_or(false)
            || self.perms.values().any(|e| e.pending.as_ref().map(|p| p.tx_id == msg.tx_id).unwrap_or(false));
        if nonce_retry && matches_pending {
            if let Some(n) = &msg.nonce {
                self.alloc.nonce = n.clone();
            }
            if let Some(r) = &msg.realm {
                self.alloc.realm = r.clone();
            }
        }

        if self.refresh_pending.as_ref().map(|p| p.tx_id == msg.tx_id).unwrap_or(false) {
            self.refresh_pending = None;
            if msg.msg_type == TURN_REFRESH_RESPONSE {
                let life = msg.lifetime.unwrap_or(self.alloc.lifetime_secs);
                if life == 0 {
                    tracing::warn!("TURN allocation released by server");
                } else {
                    self.alloc.lifetime_secs = life;
                    self.refresh_at = now + Duration::from_secs((life / 2).max(1) as u64);
                }
            } else {
                tracing::warn!(code = ?msg.error_code, "TURN refresh rejected");
                self.refresh_at = if nonce_retry { now } else { now + TURN_RETRY_BACKOFF };
            }
            return true;
        }

        for (peer, entry) in self.perms.iter_mut() {
            if entry.pending.as_ref().map(|p| p.tx_id == msg.tx_id).unwrap_or(false) {
                entry.pending = None;
                if msg.msg_type == TURN_CREATE_PERMISSION_RESPONSE {
                    entry.granted_until = Some(now + TURN_PERM_LIFETIME);
                    entry.renew_at = now + TURN_PERM_RENEW_AFTER;
                } else {
                    tracing::warn!(%peer, code = ?msg.error_code, "TURN CreatePermission rejected");
                    entry.renew_at = if nonce_retry { now } else { now + TURN_RETRY_BACKOFF };
                }
                return true;
            }
        }
        false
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
    let mut turns: Vec<TurnClient> = sockets
        .iter()
        .filter_map(|bs| {
            bs.turn.as_ref().map(|t| TurnClient::new(bs.sock.clone(), bs.local_addr, t.clone(), Instant::now()))
        })
        .collect();
    let mut turn_tick = tokio::time::interval(Duration::from_millis(250));
    turn_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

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
    // The session keeps no sender after the source starts, so the source ending (encoder crash,
    // capture failure) closes the channel and is noticed below.
    let mut video_tx = Some(video_tx);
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
                                if let (false, Some(vtx)) = (video_started, video_tx.take()) {
                                    if let Err(e) = video_source.start(current_fps, current_bitrate, vtx) {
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
                        if input_cid == Some(cid) {
                            input_cid = None;
                            // Peer can no longer send key/button releases: don't leave inputs held.
                            injector.release_all();
                        }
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
            Some(ev) = udp_rx.recv() => match ev {
                UdpEvent::Packet(pkt) => {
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
                UdpEvent::TurnResponse { local_addr, msg } => {
                    if let Some(c) = turns.iter_mut().find(|c| c.local_addr == local_addr) {
                        c.handle_response(&msg, Instant::now());
                    }
                }
            },
            _ = turn_tick.tick(), if !turns.is_empty() => {
                let now = Instant::now();
                for c in turns.iter_mut() {
                    c.tick(now).await;
                }
            }
            frame_opt = video_rx.recv(), if video_started => {
                let Some(frame) = frame_opt else {
                    let reason = video_source.failure().unwrap_or_else(|| "video source stopped".into());
                    break Err(format!("screen capture ended: {reason}"));
                };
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
                            let now = Instant::now();
                            for c in turns.iter_mut() {
                                c.add_peer(addr, now);
                                c.tick(now).await;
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

    // Release held keys/buttons first: a slow native stop may be cut short by the daemon's SIGKILL.
    injector.release_all();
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
            Some(UdpEvent::Packet(pkt)) = udp_rx.recv() => {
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

    fn test_alloc(server: SocketAddr, lifetime: u32) -> TurnAllocation {
        TurnAllocation {
            server_addr: server,
            relayed_addr: "203.0.113.9:50000".parse().unwrap(),
            username: "u".into(),
            realm: "r".into(),
            nonce: "n1".into(),
            password: "p".into(),
            lifetime_secs: lifetime,
        }
    }

    /// Drive a client against a fake TURN server; `serve` maps (request, attempt_no) -> optional reply.
    async fn drive(
        client: &mut TurnClient,
        server: &UdpSocket,
        until: impl Fn(&TurnClient) -> bool,
        mut serve: impl FnMut(&StunResponse, usize) -> Option<Vec<u8>>,
    ) -> usize {
        let mut seen = 0usize;
        let mut buf = [0u8; 2048];
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut client_buf = [0u8; 2048];
        while !until(client) {
            assert!(Instant::now() < deadline, "TURN client did not converge");
            client.tick(Instant::now()).await;
            if let Ok(Ok((n, from))) = tokio::time::timeout(Duration::from_millis(30), server.recv_from(&mut buf)).await {
                if let Some(req) = parse_stun_message(&buf[..n]) {
                    seen += 1;
                    if let Some(reply) = serve(&req, seen) {
                        server.send_to(&reply, from).await.unwrap();
                    }
                }
            }
            if let Ok(Ok((n, _))) = tokio::time::timeout(Duration::from_millis(5), client.sock.recv_from(&mut client_buf)).await {
                if let Some(msg) = parse_stun_message(&client_buf[..n]) {
                    client.handle_response(&msg, Instant::now());
                }
            }
        }
        seen
    }

    async fn turn_pair() -> (UdpSocket, TurnClient) {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let csock = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let local = csock.local_addr().unwrap();
        let client = TurnClient::new(csock, local, test_alloc(server.local_addr().unwrap(), 600), Instant::now());
        (server, client)
    }

    #[tokio::test]
    async fn turn_permission_retransmits_and_is_granted_only_after_success() {
        use crate::ice::{build_test_response, TURN_CREATE_PERMISSION_REQUEST};
        let (server, mut client) = turn_pair().await;
        let peer: SocketAddr = "198.51.100.7:40000".parse().unwrap();
        client.add_peer(peer, Instant::now());
        // Drop the first request (lost datagram); answer the retransmission.
        let seen = drive(&mut client, &server, |c| c.is_granted(peer, Instant::now()), |req, n| {
            assert_eq!(req.msg_type, TURN_CREATE_PERMISSION_REQUEST);
            assert_eq!(req.peer_addr, Some(peer));
            (n >= 2).then(|| build_test_response(TURN_CREATE_PERMISSION_RESPONSE, req.tx_id, None, None, None))
        })
        .await;
        assert!(seen >= 2, "request must be retransmitted after loss");
        // Renewal is scheduled ~4 minutes out, not immediately.
        let entry = client.perms.get(&peer).unwrap();
        assert!(entry.renew_at > Instant::now() + Duration::from_secs(200));
    }

    #[tokio::test]
    async fn turn_stale_nonce_is_adopted_and_permission_retried() {
        use crate::ice::build_test_response;
        let (server, mut client) = turn_pair().await;
        let peer: SocketAddr = "198.51.100.8:40001".parse().unwrap();
        client.add_peer(peer, Instant::now());
        drive(&mut client, &server, |c| c.is_granted(peer, Instant::now()), |req, n| {
            Some(if n == 1 {
                build_test_response(TURN_CREATE_PERMISSION_ERROR, req.tx_id, None, Some(438), Some("n2"))
            } else {
                build_test_response(TURN_CREATE_PERMISSION_RESPONSE, req.tx_id, None, None, None)
            })
        })
        .await;
        assert_eq!(client.alloc.nonce, "n2");
    }

    #[tokio::test]
    async fn turn_allocation_refresh_uses_granted_lifetime() {
        use crate::ice::{build_test_response, TURN_REFRESH_REQUEST};
        let (server, mut client) = turn_pair().await;
        client.refresh_at = Instant::now(); // due now
        drive(&mut client, &server, |c| c.refresh_at > Instant::now() + Duration::from_secs(10), |req, _| {
            assert_eq!(req.msg_type, TURN_REFRESH_REQUEST);
            Some(build_test_response(TURN_REFRESH_RESPONSE, req.tx_id, Some(120), None, None))
        })
        .await;
        assert_eq!(client.alloc.lifetime_secs, 120);
        let until = client.refresh_at.duration_since(Instant::now());
        assert!(until > Duration::from_secs(50) && until <= Duration::from_secs(60), "{until:?}");
    }

    #[tokio::test]
    async fn full_webrtc_loopback_video_motion_input_and_pli() {
        let (srv_cmd_tx, mut srv_cmd_rx) = mpsc::channel::<StdinCmd>(32);
        let (cli_cmd_tx, mut cli_cmd_rx) = mpsc::channel::<StdinCmd>(32);
        let (srv_evt_tx, mut srv_evt_rx) = mpsc::unbounded_channel::<StdoutEvt>();
        let (cli_evt_tx, mut cli_evt_rx) = mpsc::unbounded_channel::<StdoutEvt>();

        let injector = MockInputInjector::new();
        let injector_check = injector.clone();
        // Keyframes only at start and on request, so a 2nd keyframe proves the PLI reached the source.
        let source = MockVideoSource::new_on_demand(160, 128);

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
        let mut kf_before_request = 0u64;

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
                        if vf >= 3 && !sent_pli {
                            sent_pli = true;
                            kf_before_request = kf;
                            let _ = cli_cmd_tx.send(StdinCmd::RequestKeyframe).await;
                        }
                        if sent_pli && vf >= 4 && kf >= 2 && got_pong {
                            break;
                        }
                    }
                    StdoutEvt::Error { message } => panic!("client error: {message}"),
                    _ => {}
                },
            }
        }

        assert_eq!(kf_before_request, 1, "only the initial IDR may exist before the keyframe request");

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
