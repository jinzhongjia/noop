// Remote terminal relay (Worker side). The owner opens a shell on a machine's Home folder from the web client or the app;
// the Worker only pairs two sockets and copies frames between them, it never reads or stores them.
//
//   machine ──(always on, hibernating)── /api/term/host      tag th:<host>   Worker → machine: {"type":"open",id,cols,rows[,term][,cwd|task,repo]}
//   owner   ── POST /api/term/ticket {host, totp}  → one-time ticket (bound to the owner's session and the machine)
//   owner   ── WS /api/term?ticket=…               tags to, ts:<id>   binary = keystrokes, text = {"type":"resize",cols,rows}
//   machine ── WS /api/term/pipe?id=<id>           tags tp, ts:<id>   binary = shell output, text = {"type":"ready"|"exit",…}
//
// Only an owner session may open a terminal: the machine key (HUB_TOKEN, held by every machine) cannot, so a stolen
// worker can not open a shell on the others. It could still register a machine's name to *receive* that machine's
// terminals. Per-machine tokens (machines.ts) claim the first name they register and keep it, and nobody else can take it;
// the root key and old shared keys are not bound, so a re-registration over a socket that still answers the Worker's
// probe is announced in the chat with both IPs (a leftover socket that stays silent is replaced without an alert).
// The authenticator (2FA, required) is asked again for every terminal. Every open is announced too, so a hijacked
// session shows up.
//
// Budget (cloud/src/budget.ts): nothing is stored. An idle machine socket is answered by the auto "ping" without waking
// the object; an open terminal bills each incoming frame as 1/20 request, and the machine batches output (src/term.ts).

export const HOST_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const SESSION_ID = /^[0-9a-f]{32}$/;
export const TICKET_TTL_MS = 60_000;
/** After a correct 2FA code the same login may open terminals without one for this long (the owner's call: not at every open). */
export const TERM_GRACE_MS = 12 * 3600_000;
export const MAX_SESSIONS = 4;
/** One frame, either way. A paste or a burst of output beyond this is split by the sender; a larger one is dropped. */
export const MAX_FRAME = 64 * 1024;
export const MIN_COLS = 10, MAX_COLS = 500, MIN_ROWS = 3, MAX_ROWS = 200;

export const randomHex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const clampSize = (cols: unknown, rows: unknown) => ({
  cols: Math.min(MAX_COLS, Math.max(MIN_COLS, Math.floor(Number(cols)) || 80)),
  rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.floor(Number(rows)) || 24)),
});

/** What the relay needs from a Durable Object socket (the real WebSocket, or a fake in tests). */
export interface Sock { send(data: string | ArrayBuffer | ArrayBufferView): void; close(code?: number, reason?: string): void; readyState?: number }
export interface Sockets { byTag(tag: string): Sock[]; tagsOf(ws: Sock): string[] }

/** Where the owner wants the shell to start. Optional; the machine decides what it means and falls back to Home (src/term.ts).
 *  `cwd`: a folder (checked on the machine against its allowed roots). `task` (+ `repo`): that task's workspace. */
export interface TermTarget { cwd?: string; task?: string; repo?: string }
const TASK_ID = /^[A-Za-z0-9._-]{1,64}$/;
// no control characters (incl. NUL, DEL), at most 512 chars
const cleanText = (v: unknown): string => (typeof v === "string" && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v) ? v : "");
/** A target from an untrusted request body: only well-formed fields survive; a bad field is dropped (the shell then opens in Home). */
export function cleanTarget(b: { cwd?: unknown; task?: unknown; repo?: unknown } | null | undefined): TermTarget {
  const out: TermTarget = {};
  const task = typeof b?.task === "string" && TASK_ID.test(b.task) ? b.task : "";
  if (task) { out.task = task; const repo = cleanText(b?.repo); if (repo) out.repo = repo; }
  else { const cwd = cleanText(b?.cwd); if (cwd) out.cwd = cwd; }
  return out;
}
/** One short line for the chat: where the terminal was opened. */
export const targetNote = (t: TermTarget) => (t.task ? ` · ${t.task}` : t.cwd ? ` · ${t.cwd.length > 80 ? t.cwd.slice(0, 77) + "..." : t.cwd}` : "");

