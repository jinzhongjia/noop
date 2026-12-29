// Remote control signaling relay (Worker side).
// The Worker + Durable Object ONLY exchanges WebRTC signaling frames (rtc.offer / rtc.answer / rtc.ice / rtc.close)
// and issues short-lived STUN/TURN credentials. Media (H.264) and input (motion/input DataChannels) NEVER transit the DO:
// binary frames and any non-signaling JSON message types are strictly rejected.
//
//   machine ──(always on, hibernating)── /api/screen/host        tag sh:<host>   Worker → machine: {"type":"open",id,ice_servers,fps,bitrate_kbps}
//   owner   ── POST /api/screen/ticket {host[,totp][,fps][,bitrate_kbps]} → one-time ticket + short-lived ice_servers
//   owner   ── WS /api/screen?ticket=…                           tags so, ss:<id>  text-only JSON rtc.* signaling
//   machine ── WS /api/screen/pipe?id=<id>                       tags sp, ss:<id>  text-only JSON rtc.* signaling
//
// Budget (cloud/src/budget.ts): nothing is persisted for signaling or tickets. An idle machine socket is answered by
// the DO auto "ping"/"pong" without waking the object. Each session sends only a handful of JSON signaling frames.

import { HOST_NAME, SESSION_ID, randomHex, type Sock, type Sockets } from "./term";

export { HOST_NAME as SCREEN_HOST_NAME, SESSION_ID as SCREEN_SESSION_ID, randomHex, type Sock, type Sockets };

export const SCREEN_TICKET_TTL_MS = 60_000;
/** After a correct 2FA code the same login may open remote screen sessions without re-entering it for this long. */
export const SCREEN_GRACE_MS = 12 * 3600_000;
export const MAX_SCREEN_SESSIONS = 2;
/** Signaling JSON frame cap (SDP + ICE candidates fit comfortably under 128 KiB). */
export const MAX_SIGNAL_FRAME = 128 * 1024;
const MAX_SDP_LEN = 96 * 1024;
const MAX_CANDIDATE_LEN = 4096;
const MAX_REASON_LEN = 200;

export const DEFAULT_STUN_URLS = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302",
];

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ScreenParams {
  fps: number;
  bitrate_kbps: number;
}

export interface ScreenEnv {
  HUB_STUN_URLS?: string;
  HUB_TURN_URLS?: string;
  HUB_TURN_SECRET?: string;
  HUB_TURN_USERNAME?: string;
  HUB_TURN_CREDENTIAL?: string;
  HUB_CF_TURN_TOKEN_ID?: string;
  HUB_CF_TURN_API_TOKEN?: string;
  HUB_TURN_TTL?: string;
}

const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
};

export function clampScreenParams(input?: { fps?: unknown; bitrate_kbps?: unknown } | null): ScreenParams {
  return {
    fps: clampInt(input?.fps, 5, 120, 60),
    bitrate_kbps: clampInt(input?.bitrate_kbps, 250, 30_000, 8_000),
  };
}

/** Pending screen tickets live in memory only: 0 SQLite rows written. Single-use, 60s TTL, bound to owner session. */
export class ScreenTickets {
  private m = new Map<string, {
    session: string;
    host: string;
    ua: string;
    exp: number;
    fps: number;
    bitrate_kbps: number;
    iceServers: IceServer[];
  }>();

  issue(
    session: string,
    host: string,
    ua: string,
    params: ScreenParams,
    iceServers: IceServer[],
    now = Date.now(),
  ): string {
    for (const [k, v] of this.m) if (v.exp <= now) this.m.delete(k);
    const t = randomHex(32);
    this.m.set(t, {
      session,
      host,
      ua,
      exp: now + SCREEN_TICKET_TTL_MS,
      fps: params.fps,
      bitrate_kbps: params.bitrate_kbps,
      iceServers,
    });
    return t;
  }

  redeem(
    ticket: string,
    session: string,
    now = Date.now(),
  ): { host: string; ua: string; fps: number; bitrate_kbps: number; iceServers: IceServer[] } | null {
    const t = this.m.get(ticket);
    this.m.delete(ticket);
    if (!t || t.exp <= now || t.session !== session) return null;
    return {
      host: t.host,
      ua: t.ua,
      fps: t.fps,
      bitrate_kbps: t.bitrate_kbps,
      iceServers: t.iceServers,
    };
  }
}

export const screenHostSockets = (s: Sockets, host: string) =>
  s.byTag(`sh:${host}`).filter((w) => w.readyState === undefined || w.readyState === 1);

export const screenSessionTag = (id: string) => `ss:${id}`;

export const openScreenSessions = (s: Sockets) =>
  s.byTag("so").filter((w) => w.readyState === undefined || w.readyState === 1).length;

/** Strictly forward ONLY WebRTC signaling JSON frames (`rtc.offer` / `rtc.answer` / `rtc.ice` / `rtc.close`).
 *  Binary frames (media or mouse/keyboard) and all other JSON types are unconditionally rejected. */
