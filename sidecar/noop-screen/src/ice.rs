//! RFC 5389 STUN Binding + RFC 5766 TURN UDP client helpers for str0m Sans-IO sockets.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use hmac::{Hmac, Mac};
use md5::{Digest as Md5Digest, Md5};
use sha1::Sha1;

use crate::protocol::IceServer;

pub const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
pub const STUN_BINDING_REQUEST: u16 = 0x0001;
pub const STUN_BINDING_RESPONSE: u16 = 0x0101;
pub const TURN_ALLOCATE_REQUEST: u16 = 0x0003;
pub const TURN_ALLOCATE_RESPONSE: u16 = 0x0103;
pub const TURN_ALLOCATE_ERROR: u16 = 0x0113;
pub const TURN_REFRESH_REQUEST: u16 = 0x0004;
pub const TURN_REFRESH_RESPONSE: u16 = 0x0104;
pub const TURN_REFRESH_ERROR: u16 = 0x0114;
pub const TURN_CREATE_PERMISSION_REQUEST: u16 = 0x0008;
pub const TURN_CREATE_PERMISSION_RESPONSE: u16 = 0x0108;
pub const TURN_CREATE_PERMISSION_ERROR: u16 = 0x0118;
pub const TURN_SEND_INDICATION: u16 = 0x0016;
pub const TURN_DATA_INDICATION: u16 = 0x0017;

pub const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
pub const ATTR_USERNAME: u16 = 0x0006;
pub const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
pub const ATTR_ERROR_CODE: u16 = 0x0009;
pub const ATTR_LIFETIME: u16 = 0x000D;
pub const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
pub const ATTR_DATA: u16 = 0x0013;
pub const ATTR_REALM: u16 = 0x0014;
pub const ATTR_NONCE: u16 = 0x0015;
pub const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
pub const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
pub const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

/// Detect the active outbound local IPv4 address (no packets leave the host on `connect`).
pub fn discover_local_ipv4() -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_unspecified() && !ip.is_loopback() => Some(ip),
        _ => None,
    }
}

/// Check whether a raw UDP datagram looks like a STUN/TURN control message (RFC 5389).
pub fn is_stun_packet(buf: &[u8]) -> bool {
    buf.len() >= 20
        && (buf[0] & 0xC0) == 0
        && u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]) == STUN_MAGIC_COOKIE
}

/// Parse a `stun:` / `stuns:` / `turn:` / `turns:` URL into `(scheme, host, port)`.
pub fn parse_ice_url(url: &str) -> Option<(String, String, u16)> {
    let (scheme, rest) = url.split_once(':')?;
    let scheme_l = scheme.to_ascii_lowercase();
    if !matches!(scheme_l.as_str(), "stun" | "stuns" | "turn" | "turns") {
        return None;
    }
    let host_port = rest.split('?').next()?.trim();
    let default_port = if scheme_l == "stuns" || scheme_l == "turns" { 5349 } else { 3478 };
    if let Some(after_bracket) = host_port.strip_prefix('[') {
        let (host, tail) = after_bracket.split_once(']')?;
        let port = tail.strip_prefix(':').and_then(|p| p.parse().ok()).unwrap_or(default_port);
        return Some((scheme_l, host.to_string(), port));
    }
    if let Some((host, port_s)) = host_port.rsplit_once(':') {
        let port = port_s.parse().ok().unwrap_or(default_port);
        return Some((scheme_l, host.to_string(), port));
    }
    Some((scheme_l, host_port.to_string(), default_port))
}

