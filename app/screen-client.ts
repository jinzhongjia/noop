// Owner-side WebRTC remote screen signaling controller (pure TS, no "nsh" imports).
// Exchanges ONLY rtc.offer / rtc.answer / rtc.ice / rtc.close over `/api/screen`.
// Video (H.264) and DataChannels (`motion` binary, `input` JSON) are handled directly by the
// WebRTC peer (browser RTCPeerConnection inside standalone page / native WebView, or probe client in E2E tests).

import type { IceServer, ScreenStats, SignalingMessage } from "./screen-protocol";

export type ScreenSocket = {
  readyState: number;
  onopen: ((e?: unknown) => void) | null;
  onmessage: ((m: { data: unknown }) => void) | null;
  onclose: ((e?: unknown) => void) | null;
  onerror?: ((e?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

/** Abstract WebRTC peer bridge driven by `ScreenSession`. */
export interface ScreenPeerBridge {
  setIceServers(servers: IceServer[]): void;
  handleOffer(sdp: string): void;
  handleIce(candidate: string, sdpMid?: string, sdpMLineIndex?: number): void;
  setQuality(fps: number, bitrateKbps: number): void;
  sendClipboard(text: string): void;
  requestKeyframe(): void;
  close(): void;
}

type Api = (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;

export type ScreenState = "idle" | "connecting" | "connected" | "disconnected" | "closed";

const TICKET_MS = 15_000;
const READY_MS = 16_000;

export class ScreenSession {
  state: ScreenState = "idle";
  error = "";
  code = "";
  iceServers: IceServer[] = [];
  stats: ScreenStats = { fps: 0, bitrateKbps: 0, rttMs: 0, iceType: "unknown" };
  fps = 60;
  bitrateKbps = 8000;

  private ws: ScreenSocket | null = null;
  private peer: ScreenPeerBridge | null = null;
  private closing = false;
  /** Bumped by every start() and by close(); an async step of an older attempt compares it and gives up. */
  private gen = 0;
  private gotOffer = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private ping: ReturnType<typeof setInterval> | undefined;
  private pendingOffer: string | null = null;
  private pendingIce: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }[] = [];

  constructor(
    private o: {
      api: Api;
      wsBase: string;
      token: string;
      open: (url: string) => ScreenSocket;
      changed: () => void;
    },
  ) {}

  attachPeer(peer: ScreenPeerBridge) {
    this.peer = peer;
    if (this.iceServers.length) peer.setIceServers(this.iceServers);
    if (this.pendingOffer) {
      const sdp = this.pendingOffer;
      this.pendingOffer = null;
      peer.handleOffer(sdp);
    }
    if (this.pendingIce.length) {
      for (const c of this.pendingIce.splice(0)) {
        peer.handleIce(c.candidate, c.sdpMid, c.sdpMLineIndex);
      }
    }
  }

  private set(state: ScreenState, error = "", code = "") {
    this.state = state;
    this.error = error;
    this.code = code;
    this.o.changed();
  }

  async start(host: string, totp = "", opts: { fps?: number; bitrateKbps?: number } = {}): Promise<boolean> {
    if (this.state === "connecting" || this.state === "connected") return false;
    this.closing = false;
    const gen = ++this.gen;
    this.gotOffer = false;
    const prev = this.ws;
    this.ws = null;
    try { prev?.close(1000, "replaced"); } catch {}
    this.pendingOffer = null;
    this.pendingIce = [];
    this.fps = opts.fps ?? this.fps;
    this.bitrateKbps = opts.bitrateKbps ?? this.bitrateKbps;
    this.set("connecting");

    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([
      this.o.api("POST", "/api/screen/ticket", {
        host,
        ...(totp ? { totp } : {}),
        fps: this.fps,
        bitrate_kbps: this.bitrateKbps,
      }),
      new Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>((res) => {
        timer = setTimeout(
          () => res({ ok: false, status: 0, data: { error: "The remote screen request timed out", code: "timeout" } }),
          TICKET_MS,
        );
      }),
    ]);
    clearTimeout(timer);
    if (this.closing || gen !== this.gen) return false;
    const ticket = r.data.ticket;
    if (!r.ok || typeof ticket !== "string") {
      this.set("closed", String(r.data.error ?? `HTTP ${r.status}`), String(r.data.code ?? ""));
      return false;
    }

    const servers = Array.isArray(r.data.ice_servers) ? (r.data.ice_servers as IceServer[]) : [];
    this.iceServers = servers;
    this.peer?.setIceServers(servers);

    const url = `${this.o.wsBase.replace(/^http/i, "ws")}/api/screen?ticket=${encodeURIComponent(ticket)}&token=${encodeURIComponent(this.o.token)}`;
    const ws = (this.ws = this.o.open(url));

    this.timers.push(setTimeout(() => {
      if (gen === this.gen && this.state === "connecting" && !this.gotOffer) {
        this.fail("The machine did not answer");
      }
    }, READY_MS));

    ws.onmessage = (m) => {
      if (this.ws !== ws || typeof m.data !== "string") return;
      let d: any;
      try { d = JSON.parse(m.data); } catch { return; }
      if (d?.type === "ready") {
        this.ping = setInterval(() => { try { ws.send("ping"); } catch {} }, 60_000);
        return;
      }
      if (d?.type === "rtc.offer" && typeof d.sdp === "string") {
        this.gotOffer = true;
        if (this.peer) this.peer.handleOffer(d.sdp);
        else this.pendingOffer = d.sdp;
        return;
      }
      if (d?.type === "rtc.ice" && typeof d.candidate === "string") {
        const mid = typeof d.sdpMid === "string" ? d.sdpMid : undefined;
        const idx = typeof d.sdpMLineIndex === "number" ? d.sdpMLineIndex : undefined;
        if (this.peer) this.peer.handleIce(d.candidate, mid, idx);
        else this.pendingIce.push({ candidate: d.candidate, sdpMid: mid, sdpMLineIndex: idx });
        return;
      }
      if (d?.type === "rtc.close") {
        this.finish(typeof d.reason === "string" ? d.reason : "Remote closed");
      }
    };

    ws.onclose = () => {
      if (this.ws === ws && this.state !== "closed") {
        this.finish(this.state === "connecting" ? "Could not open remote screen" : "Disconnected");
      }
    };
    ws.onerror = () => {};
    return true;
  }

  /** Forward an outgoing WebRTC signaling frame (`rtc.answer` / `rtc.ice` / `rtc.close`) from the peer bridge. */
  sendSignal(msg: SignalingMessage) {
    if (!this.ws || this.ws.readyState !== 1) return;
    try { this.ws.send(JSON.stringify(msg)); } catch {}
    if (msg.type === "rtc.close") {
      this.finish(msg.reason ?? "Closed");
    }
  }

  /** Update WebRTC connection state reported by the peer bridge. */
  onPeerState(state: "connecting" | "connected" | "disconnected") {
    if (this.state === "closed") return;
    if (state === "connected") {
      this.timers.forEach(clearTimeout);
      this.timers = [];
    }
    this.set(state);
  }

  onPeerStats(stats: Partial<ScreenStats>) {
    this.stats = { ...this.stats, ...stats };
    this.o.changed();
  }

  setQuality(fps: number, bitrateKbps: number) {
    this.fps = fps;
    this.bitrateKbps = bitrateKbps;
    this.peer?.setQuality(fps, bitrateKbps);
    this.o.changed();
  }

  sendClipboard(text: string) {
    this.peer?.sendClipboard(text);
  }

  requestKeyframe() {
    this.peer?.requestKeyframe();
  }

  private fail(why: string) {
    try { this.ws?.close(1000, "gave up"); } catch {}
    this.finish(why);
  }

  private finish(why: string) {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    clearInterval(this.ping);
    this.ping = undefined;
    try { this.peer?.close(); } catch {}
    if (this.state !== "closed") this.set("closed", why);
  }

  close() {
    this.closing = true;
    this.gen++;
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify({ type: "rtc.close", reason: "closed" })); } catch {}
    }
    try { this.ws?.close(1000, "closed"); } catch {}
    this.finish("Closed");
  }
}