/** Pending tickets live in memory only: a ticket is used within seconds, and one lost to an eviction is simply asked for again. */
export class Tickets {
  private m = new Map<string, { session: string; host: string; exp: number; ua: string; term: string; target: TermTarget }>();
  /** `term`: the id of a terminal the client wants to come back to (the machine keeps shells alive after a disconnect), or "". */
  issue(session: string, host: string, ua: string, now = Date.now(), term = "", target: TermTarget = {}): string {
    for (const [k, v] of this.m) if (v.exp <= now) this.m.delete(k);
    const t = randomHex(32);
    this.m.set(t, { session, host, exp: now + TICKET_TTL_MS, ua, term: SESSION_ID.test(term) ? term : "", target: cleanTarget(target) });
    return t;
  }
  /** Single use: a ticket that was redeemed, expired or belongs to another session gets nothing. */
  redeem(ticket: string, session: string, now = Date.now()): { host: string; ua: string; term: string; target: TermTarget } | null {
    const t = this.m.get(ticket);
    this.m.delete(ticket);
    return t && t.exp > now && t.session === session ? { host: t.host, ua: t.ua, term: t.term, target: t.target } : null;
  }
}

/** Has this login passed a 2FA code for a terminal within the grace period? `unlock` is the stored {session, until}. */
export const unlockedFor = (unlock: { session?: unknown; until?: unknown } | null | undefined, session: string, now = Date.now()) =>
  !!unlock && unlock.session === session && Number(unlock.until) > now;

export const hostSockets = (s: Sockets, host: string) => s.byTag(`th:${host}`).filter((w) => w.readyState === undefined || w.readyState === 1);
export const connectedHosts = (s: Sockets, known: string[]) => known.filter((h) => HOST_NAME.test(h) && hostSockets(s, h).length > 0);
export const sessionTag = (id: string) => `ts:${id}`;
export const openSessions = (s: Sockets) => s.byTag("to").filter((w) => w.readyState === undefined || w.readyState === 1).length;

/** Copy a frame to the other end of the session the socket belongs to. Returns false when the frame was refused. */
export function forward(s: Sockets, ws: Sock, data: string | ArrayBuffer): boolean {
  const tags = s.tagsOf(ws);
  const tag = tags.find((t) => t.startsWith("ts:"));
  if (!tag) return false;
  const fromOwner = tags.includes("to");
  const size = typeof data === "string" ? data.length : data.byteLength;
  if (size > MAX_FRAME) return false;
  if (fromOwner && typeof data === "string") { // the only text the owner may send is a resize, or "kill" to end the shell for good
    try {
      const d = JSON.parse(data) as { type?: unknown };
      if (d?.type === "kill") data = JSON.stringify({ type: "kill" });
      else {
      if (d?.type !== "resize") return false;
      const { cols, rows } = clampSize((d as { cols?: unknown }).cols, (d as { rows?: unknown }).rows);
      data = JSON.stringify({ type: "resize", cols, rows });
      }
    } catch { return false; }
  }
  const want = fromOwner ? "tp" : "to";
  for (const peer of s.byTag(tag)) if (peer !== ws && s.tagsOf(peer).includes(want)) { try { peer.send(data); } catch {} }
  return true;
}

/** A socket of a session closed: the other end goes with it (the shell dies when its pipe closes). */
export function closePeers(s: Sockets, ws: Sock, reason = "terminal closed") {
  const tag = s.tagsOf(ws).find((t) => t.startsWith("ts:"));
  if (!tag) return;
  for (const peer of s.byTag(tag)) if (peer !== ws) { try { peer.close(1000, reason); } catch {} }
}
