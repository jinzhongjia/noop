// The owner's side of a remote terminal (cloud/src/term.ts has the protocol): ask for a one-time ticket, open the socket,
// feed the shell's bytes to a TermScreen and send keystrokes back. No UI here, so the tests drive it with a fake socket.
import { TermScreen, type Color } from "./term-screen";

/** The slice of WebSocket a terminal uses. */
export type TermSocket = {
  readyState: number;
  binaryType?: string;
  onopen: ((e?: unknown) => void) | null;
  onmessage: ((m: { data: unknown }) => void) | null;
  onclose: ((e?: unknown) => void) | null;
  onerror?: ((e?: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
};
type Api = (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;
/** Where a new shell should start (the machine checks it; anything it refuses opens in Home). */
export type TermTarget = { cwd?: string; task?: string; repo?: string };
export type TermState = "idle" | "connecting" | "live" | "closed";
/** How long the machine has to answer after the Worker asked it to open a shell (the Worker gives up after 15 s). */
const READY_MS = 16_000;
/** The Worker refuses frames over 64 KiB (and closes the terminal), so bigger input goes out in pieces. */
const CHUNK = 32 * 1024;
/** The ticket request must not hang the page in "connecting". */
const TICKET_MS = 15_000;
/** Output redraws at most this often (about 60 per second). */
const FRAME_MS = 16;
const enc = new TextEncoder();

export class TermSession {
  screen: TermScreen;
  state: TermState = "idle";
  /** Why it closed or failed to start, for the owner. `code` is the Worker's: "totp" asks for a fresh 2FA code. */
  error = ""; code = "";
  /** The folder the machine started the shell in, when a target was asked for; `fellBack`: it was not honoured and the shell is in Home. */
  dir = ""; fellBack = false;
  private ws: TermSocket | null = null;
  private closing = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private ping: ReturnType<typeof setInterval> | undefined;

  constructor(private o: { api: Api; wsBase: string; token: string; open: (url: string) => TermSocket; changed: () => void; /** The id of the shell to come back to (the machine keeps shells running after the page closes). */ term?: () => Promise<string> }, public cols = 80, public rows = 24) {
    this.screen = new TermScreen(cols, rows);
  }

  private set(state: TermState, error = "", code = "") { this.state = state; this.error = error; this.code = code; this.o.changed(); }

  /** `totp`: the authenticator's code, when the Worker asks for one. */
  async start(host: string, totp = "", target: TermTarget = {}): Promise<boolean> {
    if (this.state === "connecting" || this.state === "live") return false;
    this.closing = false;
    clearInterval(this.ping); this.ping = undefined;
    const previous = this.ws; // detach the last socket first: its late close event must not touch this attempt
    this.ws = null;
    try { previous?.close(1000, "replaced"); } catch {}
    this.screen.reset();
    this.dir = ""; this.fellBack = false;
    this.set("connecting");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([
      this.o.term
        ? this.o.term().then((term) => this.o.api("POST", "/api/term/ticket", { host, ...(totp ? { totp } : {}), ...(term ? { term } : {}), ...target }))
        : this.o.api("POST", "/api/term/ticket", { host, ...(totp ? { totp } : {}), ...target }),
      new Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>((res) => { timer = setTimeout(() => res({ ok: false, status: 0, data: { error: "The terminal request timed out", code: "timeout" } }), TICKET_MS); }),
    ]);
    clearTimeout(timer);
    const ticket = r.data.ticket;
    if (this.closing) return false; // the page was left while the ticket was on its way
    if (!r.ok || typeof ticket !== "string") { this.set("closed", String(r.data.error ?? `HTTP ${r.status}`), String(r.data.code ?? "")); return false; }
    const url = `${this.o.wsBase.replace(/^http/i, "ws")}/api/term?ticket=${encodeURIComponent(ticket)}&cols=${this.cols}&rows=${this.rows}&token=${encodeURIComponent(this.o.token)}`;
    const ws = this.ws = this.o.open(url);
    ws.binaryType = "arraybuffer";
    this.timers.push(setTimeout(() => { if (this.state === "connecting") this.fail("The machine did not answer"); }, READY_MS));
    ws.onmessage = (m) => {
      if (this.ws !== ws) return;
      if (typeof m.data === "string") {
        let d: any; try { d = JSON.parse(m.data); } catch { return; } // "pong"
        if (d?.type === "ready") {
          this.set("live");
          // the page may have been resized while connecting; the machine ignores resizes before its shell exists
          try { ws.send(JSON.stringify({ type: "resize", cols: this.cols, rows: this.rows })); } catch {}
          clearInterval(this.ping);
          this.ping = setInterval(() => { try { ws.send("ping"); } catch {} }, 60_000);
        }
        else if (d?.type === "cwd") { this.dir = String(d.dir ?? ""); this.fellBack = d.fellBack === true; this.o.changed(); }
        else if (d?.type === "exit") this.finish(d.error ? String(d.error) : `exit ${d.code ?? 0}`);
      } else if (m.data instanceof ArrayBuffer || ArrayBuffer.isView(m.data)) {
        const v = m.data as ArrayBufferView;
        this.screen.write(m.data instanceof ArrayBuffer ? new Uint8Array(m.data) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        this.paint();
      }
    };
    ws.onclose = () => { if (this.ws === ws && this.state !== "closed") this.finish(this.state === "connecting" ? "Could not open the terminal" : "Disconnected"); };
    ws.onerror = () => {};
    return true;
  }

  /** Redraw after output: the first change after a quiet moment at once (an echoed key), a burst at most every FRAME_MS. */
  private paint() {
    if (this.paintTimer) { this.dirty = true; return; }
    this.o.changed();
    this.paintTimer = setTimeout(() => { this.paintTimer = null; if (this.dirty) { this.dirty = false; this.paint(); } }, FRAME_MS);
  }
  private paintTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  /** End the shell for good (the machine kills it), unlike `close()`, which only detaches and leaves it running. */
  kill() { try { this.ws?.send(JSON.stringify({ type: "kill" })); } catch {} }

  private fail(why: string) { try { this.ws?.close(1000, "gave up"); } catch {} this.finish(why); }
  private finish(why: string) {
    this.timers.forEach(clearTimeout); this.timers = [];
    clearInterval(this.ping); this.ping = undefined;
    if (this.paintTimer) clearTimeout(this.paintTimer);
    this.paintTimer = null;
    if (this.state !== "closed") this.set("closed", why);
  }

  /** Keystrokes (`keyToBytes`) or pasted text. */
  input(text: string) {
    if (this.state !== "live" || !text) return;
    const b = enc.encode(text);
    try { for (let i = 0; i < b.length; i += CHUNK) this.ws?.send(b.subarray(i, i + CHUNK)); } catch {}
  }

  resize(cols: number, rows: number) {
    cols = Math.max(10, Math.min(500, Math.floor(cols))); rows = Math.max(3, Math.min(200, Math.floor(rows)));
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols; this.rows = rows;
    this.screen.resize(cols, rows);
    if (this.state === "live") try { this.ws?.send(JSON.stringify({ type: "resize", cols, rows })); } catch {}
    this.o.changed();
  }

  close() { this.closing = true; if (this.paintTimer) clearTimeout(this.paintTimer); this.paintTimer = null; try { this.ws?.close(1000, "closed"); } catch {} this.finish("Closed"); }
}

// xterm's default 16 colors (VS Code's dark theme values: readable on both light and dark pages when drawn on a dark panel)
const ANSI16 = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
/** A screen color as a CSS-style hex string; undefined for the terminal's default. */
export function termColor(c: Color | undefined): string | undefined {
  if (c === undefined) return undefined;
  if (typeof c === "string") return /^#[0-9a-f]{6}$/i.test(c) ? c : undefined;
  if (c < 0 || c > 255) return undefined;
  if (c < 16) return ANSI16[c];
  if (c >= 232) { const v = 8 + (c - 232) * 10; const h = v.toString(16).padStart(2, "0"); return `#${h}${h}${h}`; }
  const n = c - 16, lv = (x: number) => (x === 0 ? 0 : 55 + x * 40).toString(16).padStart(2, "0");
  return `#${lv(Math.floor(n / 36))}${lv(Math.floor(n / 6) % 6)}${lv(n % 6)}`;
}
export const TERM_BG = "#1e1e1e", TERM_FG = "#d4d4d4";