export function forwardScreen(s: Sockets, ws: Sock, data: string | ArrayBuffer): boolean {
  if (typeof data !== "string") return false;
  if (data.length === 0 || data.length > MAX_SIGNAL_FRAME) return false;
  const tags = s.tagsOf(ws);
  const tag = tags.find((t) => t.startsWith("ss:"));
  if (!tag) return false;
  const fromOwner = tags.includes("so");
  const fromMachine = tags.includes("sp");
  if (!fromOwner && !fromMachine) return false;

  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    msg = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  let out: string;
  let closeAfter = false;
  switch (msg.type) {
    case "rtc.offer":
      // Only the machine sidecar (SendOnly offerer) sends offers.
      if (!fromMachine) return false;
      if (typeof msg.sdp !== "string" || msg.sdp.length === 0 || msg.sdp.length > MAX_SDP_LEN) return false;
      out = JSON.stringify({ type: "rtc.offer", sdp: msg.sdp });
      break;
    case "rtc.answer":
      // Only the owner client (answerer) sends answers.
      if (!fromOwner) return false;
      if (typeof msg.sdp !== "string" || msg.sdp.length === 0 || msg.sdp.length > MAX_SDP_LEN) return false;
      out = JSON.stringify({ type: "rtc.answer", sdp: msg.sdp });
      break;
    case "rtc.ice": {
      if (typeof msg.candidate !== "string" || msg.candidate.length > MAX_CANDIDATE_LEN) return false;
      const payload: Record<string, unknown> = { type: "rtc.ice", candidate: msg.candidate };
      if (typeof msg.sdpMid === "string" && msg.sdpMid.length <= 64) payload.sdpMid = msg.sdpMid;
      if (typeof msg.sdpMLineIndex === "number" && Number.isInteger(msg.sdpMLineIndex) && msg.sdpMLineIndex >= 0 && msg.sdpMLineIndex <= 32) {
        payload.sdpMLineIndex = msg.sdpMLineIndex;
      }
      out = JSON.stringify(payload);
      break;
    }
    case "rtc.close": {
      const payload: Record<string, unknown> = { type: "rtc.close" };
      if (typeof msg.reason === "string" && msg.reason.length > 0) {
        payload.reason = msg.reason.slice(0, MAX_REASON_LEN);
      }
      out = JSON.stringify(payload);
      closeAfter = true;
      break;
    }
    default:
      return false;
  }

  const want = fromOwner ? "sp" : "so";
  for (const peer of s.byTag(tag)) {
    if (peer !== ws && s.tagsOf(peer).includes(want)) {
      try { peer.send(out); } catch {}
      if (closeAfter) {
        try { peer.close(1000, "screen closed"); } catch {}
      }
    }
  }
  if (closeAfter) {
    try { ws.close(1000, "screen closed"); } catch {}
  }
  return true;
}

/** One side of a signaling session closed: tear down its peer socket immediately. */
export function closeScreenPeers(s: Sockets, ws: Sock, reason = "screen closed") {
  const tag = s.tagsOf(ws).find((t) => t.startsWith("ss:"));
  if (!tag) return;
  for (const peer of s.byTag(tag)) {
    if (peer !== ws) {
      try { peer.close(1000, reason); } catch {}
    }
  }
}

const parseUrls = (raw?: string): string[] =>
  (raw ?? "")
    .split(/[\s,]+/)
    .map((u) => u.trim())
    .filter((u) => /^(stuns?|turns?):/i.test(u));

const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};

/** Compute RFC 5389 / coturn TURN REST HMAC-SHA1 credential using Web Crypto. */
export async function turnRestCredential(secret: string, username: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(username));
  return bytesToBase64(new Uint8Array(sig));
}

/** Build STUN + short-lived TURN ICE server configuration for a single session.
 *  Priority: custom STUN (or default Cloudflare/Google STUN) + Cloudflare Calls TURN + coturn HMAC-SHA1 TURN + static TURN. */
export async function buildIceServers(
  env: ScreenEnv,
  sessionId: string,
  fetchFn: typeof fetch = fetch,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<IceServer[]> {
  const servers: IceServer[] = [];
  const stunUrls = parseUrls(env.HUB_STUN_URLS);
  servers.push({ urls: stunUrls.length ? stunUrls : DEFAULT_STUN_URLS });

  const ttl = clampInt(env.HUB_TURN_TTL, 60, 86_400, 3600);

  // 1. Cloudflare Calls short-lived TURN credentials (recommended on Cloudflare deployments).
  const cfTokenId = env.HUB_CF_TURN_TOKEN_ID?.trim();
  const cfApiToken = env.HUB_CF_TURN_API_TOKEN?.trim();
  if (cfTokenId && cfApiToken) {
    try {
      const r = await fetchFn(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfTokenId)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${cfApiToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ttl }),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (r.ok) {
        const body = (await r.json()) as { iceServers?: IceServer | IceServer[] };
        const list = Array.isArray(body?.iceServers)
          ? body.iceServers
          : body?.iceServers
            ? [body.iceServers]
            : [];
        for (const s of list) {
          if (s && s.urls && (typeof s.urls === "string" || Array.isArray(s.urls))) {
            servers.push({
              urls: s.urls,
              ...(typeof s.username === "string" ? { username: s.username } : {}),
              ...(typeof s.credential === "string" ? { credential: s.credential } : {}),
            });
          }
        }
      } else {
        console.error(`screen: Cloudflare TURN API returned HTTP ${r.status}`);
      }
    } catch (err) {
      console.error(`screen: Cloudflare TURN credential fetch failed: ${err}`);
    }
  }

  // 2. Self-hosted coturn / TURN REST API (shared secret, time-limited HMAC-SHA1 credential).
  const turnUrls = parseUrls(env.HUB_TURN_URLS);
  const turnSecret = env.HUB_TURN_SECRET?.trim();
  if (turnUrls.length && turnSecret) {
    const tag = (sessionId || randomHex(4)).replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "noop";
    const username = `${nowSec + ttl}:noop-${tag}`;
    const credential = await turnRestCredential(turnSecret, username);
    servers.push({ urls: turnUrls, username, credential });
  } else if (turnUrls.length && env.HUB_TURN_USERNAME && env.HUB_TURN_CREDENTIAL) {
    // 3. Static username/credential fallback.
    servers.push({
      urls: turnUrls,
      username: env.HUB_TURN_USERNAME,
      credential: env.HUB_TURN_CREDENTIAL,
    });
  }

  return servers;
}