/// Collect unique STUN UDP endpoints from `ice_servers`.
pub fn extract_stun_endpoints(servers: &[IceServer]) -> Vec<SocketAddr> {
    use std::net::ToSocketAddrs;
    let mut out = Vec::new();
    for srv in servers {
        for u in &srv.urls {
            let Some((scheme, host, port)) = parse_ice_url(u) else { continue };
            if scheme != "stun" {
                continue;
            }
            if let Ok(addrs) = (host.as_str(), port).to_socket_addrs() {
                for a in addrs {
                    if a.is_ipv4() && !out.contains(&a) {
                        out.push(a);
                        break;
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct TurnEndpoint {
    pub addr: SocketAddr,
    pub username: String,
    pub credential: String,
}

/// Collect unique TURN UDP endpoints with credentials from `ice_servers`.
pub fn extract_turn_endpoints(servers: &[IceServer]) -> Vec<TurnEndpoint> {
    use std::net::ToSocketAddrs;
    let mut out = Vec::new();
    for srv in servers {
        let (Some(username), Some(credential)) = (srv.username.clone(), srv.credential.clone()) else {
            continue;
        };
        for u in &srv.urls {
            let Some((scheme, host, port)) = parse_ice_url(u) else { continue };
            if scheme != "turn" {
                continue;
            }
            if u.to_ascii_lowercase().contains("transport=tcp") {
                continue;
            }
            if let Ok(addrs) = (host.as_str(), port).to_socket_addrs() {
                for a in addrs {
                    if a.is_ipv4() {
                        out.push(TurnEndpoint {
                            addr: a,
                            username: username.clone(),
                            credential: credential.clone(),
                        });
                        break;
                    }
                }
            }
        }
    }
    out
}

pub fn build_stun_binding_request(tx_id: [u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(20);
    buf.extend_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    buf
}

fn push_attr(buf: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(value.len() as u16).to_be_bytes());
    buf.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    buf.resize(buf.len() + pad, 0);
}

fn finalize_stun_len(buf: &mut [u8]) {
    let body_len = (buf.len() - 20) as u16;
    buf[2..4].copy_from_slice(&body_len.to_be_bytes());
}

fn encode_xor_addr(addr: SocketAddr, tx_id: &[u8; 12]) -> Vec<u8> {
    match addr {
        SocketAddr::V4(v4) => {
            let mut v = Vec::with_capacity(8);
            v.push(0);
            v.push(0x01); // IPv4
            let xport = v4.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            v.extend_from_slice(&xport.to_be_bytes());
            let ip_bytes = v4.ip().octets();
            let cookie = STUN_MAGIC_COOKIE.to_be_bytes();
            for i in 0..4 {
                v.push(ip_bytes[i] ^ cookie[i]);
            }
            v
        }
        SocketAddr::V6(v6) => {
            let mut v = Vec::with_capacity(20);
            v.push(0);
            v.push(0x02); // IPv6
            let xport = v6.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            v.extend_from_slice(&xport.to_be_bytes());
            let mut mask = [0u8; 16];
            mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..].copy_from_slice(tx_id);
            let ip_bytes = v6.ip().octets();
            for i in 0..16 {
                v.push(ip_bytes[i] ^ mask[i]);
            }
            v
        }
    }
}

fn decode_xor_addr(val: &[u8], tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    if family == 0x01 && val.len() >= 8 {
        let cookie = STUN_MAGIC_COOKIE.to_be_bytes();
        let ip = Ipv4Addr::new(
            val[4] ^ cookie[0],
            val[5] ^ cookie[1],
            val[6] ^ cookie[2],
            val[7] ^ cookie[3],
        );
        Some(SocketAddr::new(IpAddr::V4(ip), port))
    } else if family == 0x02 && val.len() >= 20 {
        let mut mask = [0u8; 16];
        mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        mask[4..].copy_from_slice(tx_id);
        let mut octets = [0u8; 16];
        for i in 0..16 {
            octets[i] = val[4 + i] ^ mask[i];
        }
        Some(SocketAddr::new(IpAddr::V6(std::net::Ipv6Addr::from(octets)), port))
    } else {
        None
    }
}

fn decode_mapped_addr(val: &[u8]) -> Option<SocketAddr> {
    if val.len() < 8 || val[1] != 0x01 {
        return None;
    }
    let port = u16::from_be_bytes([val[2], val[3]]);
    let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
    Some(SocketAddr::new(IpAddr::V4(ip), port))
}

#[derive(Debug, Clone, Default)]
pub struct StunResponse {
    pub msg_type: u16,
    pub tx_id: [u8; 12],
    pub mapped_addr: Option<SocketAddr>,
    pub relayed_addr: Option<SocketAddr>,
    pub peer_addr: Option<SocketAddr>,
    pub realm: Option<String>,
    pub nonce: Option<String>,
    pub error_code: Option<u16>,
    pub lifetime: Option<u32>,
    pub data: Option<Vec<u8>>,
}

pub fn parse_stun_message(buf: &[u8]) -> Option<StunResponse> {
    if !is_stun_packet(buf) {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if buf.len() < 20 + msg_len {
        return None;
    }
    let mut tx_id = [0u8; 12];
    tx_id.copy_from_slice(&buf[8..20]);

    let mut resp = StunResponse {
        msg_type,
        tx_id,
        ..Default::default()
    };

    let mut pos = 20;
    let end = 20 + msg_len;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        let attr_len = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
        pos += 4;
        if pos + attr_len > end {
            break;
        }
        let val = &buf[pos..pos + attr_len];
        match attr_type {
            ATTR_XOR_MAPPED_ADDRESS => resp.mapped_addr = decode_xor_addr(val, &tx_id),
            ATTR_MAPPED_ADDRESS => {
                if resp.mapped_addr.is_none() {
                    resp.mapped_addr = decode_mapped_addr(val);
                }
            }
            ATTR_XOR_RELAYED_ADDRESS => resp.relayed_addr = decode_xor_addr(val, &tx_id),
            ATTR_XOR_PEER_ADDRESS => resp.peer_addr = decode_xor_addr(val, &tx_id),
            ATTR_REALM => resp.realm = std::str::from_utf8(val).ok().map(String::from),
            ATTR_NONCE => resp.nonce = std::str::from_utf8(val).ok().map(String::from),
            ATTR_DATA => resp.data = Some(val.to_vec()),
            ATTR_LIFETIME if val.len() >= 4 => {
                resp.lifetime = Some(u32::from_be_bytes([val[0], val[1], val[2], val[3]]));
            }
            ATTR_ERROR_CODE if val.len() >= 4 => {
                let class = (val[2] & 0x07) as u16;
                let number = val[3] as u16;
                resp.error_code = Some(class * 100 + number);
            }
            _ => {}
        }
        let pad = (4 - (attr_len % 4)) % 4;
        pos += attr_len + pad;
    }
    Some(resp)
}

/// Compute RFC 5389 long-term credential key: `MD5(username ":" realm ":" password)`.
pub fn turn_long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let mut hasher = Md5::new();
    hasher.update(username.as_bytes());
    hasher.update(b":");
    hasher.update(realm.as_bytes());
    hasher.update(b":");
    hasher.update(password.as_bytes());
    hasher.finalize().into()
}

/// Verify/generate coturn TURN REST HMAC-SHA1 credential.
#[allow(dead_code)]
pub fn turn_rest_credential(secret: &str, username: &str) -> String {
    type HmacSha1 = Hmac<Sha1>;
    let mut mac = HmacSha1::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(username.as_bytes());
    B64.encode(mac.finalize().into_bytes())
}

fn append_message_integrity(buf: &mut Vec<u8>, key: &[u8]) {
    type HmacSha1 = Hmac<Sha1>;
    // STUN length header must include the 24-byte MESSAGE-INTEGRITY attribute itself before signing.
    let len_with_mi = (buf.len() - 20 + 24) as u16;
    buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
    let mut mac = HmacSha1::new_from_slice(key).expect("hmac key");
    mac.update(buf);
    let sig = mac.finalize().into_bytes();
    push_attr(buf, ATTR_MESSAGE_INTEGRITY, &sig);
    finalize_stun_len(buf);
}

pub fn build_turn_allocate_unauth(tx_id: [u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(32);
    buf.extend_from_slice(&TURN_ALLOCATE_REQUEST.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    push_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]); // UDP
    finalize_stun_len(&mut buf);
    buf
}

pub fn build_turn_allocate_auth(
    tx_id: [u8; 12],
    username: &str,
    realm: &str,
    nonce: &str,
    password: &str,
    lifetime_secs: u32,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(160);
    buf.extend_from_slice(&TURN_ALLOCATE_REQUEST.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    push_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]); // UDP
    push_attr(&mut buf, ATTR_LIFETIME, &lifetime_secs.to_be_bytes());
    push_attr(&mut buf, ATTR_USERNAME, username.as_bytes());
    push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    let key = turn_long_term_key(username, realm, password);
    append_message_integrity(&mut buf, &key);
    buf
}

/// Authenticated TURN Refresh request (`lifetime_secs == 0` releases the allocation).
pub fn build_turn_refresh(
    tx_id: [u8; 12],
    username: &str,
    realm: &str,
    nonce: &str,
    password: &str,
    lifetime_secs: u32,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    buf.extend_from_slice(&TURN_REFRESH_REQUEST.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    push_attr(&mut buf, ATTR_LIFETIME, &lifetime_secs.to_be_bytes());
    push_attr(&mut buf, ATTR_USERNAME, username.as_bytes());
    push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    let key = turn_long_term_key(username, realm, password);
    append_message_integrity(&mut buf, &key);
    buf
}

/// Test helper: build a minimal TURN server response (optionally with LIFETIME, ERROR-CODE, NONCE).
#[cfg(test)]
pub fn build_test_response(msg_type: u16, tx_id: [u8; 12], lifetime: Option<u32>, error: Option<u16>, nonce: Option<&str>) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    if let Some(l) = lifetime {
        push_attr(&mut buf, ATTR_LIFETIME, &l.to_be_bytes());
    }
    if let Some(code) = error {
        push_attr(&mut buf, ATTR_ERROR_CODE, &[0, 0, (code / 100) as u8, (code % 100) as u8]);
    }
    if let Some(n) = nonce {
        push_attr(&mut buf, ATTR_NONCE, n.as_bytes());
    }
    finalize_stun_len(&mut buf);
    buf
}

pub fn build_turn_create_permission(
    tx_id: [u8; 12],
    peer: SocketAddr,
    username: &str,
    realm: &str,
    nonce: &str,
    password: &str,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(160);
    buf.extend_from_slice(&TURN_CREATE_PERMISSION_REQUEST.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    let xpeer = encode_xor_addr(peer, &tx_id);
    push_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer);
    push_attr(&mut buf, ATTR_USERNAME, username.as_bytes());
    push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    let key = turn_long_term_key(username, realm, password);
    append_message_integrity(&mut buf, &key);
    buf
}

pub fn build_turn_send_indication(tx_id: [u8; 12], peer: SocketAddr, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(48 + payload.len());
    buf.extend_from_slice(&TURN_SEND_INDICATION.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tx_id);
    let xpeer = encode_xor_addr(peer, &tx_id);
    push_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer);
    push_attr(&mut buf, ATTR_DATA, payload);
    finalize_stun_len(&mut buf);
    buf
}

/// Active TURN allocation state associated with a UDP socket.
#[derive(Debug, Clone)]
pub struct TurnAllocation {
    pub server_addr: SocketAddr,
    pub relayed_addr: SocketAddr,
    pub username: String,
    pub realm: String,
    pub nonce: String,
    pub password: String,
    /// Allocation lifetime granted by the server (seconds).
    pub lifetime_secs: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stun_binding_and_xor_mapped_roundtrip() {
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = build_stun_binding_request(tx);
        assert!(is_stun_packet(&req));
        assert_eq!(req.len(), 20);

        let expected: SocketAddr = "203.0.113.42:54321".parse().unwrap();
        let mut resp = Vec::new();
        resp.extend_from_slice(&STUN_BINDING_RESPONSE.to_be_bytes());
        resp.extend_from_slice(&0u16.to_be_bytes());
        resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp.extend_from_slice(&tx);
        push_attr(&mut resp, ATTR_XOR_MAPPED_ADDRESS, &encode_xor_addr(expected, &tx));
        finalize_stun_len(&mut resp);

        let parsed = parse_stun_message(&resp).unwrap();
        assert_eq!(parsed.msg_type, STUN_BINDING_RESPONSE);
        assert_eq!(parsed.tx_id, tx);
        assert_eq!(parsed.mapped_addr, Some(expected));
    }

    #[test]
    fn turn_send_and_data_indication_roundtrip() {
        let tx = [9u8; 12];
        let peer: SocketAddr = "198.51.100.7:40000".parse().unwrap();
        let payload = b"hello-webrtc-rtp";
        let send_pkt = build_turn_send_indication(tx, peer, payload);
        let parsed = parse_stun_message(&send_pkt).unwrap();
        assert_eq!(parsed.msg_type, TURN_SEND_INDICATION);
        assert_eq!(parsed.peer_addr, Some(peer));
        assert_eq!(parsed.data.as_deref(), Some(payload.as_slice()));
    }

    #[test]
    fn turn_refresh_roundtrip_and_lifetime_parse() {
        let tx = [5u8; 12];
        let pkt = build_turn_refresh(tx, "u", "realm", "nonce", "pw", 600);
        let parsed = parse_stun_message(&pkt).unwrap();
        assert_eq!(parsed.msg_type, TURN_REFRESH_REQUEST);
        assert_eq!(parsed.lifetime, Some(600));
        let resp = build_test_response(TURN_REFRESH_RESPONSE, tx, Some(300), None, None);
        assert_eq!(parse_stun_message(&resp).unwrap().lifetime, Some(300));
    }

    #[test]
    fn turn_auth_allocate_contains_message_integrity() {
        let tx = [42u8; 12];
        let pkt = build_turn_allocate_auth(tx, "1700000000:noop", "noop.local", "abc123", "secret", 600);
        assert!(is_stun_packet(&pkt));
        let len = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
        assert_eq!(pkt.len(), 20 + len);
        // Last attribute is MESSAGE-INTEGRITY (0x0008, length 20)
        assert_eq!(u16::from_be_bytes([pkt[pkt.len() - 24], pkt[pkt.len() - 23]]), ATTR_MESSAGE_INTEGRITY);
        assert_eq!(u16::from_be_bytes([pkt[pkt.len() - 22], pkt[pkt.len() - 21]]), 20);
    }

    #[test]
    fn ice_url_parsing_handles_ipv4_ipv6_and_ports() {
        assert_eq!(
            parse_ice_url("stun:stun.cloudflare.com:3478"),
            Some(("stun".into(), "stun.cloudflare.com".into(), 3478))
        );
        assert_eq!(
            parse_ice_url("turn:turn.example.com?transport=udp"),
            Some(("turn".into(), "turn.example.com".into(), 3478))
        );
        assert_eq!(
            parse_ice_url("turns:[2001:db8::1]:5349"),
            Some(("turns".into(), "2001:db8::1".into(), 5349))
        );
    }
}
