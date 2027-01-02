// noop coordination plane — runs in the owner's own Cloudflare account (free plan). Not a shared service.
// One Durable Object (SQLite) holds: chat feed, owner→fleet inbox, the fleet's status/settings snapshot, media.
// The machines (which run Claude/Codex) only make outbound HTTPS calls here; nothing needs to reach them.
//
// Client API (same shape as the local hub server):
//   GET /api/feed?since=  · WS /api/stream?token=  · POST /api/messages {text, reply_to?, attachments?: ["/media/<id>"]}
//   GET /api/status  · GET|PUT /api/settings  · POST /api/media (multipart) · GET /media/<id>
//   POST /api/uploads (multipart `file`; the owner's images for a message: image/*, ≤ 10 MB) → {url: "/media/<id>"}
// Fleet API (primary host):
//   POST /api/events (event)  · PUT /api/host/state {status, settings}  · GET /api/host/inbox?after=<seq>
//   POST /api/host/revoke-sessions (HUB_TOKEN only)
// Auth: HUB_TOKEN is the root machine credential; /api/host/join hands each joining machine its own `m_…` token instead
// (machines.ts), valid only while the login that minted it is. The owner logs in with an emailed one-time code:
//   POST /api/auth/start {email} → mail code · POST /api/auth/verify {email, code} → {session} · POST /api/auth/logout
// Web Push (owner session): GET /api/push/vapid · POST /api/push/subscribe {subscription, device_label}
//   · POST /api/push/unsubscribe {endpoint} · POST /api/push/test · POST /api/push/answer {ref, answer}
// Guest workers (low-trust shared machines): /api/guest/* and /api/guests/* — see guests.ts.
// MCP (Claude / ChatGPT connectors): /mcp + OAuth 2.1 at /oauth/* and /.well-known/oauth-* — see mcp.ts and docs/mcp.md.
// Every other /api/* and /media/* needs Bearer <HUB_TOKEN|session> (or ?token= for WebSocket / <img>).
import { DurableObject } from "cloudflare:workers";
import { handleFiles, handleReadFiles, initFilesSchema } from "./files";
import { FREE, LEAN, SHED, TARGET, latestOnly } from "./budget";
import { CHANNEL_SLUG, channelDigest, channelsView, taskHistory, taskInfo } from "./tools";
import { CODE_RE, newCode, normCode } from "./authcode";
import { newSecret, otpauthUri, totpMatch } from "./totp";
import { deviceOf } from "./device";
import { mediaId, mediaHeaders, ownerAttachments, sniffImage, uploadId, uploadProblem, MAX_UPLOAD } from "./uploads";
import { sendMail, type SmtpCfg } from "./smtp";
import { loginCodeMail, mimeBody } from "./codemail";
import { EmailMessage } from "cloudflare:email";
import { b64dec, b64enc, esc, hex, sameStr, sha256, validRepo } from "./util";
export { OWNER_REPO_RE, validRepo } from "./util";

import { MACHINE_TOKEN, initMachineSchema, machineCounts, machineJkt, machineWho, mintMachine, revokeMachinesOf, sweepMachines } from "./machines";
import { DpopError, JTI_TTL_MS, JtiCache, checkRequest, dpopMode, thumbprint, cleanJwk } from "./dpop";
import { GUEST_TOKEN, guestApi, guestJoin, guestWho, guestsAdmin, initGuestSchema } from "./guests";
import { isLegacySealed, seal, secretProblem, unseal } from "./secrets";
import { type OAuthState, PENDING_TTL_MS, authorizeUrl, callbackPage, discover, freshTokens, oauthVar, pkceChallenge, randomToken, register, tokenRequest } from "./mcp-oauth";
import { mcpServers } from "../../app/mcp-servers";

/** The settings view with one save laid over it, until the primary reports it applied. */
function withSettingsPatch(view: any, patch: any): any {
  const deep = (a: any, b: any): any => {
    const o = { ...a };
    for (const [k, v] of Object.entries(b ?? {})) o[k] = v && typeof v === "object" && !Array.isArray(v) ? deep(o[k] ?? {}, v) : v;
    return o;
  };
  const next = { ...view, current: deep(view.current ?? {}, patch) };
  const gh = patch?.github;
  if (gh && typeof gh === "object") {
    const effective: any = { ...(next.effective?.github ?? {}) };
    if (Array.isArray(gh.repos)) {
      next.current.github.repos = effective.repos = [...new Set(
        gh.repos.map((r: unknown) => String(r).trim().toLowerCase()).filter((r: string) => /^[\w.-]+\/[\w.-]+$/.test(r)),
      )].slice(0, 40);
    }
    if (typeof gh.default_merge_method === "string") effective.default_merge_method = gh.default_merge_method;
    next.effective = { ...next.effective, github: effective };
  }
  return next;
}

const b64 = (t: string) => b64enc(new TextEncoder().encode(t));
async function cfMail(binding: SendEmail, from: string, to: string, subject: string, text: string, html?: string) {
  const raw = [`From: Noop <${from}>`, `To: ${to}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@${from.split("@")[1]}>`, `Date: ${new Date().toUTCString()}`,
    ...mimeBody(text, html)].join("\r\n");
  await binding.send(new EmailMessage(from, to, raw));
}
import { sendPush, newVapidKeys, type Jwk, type PushSub, type Vapid } from "./push";
import { CORS, Mcp, readFile } from "./mcp";
import { L, htmlLang, setLang } from "./i18n";
import { DailyReport, NSMETRY_URL, telemetryOn } from "./telemetry";
import { cleanTarget, targetNote, HOST_NAME, MAX_SESSIONS, SESSION_ID, TERM_GRACE_MS, Tickets, unlockedFor, clampSize, randomHex, closePeers, forward, hostSockets, openSessions, sessionTag, type Sockets, type Sock } from "./term";
import { MAX_SCREEN_SESSIONS, SCREEN_GRACE_MS, ScreenTickets, buildIceServers, clampScreenParams, closeScreenPeers, forwardScreen, openScreenSessions, screenHostSockets, screenSessionTag } from "./screen";
import { ipAllowed, normalizeAllowList, parseAllowList } from "./ipallow";
import { notificationFor, type NotifyRules } from "../../app/notify";

interface Env {
  HUB: DurableObjectNamespace<Hub>; HUB_TOKEN: string; ASSETS: Fetcher;
  HUB_OWNER_EMAIL?: string; // comma-separated allow-list
  HUB_SMTP?: string;        // JSON SmtpCfg
  EMAIL?: SendEmail;        // Cloudflare Email Routing binding (no SMTP needed)
  HUB_MAIL_FROM?: string;   // sender on a domain with Email Routing on, e.g. noop@example.com
  HUB_VAPID_PUBLIC?: string;  // b64url raw P-256 point
  HUB_VAPID_PRIVATE?: string; // JWK JSON
  HUB_MOVED_TO?: string;    // the hub moved to another Worker (e.g. another account): forward every request there
  HUB_LANG?: string;        // [owner] language: "en" gives English text, otherwise Simplified Chinese
  HUB_ALLOW_IPS?: string;   // optional source-IP allow-list (IPs / CIDRs, comma or space separated); set → everyone else gets 403
  HUB_DPOP?: string;        // "off" | "warn" (default) | "require": DPoP proofs for machine tokens (cloud/src/dpop.ts)
  SECRETS_KEK?: string;     // optional key-encryption secret: new shared secrets / MCP OAuth state are sealed under it, not HUB_TOKEN
  HUB_TELEMETRY?: string;   // "on" opts in to the daily usage report (telemetry.ts), off by default in this fork
  HUB_DAILY_WRITE_BUDGET?: string; // optional deployment-specific SQLite row allowance for throttling
  HUB_STUN_URLS?: string;   // optional STUN server URLs (comma/space separated)
  HUB_TURN_URLS?: string;   // optional TURN server URLs (comma/space separated)
  HUB_TURN_SECRET?: string; // optional coturn TURN REST shared secret (HMAC-SHA1)
  HUB_TURN_USERNAME?: string;   // optional static TURN username fallback
  HUB_TURN_CREDENTIAL?: string; // optional static TURN credential fallback
  HUB_CF_TURN_TOKEN_ID?: string;  // optional Cloudflare Calls TURN key id
  HUB_CF_TURN_API_TOKEN?: string; // optional Cloudflare Calls TURN API token
  HUB_TURN_TTL?: string;    // optional TURN credential lifetime in seconds (default 3600)
  NOOP_VERSION?: string;    // optional release this Worker was deployed from (git describe); injected by `mise run deploy:worker`
  NOOP_REV?: string;        // optional git commit this Worker was deployed from
  NOOP_BUILD?: string;      // optional build date the Worker reports in usage statistics; "unknown" when unset
}

const json = (d: unknown, status = 200) => Response.json(d, { status });
const CHUNK = 1_000_000; // SQLite row limit is 2 MB
const MAX_MEDIA = 30_000_000;
const STALE_MS = 3 * 60_000;
export const isWorkerWakePath = (path: string): boolean =>
  /^tasks\/(?:inbox|active)\/T-[^/]+\.md$/.test(path) || path === "fleet/login.json" || path === "settings.json";
// Free-plan budget (cloud/src/budget.ts): every request and every row read/written is metered below.
const SHEDDABLE = new Set(["system", "daemon", "notice"]);
const HOT = new Set(["status", "host_seen", "prs"]), HOT_PERSIST_MS = 5 * 60_000;
const CODE_TTL = 10 * 60_000, CODE_TRIES = 5, RESEND_MS = 60_000, SENDS_PER_HOUR = 10, SEEN_EVERY = 3600_000;
// Wrong code guesses are capped per UTC day across every code (authcode.ts: 31^8 codes), so guessing can't add up over
// weeks. Past the cap nobody can verify until 00:00 UTC — a lockout, not a way in.
const FAILS_PER_DAY = 20, STEP_FAILS_PER_HOUR = 10;
// Owner sessions (app, browser, MCP access tokens) die after this long unused.
const SESSION_IDLE_MS = 30 * 86_400_000;
const TOTP_MISSING = () => L("2FA (authenticator app) is not bound yet, nobody can log in: run noop 2fa setup on your host first", "还没有绑定两步验证（验证器 App），任何人都无法登录：先在你的主机上运行 noop 2fa setup");

/** How long a terminal socket gets to answer "are you there?" before a new registration replaces it quietly. */
const PROBE_MS = 4000;
const normEmail = (e: unknown) => typeof e === "string" ? e.trim().toLowerCase() : "";
const alertTime = () => L(`Time: ${new Date().toISOString()}`, `时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）`);
const validEmail = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// Memoized HUB_ALLOW_IPS parse: the secret never changes within an isolate, and parsing CIDRs on every request adds up.
let allowRaw: string | undefined, allowParsed: ReturnType<typeof parseAllowList> | undefined;
const parsedAllow = (raw: string | undefined) => {
  if (raw !== allowRaw || !allowParsed) { allowRaw = raw; allowParsed = parseAllowList(raw); }
  return allowParsed;
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    setLang(env.HUB_LANG);
    const url = new URL(req.url);
    // IP allow-list (HUB_ALLOW_IPS): every request, static assets included
    if (env.HUB_ALLOW_IPS?.trim()) {
      const { nets, bad } = parsedAllow(env.HUB_ALLOW_IPS);
      if (bad.length) console.error(`HUB_ALLOW_IPS: ignored ${bad.join(" ")}`);
      const ip = req.headers.get("cf-connecting-ip") ?? "";
      if (!ipAllowed(ip, nets)) return ipBlocked(req, ip);
    }
    // Moved: machines still pointing here keep working (and pick up the new [cloud] url from the shared config).
    if (env.HUB_MOVED_TO) return fetch(new Request(env.HUB_MOVED_TO.replace(/\/$/, "") + url.pathname + url.search, req));
    const mcp = isMcpPath(url.pathname);
    if (mcp && req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!mcp && HASHED.test(url.pathname) && req.method === "GET") return hashedAsset(req, env, url);
    if (!mcp && !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/")) return env.ASSETS.fetch(req);
    if (!env.HUB_TOKEN) return json({ error: "HUB_TOKEN secret not set" }, 500);
    return env.HUB.get(env.HUB.idFromName("hub")).fetch(req);
  },
};

/** Content-hashed files `nsh bundle` writes (`nsh.73cc16a15e.wasm`, `app.853c5dd616.js`): they never change, and the
 *  bundle ships a Brotli 11 / gzip 9 copy next to each. Workers Assets only compresses on the fly at low levels
 *  (the 14 MB runtime went out as 4.3 MB instead of 3.1 MB), so send the precompressed copy as is. */
const HASHED = /\.[0-9a-f]{10}\.(wasm|m?js|css)$/;
const TYPES: Record<string, string> = { wasm: "application/wasm", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8" };
const IMMUTABLE = "public, max-age=31536000, immutable";

async function hashedAsset(req: Request, env: Env, url: URL): Promise<Response> {
  const accept = req.headers.get("accept-encoding") ?? "";
  const accepted = new Map(accept.toLowerCase().split(",").map((part) => {
    const [name, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return [name.trim(), q === undefined ? 1 : Number(q.slice(2))] as const;
  }));
  const quality = (name: string) => accepted.get(name) ?? accepted.get("*") ?? 0;
  const type = TYPES[url.pathname.slice(url.pathname.lastIndexOf(".") + 1)];
  const variants = ([["br", "br"], ["gz", "gzip"]] as const).toSorted((a, b) => quality(b[1]) - quality(a[1]));
  for (const [ext, enc] of variants) {
    if (!(quality(enc) > 0)) continue;
    const res = await env.ASSETS.fetch(new Request(new URL(url.pathname + "." + ext, url).toString(), { headers: { "accept-encoding": "identity" } }));
    if (!res.ok || res.headers.get("content-type")?.toLowerCase().startsWith("text/html")) continue;
    const headers = new Headers({ "content-type": type, "content-encoding": enc, "cache-control": IMMUTABLE, vary: "accept-encoding" });
    const etag = res.headers.get("etag");
    if (etag) headers.set("etag", etag);
    // `manual`: the body is already encoded, the runtime must not compress it again.
    return new Response(res.body, { status: 200, headers, encodeBody: "manual" } as ResponseInit);
  }
  const res = await env.ASSETS.fetch(req);
  if (!res.ok) return res;
  const out = new Response(res.body, res);
  out.headers.set("cache-control", IMMUTABLE);
  out.headers.append("vary", "accept-encoding");
  return out;
}

/** Turned away by HUB_ALLOW_IPS. The visitor sees its own public IP (nothing else), so the owner can add a phone's
 *  network from the phone itself: JSON for the app and API clients, a small page for a browser. */
function ipBlocked(req: Request, ip: string): Response {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const msg = L(`This network's public IP ${ip || "unknown"} is not on the allow-list (HUB_ALLOW_IPS)`, `这个网络的出口 IP ${ip || "未知"} 不在允许名单（HUB_ALLOW_IPS）里`);
  if (!(req.headers.get("accept") ?? "").includes("text/html"))
    return Response.json({ error: "ip_blocked", ip, message: msg }, { status: 403, headers });
  return new Response(`<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${L("Noop: IP not allowed", "Noop：IP 未放行")}</title><style>:root{color-scheme:light dark}body{margin:0;font:16px/1.6 -apple-system,system-ui,sans-serif;background:Canvas;color:CanvasText}
main{max-width:420px;margin:18vh auto;padding:0 16px}h1{font-size:20px;margin:0 0 12px}.ip{font:600 24px/1.3 ui-monospace,Menlo,monospace;user-select:all;padding:12px 14px;border:1px solid #8884;border-radius:8px;word-break:break-all}
p{color:GrayText;font-size:14px}</style></head><body><main><h1>${L("This network is not allowed yet", "这个网络还没放行")}</h1><div class="ip">${esc(ip || L("unknown", "未知"))}</div>
<p>${L("This is your current network's public IP. To use Noop from here, add it on the machine where you deploy the Worker: run `wrangler secret put HUB_ALLOW_IPS`, then redeploy (ranges work, e.g. 1.2.3.0/24; mobile data often uses changing IPv6, so add its /64).", "这是你当前网络的出口 IP。要从这里使用 Noop，请在部署 Worker 的机器上运行 `wrangler secret put HUB_ALLOW_IPS` 把它加进去，然后重新部署（可以写网段，如 1.2.3.0/24；手机流量常用 IPv6，地址会变，写它的 /64 网段）。")}</p></main></body></html>`,
    { status: 403, headers: { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
}

const isMcpPath = (p: string) => p === "/mcp" || p.startsWith("/oauth/") || p.startsWith("/.well-known/oauth-") || p === "/.well-known/openid-configuration";

/** Per-route counters: [requests, rowsRead, rowsWritten]. */
type Usage = { day: string; requests: number; rowsRead: number; rowsWritten: number; routes: Record<string, [number, number, number]> };
/** "POST /api/files/commit": the route without ids, so a day's breakdown stays a few dozen keys. */
export const routeKey = (req: Request) => {
  const p = new URL(req.url).pathname.replace(/\/(T|D)-[\w-]+/g, "/:id").replace(/^\/media\/.*/, "/media/:id");
  return `${req.method} ${p.length > 40 ? p.slice(0, 40) : p}`;
};

type Ev = { id: string; ts: string; from: string; kind: string; text: string; ref?: string; [k: string]: unknown };

/** The base branch and review the app showed at the press: the host may read the message much later. */
const prSeen = (b: { baseRef?: unknown; ledgerSeen?: unknown }) => ({
  ...(typeof b.baseRef === "string" && b.baseRef ? { baseRef: b.baseRef.slice(0, 250) } : {}),
  ...(typeof b.ledgerSeen === "string" ? { ledgerSeen: b.ledgerSeen.slice(0, 200) } : {}),
});
/** One line of a security alert: its label and value. */
type Fact = [label: string, value: string];
/** A security alert as the client draws it (the event's `security`); the event's text says the same for mail and older clients. */
type Security = { level: "info" | "warn" | "danger"; title: string; lead?: string; facts: Fact[]; ua?: string; advice: string[] };

type AuthedWho = "machine" | { session: string; scope: "owner" | "mcp" };
type Access = "public" | "owner" | "machine" | "any" | "root_or_stepup";
type Match = string | ((p: string) => boolean);
type PublicCtx = { req: Request; url: URL; p: string; m: string };
type AuthedCtx = PublicCtx & { who: AuthedWho };
type PublicRoute = { path: Match; methods?: readonly string[]; access: "public"; handle: (c: PublicCtx) => Response | Promise<Response> };
type AuthedRoute = { path: Match; methods?: readonly string[]; access: Exclude<Access, "public">; step?: string; handle: (c: AuthedCtx) => Response | Promise<Response> };
const matches = (r: { path: Match; methods?: readonly string[] }, m: string, p: string) =>
  (!r.methods || r.methods.includes(m)) && (typeof r.path === "string" ? r.path === p : r.path(p));

export class Hub extends DurableObject<Env> {
  sql: SqlStorage;
  mcp: Mcp;
  /** Every cursor since the last settle(): their rowsRead / rowsWritten are what Cloudflare bills. */
  cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  usage: Usage = { day: "", requests: 0, rowsRead: 0, rowsWritten: 0, routes: {} };
  usageSaved = 0;
  /** Rows written since the counters were last persisted: a busy burst is saved before an eviction can drop it. */
  unsaved = 0;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    setLang(env.HUB_LANG);
    const raw = ctx.storage.sql, cursors = this.cursors;
    this.sql = { exec: (q: string, ...b: SqlStorageValue[]) => { const c = raw.exec(q, ...b); cursors.push(c); return c; }, get databaseSize() { return raw.databaseSize; } } as unknown as SqlStorage;
    // a host keeps one hibernating socket open for "inbox has something"; its keepalive never wakes this object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, json TEXT);
      CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT);
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS media (id TEXT, n INTEGER, type TEXT, data BLOB, PRIMARY KEY (id, n));
      CREATE TABLE IF NOT EXISTS auth_codes (email TEXT PRIMARY KEY, hash TEXT, expires INTEGER, attempts INTEGER);
      CREATE TABLE IF NOT EXISTS auth_sends (email TEXT, ts INTEGER, sent INTEGER);
      CREATE INDEX IF NOT EXISTS auth_sends_email_ts ON auth_sends (email, ts);
      CREATE TABLE IF NOT EXISTS dpop_jti (id TEXT PRIMARY KEY, at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, email TEXT, created INTEGER, last_seen INTEGER, ua TEXT);
      CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, session TEXT, p256dh TEXT, auth TEXT, label TEXT, created INTEGER);
      CREATE INDEX IF NOT EXISTS push_subs_session ON push_subs (session);
      CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, sealed TEXT, updated TEXT);
      CREATE TABLE IF NOT EXISTS mcp_oauth (name TEXT PRIMARY KEY, sealed TEXT, updated TEXT);
      CREATE TABLE IF NOT EXISTS mcp_oauth_pending (state TEXT PRIMARY KEY, name TEXT, verifier TEXT, created INTEGER);`);
    // dpop_jti holds only ~2 minutes of rows and is purged by time; a secondary index on `at` only doubled its writes.
    this.sql.exec("DROP INDEX IF EXISTS dpop_jti_at");
    initFilesSchema(this.sql);
    initGuestSchema(this.sql);
    initMachineSchema(this.sql);
    // scope: "owner" (app / browser) or "mcp" (an OAuth access token for a Claude / ChatGPT connector: /mcp only)
    try { this.sql.exec("ALTER TABLE sessions ADD COLUMN scope TEXT"); } catch { /* exists */ }
    try { Object.assign(this.usage, JSON.parse(String(raw.exec("SELECT v FROM kv WHERE k = 'usage'").toArray()[0]?.v ?? "{}"))); } catch { /* fresh */ }
    // Cold-start flush fix: a freshly created object must not think its counters are five minutes stale.
    this.usageSaved = Date.now();
    // events.ref, indexed: a task's conversation is read by ref, never by scanning every event's JSON (rows_read is billed per row)
    try { this.sql.exec("ALTER TABLE events ADD COLUMN ref TEXT"); } catch { /* exists */ }
    const refIndex = this.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'events_ref'").toArray()[0]?.sql as string | undefined;
    if (!refIndex || !/WHERE\s+ref\s+IS\s+NOT\s+NULL/i.test(refIndex)) {
      this.sql.exec("DROP INDEX IF EXISTS events_ref");
      this.sql.exec("CREATE INDEX IF NOT EXISTS events_ref ON events (ref) WHERE ref IS NOT NULL");
    }
    // Channel feeds use indexed room/ref lookups; opening a room never scans unrelated history.
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_channel ON events (json_extract(json, '$.channel')) WHERE json_extract(json, '$.channel') IS NOT NULL");
    // Indexed receipt lookup: one row per retry, no event scan or polling.
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_client_id ON events (json_extract(json, '$.client_id')) WHERE json_extract(json, '$.client_id') IS NOT NULL");
    // Event ids are the host's idempotency key (a retried POST must not store the event twice); indexed so every
    // upload checks one row, not the whole history.
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_id ON events (json_extract(json, '$.id')) WHERE json_extract(json, '$.id') IS NOT NULL");
    if (this.sql.exec("SELECT v FROM kv WHERE k = 'events_ref_filled'").toArray().length === 0) {
      this.sql.exec("UPDATE events SET ref = json_extract(json, '$.ref') WHERE ref IS NULL");
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('events_ref_filled', '1')");
    }
    this.mcp = new Mcp({
      sql: this.sql,
      status: () => this.statusView(),
      events: (after, limit) => this.sql.exec("SELECT seq, json FROM events WHERE seq > ? ORDER BY seq LIMIT ?", after, limit).toArray()
        .map((r) => ({ seq: r.seq as number, ev: JSON.parse(r.json as string) })),
      say: (text, ref) => this.ownerMessage(text, ref),
      enqueue: (op) => this.toInbox({ type: "op", op }),
      hostOnline: () => this.hostOnline(),
      startCode: async (email) => { const r = await this.auth("/api/auth/start", new Request("https://hub/api/auth/start", { method: "POST", body: JSON.stringify({ email }) })); return { status: r.status, body: await r.json() }; },
      checkCode: (email, code, totp, ctx) => this.checkCode(email, code, totp, ctx),
      newSession: (email, ua) => this.newSession(email, ua),
      ownerOk: (email) => this.ownerOk(email),
    });
  }

  statusView() {
    return {
      ...(this.get("status") ?? {}),
      hub: { online: this.hostOnline(), seen: this.get("host_seen") },
      // what this Worker was deployed from: the web panel shows it next to each machine's version
      worker: { version: this.env.NOOP_VERSION || undefined, rev: this.env.NOOP_REV || undefined },
    };
  }

  /** Sign-in check shared by /api/auth/verify and the OAuth sign-in page: the emailed code AND the authenticator's
   *  TOTP (mandatory; bound only from a machine with `noop 2fa setup`). A success is a new sign-in: the owners are told
   *  by email (and in the feed), so a sign-in they didn't make is noticed at once. */
  async checkCode(rawEmail: unknown, rawCode: unknown, rawTotp: unknown, ctx?: { req: Request; via: string }): Promise<{ email?: string; error?: string; status?: number }> {
    const email = normEmail(rawEmail), code = normCode(rawCode), totp = typeof rawTotp === "string" ? rawTotp.replace(/\s/g, "") : "";
    const tf = this.totp();
    if (!tf) return { error: TOTP_MISSING(), status: 403 };
    if (!validEmail(email) || !CODE_RE.test(code) || !/^\d{6}$/.test(totp)) return { error: L("Enter the email code and the 2FA code", "请填写邮箱验证码和两步验证码"), status: 400 };
    const r = this.sql.exec("SELECT hash, expires, attempts FROM auth_codes WHERE email = ?", email).toArray()[0];
    if (!r || (r.expires as number) < Date.now()) return { error: L("The code is invalid or expired, request a new one", "验证码无效或已过期，请重新获取"), status: 401 };
    if ((r.attempts as number) >= CODE_TRIES) return { error: L("Too many attempts, request a new code", "尝试次数太多，请重新获取验证码"), status: 401 };
    const day = new Date().toISOString().slice(0, 10), fails = this.get("auth_fails");
    const failed = fails?.day === day ? Number(fails.n) || 0 : 0;
    if (failed >= FAILS_PER_DAY) return { error: L("Too many failed verifications today, locked until 00:00 UTC", "今天验证失败次数太多，已锁定到 UTC 0 点"), status: 429 };
    // Reserve the attempt before the awaits (like askTotp): parallel guesses all count, and a success gives it back.
    const reserved = failed + 1;
    this.set("auth_fails", { day, n: reserved });
    this.sql.exec("UPDATE auth_codes SET attempts = attempts + 1 WHERE email = ?", email);
    const fail = (error: string) => {
      if (reserved >= FAILS_PER_DAY) {
        this.sql.exec("DELETE FROM auth_codes");
        const o = ctx ? this.origin(ctx.req) : { facts: [], ua: "" };
        this.alert({ level: "danger", title: L("Login locked", "登录已锁定"), lead: L(`${FAILS_PER_DAY} failed verifications today, nobody can log in until 00:00 UTC.`, `今天验证已经错了 ${FAILS_PER_DAY} 次，到 UTC 0 点前任何人都无法登录。`),
          facts: o.facts, ua: o.ua, advice: [L("If this was not you, someone is guessing your codes. Existing logins are not affected.", "如果不是你本人在试：有人在猜你的验证码。已有的登录不受影响。")] });
      }
      return { error, status: 401 };
    };
    const succeed = (): { email: string } => {
      const cur = this.get("auth_fails");
      if (cur?.day === day) this.set("auth_fails", { day, n: Math.max(0, (Number(cur.n) || 0) - 1) });
      return { email };
    };
    if (!sameStr(await sha256(`${email}:${code}`), r.hash as string)) return fail(L("The email code is wrong", "邮箱验证码不对"));
    // the email code was right: a wrong TOTP keeps it (within its CODE_TRIES), so the owner can retype just the TOTP
    const step = await totpMatch(tf.secret, totp, tf.last ?? -1);
    if (step === null || (this.totp()?.last ?? -1) >= step) {
      if (ctx) this.alert({ level: "warn", title: L("Wrong 2FA code", "两步验证码错误"), lead: L(`Someone entered the correct email code for ${email}, but the wrong 2FA code.`, `有人输对了 ${email} 的邮箱验证码，但两步验证码不对。`),
        ...this.origin(ctx.req), advice: [L("If this was not you, your mailbox may be compromised: change its password now.", "如果不是你本人：你的邮箱可能已经被盗，请立即修改邮箱密码。")] });
      return fail(L("The 2FA code is wrong (or already used), check the latest number in your authenticator app", "两步验证码不对（或已用过），请看验证器 App 上的最新数字"));
    }
    // Consume the email code atomically with the TOTP step: another concurrent verification may have deleted or
    // replaced the row while we awaited; only the exact code we checked may be consumed.
    const live = this.sql.exec("SELECT hash FROM auth_codes WHERE email = ?", email).toArray()[0];
    if (!live || !sameStr(String(live.hash), String(r.hash))) return fail(L("The code is invalid or expired, request a new one", "验证码无效或已过期，请重新获取"));
    this.sql.exec("DELETE FROM auth_codes WHERE email = ?", email);
    this.set("totp", { ...(this.totp() ?? tf), last: step }); // each code works once
    this.sql.exec("DELETE FROM kv WHERE k = 'cli_code'");
    if (ctx) {
      const o = this.origin(ctx.req);
      this.alert({ title: L("New login", "新登录"), facts: [[L("Account", "账号"), email], [L("Method", "方式"), ctx.via], ...o.facts], ua: o.ua, advice: [
        L("If this was you, nothing to do.", "如果是你本人，无需处理。"),
        L("If this was not you: run `noop revoke-sessions` on your host to sign out everything at once (phones, browsers, MCP connectors), then check whether this mailbox is compromised.", "如果不是你：在你的主机上运行 `noop revoke-sessions`，立即踢掉所有登录（手机、浏览器、MCP 连接器），再检查这个邮箱是否被盗。")] });
    }
    return succeed();
  }
  /** Machines the owner switched the terminal on for (the machine reads it back from settings.json; see src/term.ts). */
  termEnabled(): string[] { const t = this.get("term_enabled"); return Array.isArray(t?.hosts) ? t.hosts.filter((h: unknown) => typeof h === "string") : []; }
  /** Machines switched off from the app in the last 10 minutes: until they read the setting (a sync away) they may not offer a shell again. */
  termHeldOff(host: string, now = Date.now()): boolean { const t = this.get("term_off"); return Number(t?.[host]) > now; }
  /** Machines the owner switched remote screen control on for (src/screen.ts reads it back from settings.json). */
  screenEnabled(): string[] { const t = this.get("screen_enabled"); return Array.isArray(t?.hosts) ? t.hosts.filter((h: unknown) => typeof h === "string") : []; }
  /** Machines whose remote screen was switched off in the last 10 minutes. */
  screenHeldOff(host: string, now = Date.now()): boolean { const t = this.get("screen_off"); return Number(t?.[host]) > now; }
  /** The bound authenticator, or null (then nobody can sign in). */
  totp(): { secret: string; last?: number; bound?: number } | null { const t = this.get("totp"); return t?.secret ? t : null; }
  async newSession(email: string, ua: string) {
    if (!this.ownerOk(email)) throw new Error("not an owner");
    const session = hex(crypto.getRandomValues(new Uint8Array(32))), now = Date.now();
    this.sql.exec("INSERT INTO sessions (id, email, created, last_seen, ua, scope) VALUES (?, ?, ?, ?, ?, ?)",
      await sha256(session), email, now, now, ua.slice(0, 300), ua.startsWith("mcp:") ? "mcp" : "owner");
    return session;
  }

  // ---- security alerts
  /** How to send mail, or null when email isn't set up (codes then go through `noop login`). */
  mailer(): ((to: string, subject: string, text: string, html?: string) => Promise<void>) | null {
    let smtp: SmtpCfg | null = null;
    try { smtp = this.env.HUB_SMTP ? JSON.parse(this.env.HUB_SMTP) : null; } catch {}
    if (smtp?.host) return (to, subject, text, html) => sendMail(smtp!, to, subject, text, html);
    if (this.env.EMAIL && this.env.HUB_MAIL_FROM) return (to, subject, text, html) => cfMail(this.env.EMAIL!, this.env.HUB_MAIL_FROM!, to, subject, text, html);
    return null;
  }
  /** Where a request came from, for an alert: IP, place and network (Cloudflare's view), and the device. */
  origin(req: Request): { facts: Fact[]; ua: string } {
    const cf = (req as Request & { cf?: Record<string, unknown> }).cf ?? {};
    const place = [...new Set([cf.city, cf.region, cf.country].filter((x): x is string => typeof x === "string" && !!x))].join(", ");
    const ua = (req.headers.get("user-agent") ?? "").slice(0, 300);
    const facts: Fact[] = [["IP", req.headers.get("cf-connecting-ip") ?? L("unknown", "未知")]];
    if (place) facts.push([L("Location", "位置"), place]);
    if (typeof cf.asOrganization === "string" && cf.asOrganization) facts.push([L("Network", "网络"), cf.asOrganization]);
    facts.push([L("Device", "设备"), deviceOf(ua) || L("unknown", "未知")]);
    return { facts, ua };
  }
  /** A security event: mailed to every HUB_OWNER_EMAIL address and put in the feed, where the client draws `security` as
   *  a card and older clients read the same words as text. Never blocks or fails the request. */
  alert(a: Omit<Security, "level"> & { level?: Security["level"] }) {
    const sec: Security = { level: a.level ?? "info", title: a.title, ...(a.lead ? { lead: a.lead } : {}), facts: a.facts, ...(a.ua ? { ua: a.ua } : {}), advice: a.advice };
    const lines = [...(sec.lead ? [sec.lead] : []), ...sec.facts.map(([k, v]) => `${k}${L(": ", "：")}${v}`), alertTime(),
      ...(sec.ua ? [`User-Agent: ${sec.ua}`] : []), ...(sec.advice.length ? ["", ...sec.advice] : [])];
    this.append({ from: "hub", kind: "notice", text: `🔐 ${sec.title}\n${lines.filter(Boolean).join("\n")}`, security: sec });
    const send = this.mailer();
    if (!send) return;
    const text = L(`Noop security alert: ${sec.title}\n\n${lines.join("\n")}\n`, `Noop 安全提醒：${sec.title}\n\n${lines.join("\n")}\n`);
    this.ctx.waitUntil(Promise.all(this.owners().map((to) => send(to, L(`Noop security alert: ${sec.title}`, `Noop 安全提醒：${sec.title}`), text)
      .catch((err) => console.error(`alert mail to ${to}: ${err}`)))));
  }

  // ---- free-plan budget. Past the daily allowance every DO operation of that kind errors until 00:00 UTC, so the Hub
  // meters itself (requests, and the rows each query really read and wrote) and gets frugal well before the cap:
  // "lean" persists hot state rarely, "shed" refuses fleet chatter (heartbeats, journals, routine notices).
  mem = new Map<string, string>();
  /** One-time tickets for remote terminals (cloud/src/term.ts): memory only. */
  tickets = new Tickets();
  /** One-time tickets for WebRTC remote screen signaling (cloud/src/screen.ts): memory only. */
  screenTickets = new ScreenTickets();
  /** Probes in flight: nonce → called with each socket that answered. Memory only; a probe lives for seconds. */
  termProbes = new Map<string, (ws: Sock) => void>();
  screenProbes = new Map<string, (ws: Sock) => void>();
  /** When each terminal-name alert last went out (memory only): a second copy or an impostor reconnects every few seconds, one chat notice per quarter hour is enough. */
  termAlertAt = new Map<string, number>();
  termAlertDue(key: string): boolean { const now = Date.now(); if (now - (this.termAlertAt.get(key) ?? 0) < 900_000) return false; this.termAlertAt.set(key, now); if (this.termAlertAt.size > 200) this.termAlertAt.clear(); return true; }
  get termSockets(): Sockets { return { byTag: (t) => this.ctx.getWebSockets(t) as unknown as Sock[], tagsOf: (w) => this.ctx.getTags(w as unknown as WebSocket) }; }
  flushed = new Map<string, number>();
  today() {
    const day = new Date().toISOString().slice(0, 10);
    if (this.usage.day !== day) this.usage = { day, requests: 0, rowsRead: 0, rowsWritten: 0, routes: {} };
    this.usage.routes ??= {};
    return this.usage;
  }
  /** Count the rows of every query since the last call, per route (what `/api/usage` shows so the biggest consumer is
   *  visible), and persist the counters every minute while busy or after a few hundred unsaved rows: an evicted object
   *  used to lose up to five minutes of counts on every wake, so the app read far below Cloudflare's own figures. */
  settle(requests = 1, route = "other") {
    const u = this.today();
    u.requests += requests;
    let r = 0, w = 0;
    for (const c of this.cursors.splice(0)) { r += c.rowsRead; w += c.rowsWritten; }
    u.rowsRead += r; u.rowsWritten += w; this.unsaved += w + r / 50;
    const k = u.routes[route] ??= [0, 0, 0];
    k[0] += requests; k[1] += r; k[2] += w;
    const since = Date.now() - this.usageSaved;
    // Cold read-only requests and idle socket closes have nothing unsaved: never write kv('usage') for them.
    const touched = requests > 0 || r > 0 || w > 0;
    if (touched && this.unsaved > 0 && (since > 5 * 60_000 || (since > 60_000 && this.unsaved > 50) || this.unsaved > 300)) {
      this.usageSaved = Date.now(); this.unsaved = 0;
      u.rowsWritten += 2; // this save: the kv row and its primary key (unmetered cursor, counted by hand)
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('usage', ?)", JSON.stringify(u));
    }
  }
  /** The tightest of today's allowances, as a fraction of the free plan. */
  writeBudget() {
    const n = Number(this.env.HUB_DAILY_WRITE_BUDGET);
    return Number.isSafeInteger(n) && n > 0 ? n : FREE.rowsWritten;
  }
  used() { const u = this.today(); return Math.max(u.requests / FREE.requests, u.rowsRead / FREE.rowsRead, u.rowsWritten / this.writeBudget()); }
  level(): "ok" | "lean" | "shed" { const f = this.used(); return f < LEAN ? "ok" : f < SHED ? "lean" : "shed"; }
  usageView() {
    return { ...this.today(), level: this.level(), dailyWriteBudget: this.writeBudget(), dbBytes: this.ctx.storage.sql.databaseSize, free: FREE, target: TARGET,
      sockets: { owner: this.ctx.getWebSockets("owner").length, host: this.ctx.getWebSockets("host").length, worker: this.ctx.getWebSockets("worker").length } };
  }

  get(k: string): any {
    const m = this.mem.get(k);
    if (m !== undefined) return JSON.parse(m);
    const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    if (r) this.mem.set(k, r.v as string);
    return r ? JSON.parse(r.v as string) : null;
  }
  /** Writes only when the value changed. Hot keys (status, host_seen) are kept in memory and persisted at most every
   *  HOT_PERSIST_MS (longer when the budget is tight): losing a few minutes of them on eviction is harmless, the daemon re-sends. */
  set(k: string, v: unknown) {
    const s = JSON.stringify(v);
    if (this.mem.get(k) === s) return;
    if (!this.mem.has(k) && this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]?.v === s) { this.mem.set(k, s); return; }
    this.mem.set(k, s);
    if (HOT.has(k)) {
      const lvl = this.level(), every = lvl === "ok" ? HOT_PERSIST_MS : lvl === "lean" ? HOT_PERSIST_MS * 6 : Infinity;
      if (Date.now() - (this.flushed.get(k) ?? 0) < every) return;
    }
    this.flushed.set(k, Date.now());
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, s);
  }
  touchHost() { this.set("host_seen", Date.now()); }
  /** The live allow-list (this deployment's HUB_ALLOW_IPS) and the caller's IP. */
  allowView(req: Request) {
    const live = normalizeAllowList(this.env.HUB_ALLOW_IPS);
    const { nets } = parsedAllow(this.env.HUB_ALLOW_IPS);
    const ip = req.headers.get("cf-connecting-ip") ?? "";
    const entries = live ? live.split(",") : [];
    return {
      entries: entries.map((e) => ({ value: e, mine: ipAllowed(ip, parseAllowList(e).nets) })),
      on: entries.length > 0, ip, allowed: !entries.length || ipAllowed(ip, nets),
      machines: [],
    };
  }

  append(e: Partial<Ev>): Ev {
    const ev = { id: crypto.randomUUID(), ts: new Date().toISOString(), ...e } as Ev;
    this.sql.exec("INSERT INTO events (ts, json, ref) VALUES (?, ?, ?)", ev.ts, JSON.stringify(ev), typeof ev.ref === "string" ? ev.ref : null);
    if (Math.random() < 0.02) this.sql.exec("DELETE FROM events WHERE seq <= (SELECT MAX(seq) - 5000 FROM events)");
    const s = JSON.stringify(ev);
    for (const ws of this.ctx.getWebSockets("owner")) try { ws.send(s); } catch {}
    try { this.mcp.onEvent(ev); } catch (err) { console.error(`mcp: ${err}`); }
    this.pruneMedia();
    const n = this.notification(ev);
    if (n) this.ctx.waitUntil(this.pushAll(n.payload, n.urgency).catch((err) => console.error(`push: ${err}`)));
    return ev;
  }

  /** Media older than settings `media_days` (7, 14, 30 or 90; 7 by default) goes, checked at most hourly. Ids start with Date.now(). */
  pruneMedia(force = false) {
    const now = Date.now();
    if (!force && now - (this.get("media_pruned") ?? 0) < 3_600_000) return;
    this.set("media_pruned", now);
    const s = this.get("settings");
    const want = Number(s?.current?.media_days ?? s?.effective?.media_days);
    const days = [7, 14, 30, 90].includes(want) ? want : 7;
    // PK range scan on (id, n): all media ids start with a 13-digit timestamp, so ids before the cutoff form a prefix range.
    const cutoff = String(now - days * 86_400_000).padStart(13, "0") + "-";
    this.sql.exec("DELETE FROM media WHERE id >= '1000000000000-' AND id < ?", cutoff);
  }

  /** Owner→fleet inbox. */
  acked = 0;
  toInbox(item: Record<string, unknown>) {
    this.sql.exec("INSERT INTO inbox (json) VALUES (?)", JSON.stringify(item));
    for (const ws of this.ctx.getWebSockets("host")) try { ws.send('{"type":"inbox"}'); } catch {}
  }

  ownerMessage(text: string, ref?: string, attachments?: string[], thread = false, clientId?: string, channel?: string): Ev {
    if (clientId) {
      const previous = this.sql.exec("SELECT json FROM events WHERE json_extract(json, '$.client_id') = ? LIMIT 1", clientId).toArray()[0];
      if (previous) return JSON.parse(previous.json as string) as Ev;
    }
    const ev = this.append({ from: "owner", kind: "owner", text, ref, ...(clientId ? { client_id: clientId } : {}), ...(attachments?.length ? { attachments } : {}), ...(thread ? { thread } : {}), ...(channel ? { channel } : {}) });
    this.toInbox({ type: "message", event: ev });
    if (!this.hostOnline()) this.append({ from: "hub", kind: "system", text: L("Got it. The team's machines are all offline right now, this will be handled as soon as one is back.", "收到。团队的电脑暂时都不在线，上线后会马上处理。"), ref: ev.id, ...(channel ? { channel } : {}) });
    return ev;
  }

  // ---- web push
  vapidPending?: Promise<{ publicKey: string; privateJwk: Jwk }>;
  /** The VAPID key pair: HUB_VAPID_PUBLIC / HUB_VAPID_PRIVATE secrets win; without them, one is generated once and
   *  kept in kv (lazily, only on push paths). */
  async vapid(): Promise<Vapid | null> {
    const { HUB_VAPID_PUBLIC: pub, HUB_VAPID_PRIVATE: priv, HUB_OWNER_EMAIL: owner } = this.env;
    const subject = `mailto:${(owner ?? "").split(",")[0].trim() || "owner@example.com"}`;
    if (pub && priv) {
      try { return { publicKey: pub, privateJwk: JSON.parse(priv), subject }; } catch { return null; }
    }
    const stored = this.get("vapid") as { publicKey?: unknown; privateJwk?: unknown } | null;
    let k: { publicKey: string; privateJwk: Jwk } | null =
      typeof stored?.publicKey === "string" && stored.privateJwk && typeof stored.privateJwk === "object"
        ? { publicKey: stored.publicKey, privateJwk: stored.privateJwk as Jwk } : null;
    if (!k) {
      this.vapidPending ??= (async () => {
        const fresh = await newVapidKeys();
        this.set("vapid", fresh);
        return fresh;
      })().finally(() => { this.vapidPending = undefined; });
      k = await this.vapidPending;
    }
    return { publicKey: k.publicKey, privateJwk: k.privateJwk, subject };
  }

  /** Which events become a phone notification, honoring settings.current.notify_prefs. */
  notification(ev: Ev): { payload: Record<string, unknown>; urgency: "normal" | "high" } | null {
    const kind = ev.kind;
    const note = notificationFor(ev, (this.get("settings")?.current?.notify_prefs ?? {}) as NotifyRules);
    if (!note) return null;
    const ref = typeof ev.ref === "string" ? ev.ref : undefined;
    const opts = Array.isArray(ev.options) ? (ev.options as unknown[]).map((o) => String(o).slice(0, 20)).slice(0, 3) : [];
    const decisions = (this.get("status")?.decisions ?? []) as { held?: boolean }[];
    return {
      urgency: kind === "decision" || kind === "login" ? "high" : "normal",
      payload: {
        ...note,
        ref, kind, options: kind === "decision" || kind === "menu" ? opts : [],
        url: ref ? `/?ref=${encodeURIComponent(ref)}` : "/", tag: ref ?? kind,
        badge: decisions.filter((d) => !d.held).length,
      },
    };
  }

  async pushAll(payload: unknown, urgency: "normal" | "high", only?: string) {
    const v = await this.vapid();
    if (!v) return { sent: 0, removed: 0, error: "vapid not configured" };
    const rows = only ? this.sql.exec("SELECT * FROM push_subs WHERE session = ?", only).toArray() : this.sql.exec("SELECT * FROM push_subs").toArray();
    let sent = 0, removed = 0;
    await Promise.all(rows.map(async (r) => {
      const sub: PushSub = { endpoint: r.endpoint as string, keys: { p256dh: r.p256dh as string, auth: r.auth as string } };
      const tag = (payload as { tag?: string }).tag;
      const st = await sendPush(sub, payload, v, { ttl: 86400, urgency, topic: tag }).catch(() => 0);
      if (st === 404 || st === 410) { this.sql.exec("DELETE FROM push_subs WHERE endpoint = ?", sub.endpoint); removed++; }
      else if (st >= 200 && st < 300) sent++;
      else console.error(`push ${new URL(sub.endpoint).host}: HTTP ${st}`);
    }));
    return { sent, removed, total: rows.length };
  }

  async push(p: string, req: Request, who: AuthedWho): Promise<Response> {
    if (p === "/api/push/vapid") { const v = await this.vapid(); return v ? json({ publicKey: v.publicKey }) : json({ error: "push not configured" }, 503); }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = (await req.json().catch(() => ({}))) as any;
    const owner = who === "machine" ? null : who;
    if (!owner) return json({ error: "owner session required" }, 403);
    if (p === "/api/push/answer") {
      const ref = typeof b?.ref === "string" ? b.ref.trim() : "", answer = typeof b?.answer === "string" ? b.answer.trim() : "";
      if (!ref || !answer) return json({ error: "ref and answer required" }, 400);
      return json(this.ownerMessage(`${ref} ${answer}`, ref));
    }
    if (p === "/api/push/subscribe") {
      const s = b?.subscription;
      if (typeof s?.endpoint !== "string" || !/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(s.endpoint) || typeof s?.keys?.p256dh !== "string" || typeof s?.keys?.auth !== "string")
        return json({ error: "invalid subscription" }, 400);
      this.sql.exec(`INSERT INTO push_subs (endpoint, session, p256dh, auth, label, created) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET session = excluded.session, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`,
        s.endpoint, owner.session, s.keys.p256dh, s.keys.auth, String(b.device_label ?? "").slice(0, 80), Date.now());
      return json({ ok: true });
    }
    if (p === "/api/push/unsubscribe") {
      this.sql.exec("DELETE FROM push_subs WHERE endpoint = ? AND session = ?", String(b?.endpoint ?? ""), owner.session);
      return json({ ok: true });
    }
    if (p === "/api/push/test") {
      const r = await this.pushAll({ title: "Noop", body: L("Test notification: phone push is working.", "测试通知：手机推送已开通。"), kind: "notice", url: "/", tag: "test", options: [], badge: 0 }, "normal", owner.session);
      return json({ ok: true, ...r });
    }
    return json({ error: "not found" }, 404);
  }

  hostOnline() { if (this.ctx.getWebSockets("host").length) return true; const seen = this.get("host_seen"); return !!seen && Date.now() - seen < STALE_MS; }
  /** The primary pushes live agent activity only while someone looks: tell it when that changes. */
  tellWatchers() {
    const n = this.ctx.getWebSockets("owner").filter((ws) => ws.readyState === WebSocket.OPEN).length;
    for (const ws of this.ctx.getWebSockets("host")) try { ws.send(JSON.stringify({ type: "watchers", n })); } catch {}
  }
  /** Owner clients that asked for status frames (?v=2) get the dashboard pushed instead of polling for it. */
  wakeWorkers(rev: number, paths: string[], excludeActor?: string) {
    if (this.level() === "shed") return;
    const wakePaths = paths.filter(isWorkerWakePath);
    if (!wakePaths.length) return;
    const msg = JSON.stringify({ type: "wake", rev, paths: wakePaths.slice(0, 10) });
    const skipTag = excludeActor && HOST_NAME.test(excludeActor) ? `w:${excludeActor}` : "";
    for (const ws of this.ctx.getWebSockets("worker")) {
      if (skipTag && this.ctx.getTags(ws).includes(skipTag)) continue;
      try { ws.send(msg); } catch {}
    }
  }
  pushStatus() {
    const s = JSON.stringify({ $status: this.statusView() });
    for (const ws of this.ctx.getWebSockets("v2")) try { ws.send(s); } catch {}
  }
  pushPrs() {
    const prs = this.get("prs");
    if (!prs) return;
    const s = JSON.stringify({ $prs: prs });
    for (const ws of this.ctx.getWebSockets("v2")) try { ws.send(s); } catch {}
  }

  // ---- auth
  /** Bearer header, or `?token=` only on WebSocket paths and GET /media/* (an <img> cannot send headers). */
  credential(req: Request, url: URL) {
    const h = req.headers.get("authorization") ?? "";
    if (h.startsWith("Bearer ")) return h.slice(7).trim();
    const q = url.searchParams.get("token") ?? "";
    if (!q) return "";
    const p = url.pathname;
    const wsPath = p === "/api/stream" || p === "/api/host/stream" || p === "/api/term" || p === "/api/term/pipe" || p === "/api/term/host" || p === "/api/screen" || p === "/api/screen/pipe" || p === "/api/screen/host";
    const mediaGet = req.method === "GET" && p.startsWith("/media/");
    return wsPath || mediaGet ? q : "";
  }
  async credentialTag(req: Request, url: URL): Promise<string> {
    return "k:" + (await sha256(this.credential(req, url) ?? "")).slice(0, 32);
  }
  /** The owner allow-list (HUB_OWNER_EMAIL). Empty only before email is set up, when codes are shown by `noop login`. */
  owners() { return (this.env.HUB_OWNER_EMAIL ?? "").split(",").map(normEmail).filter(Boolean); }
  ownerOk(email: unknown) { const o = this.owners(); return !o.length || o.includes(normEmail(email)); }
  /** "machine" for HUB_TOKEN or a machine token, the session for an owner session, null otherwise. A session whose email
   *  left the allow-list, or that went unused for SESSION_IDLE_MS, is deleted on sight. `deny` says why a machine token
   *  was refused (missing / bad DPoP proof, unbound token under HUB_DPOP=require). */
  async who(req: Request, url: URL): Promise<"machine" | { session: string; scope: "owner" | "mcp" } | null> { return (await this.whoEx(req, url)).who; }
  async whoEx(req: Request, url: URL): Promise<{ who: "machine" | { session: string; scope: "owner" | "mcp" } | null; deny?: Response }> {
    const t = this.credential(req, url);
    if (!t) return { who: null };
    if (sameStr(t, this.env.HUB_TOKEN)) return { who: "machine" };
    if (MACHINE_TOKEN.test(t)) {
      const mw = await machineWho(this.sql, t, (o) => this.originAlive(o), (jkt) => this.dpopGate(req, url, t, jkt));
      if (!mw) { this.closeSockets([await sha256(t)], "token revoked"); return { who: null }; }
      return "deny" in mw ? { who: null, deny: mw.deny } : { who: "machine" };
    }
    return { who: await this.sessionWho(t) };
  }
  mode() { return dpopMode(this.env.HUB_DPOP); }
  /** Unbound-token uses seen since this isolate started (HUB_DPOP=warn), for the 2fa status. */
  dpopWarnings = 0;
  /** Persisted replay cache for mutating / WebSocket / step-up requests. */
  jtis = new JtiCache(JTI_TTL_MS, 5000, {
    has: (id, since) => this.sql.exec("SELECT 1 FROM dpop_jti WHERE id = ? AND at > ?", id, since).toArray().length > 0,
    put: (id, at) => { this.sql.exec("INSERT OR REPLACE INTO dpop_jti (id, at) VALUES (?, ?)", id, at); },
    purge: (before) => { this.sql.exec("DELETE FROM dpop_jti WHERE at <= ?", before); },
  });
  /** Memory-only replay cache for read-only GETs (no SQLite writes on dashboard polling). */
  jtisMem = new JtiCache(JTI_TTL_MS, 5000);
  /** Refuses a machine token whose DPoP proof is missing or wrong. Bound tokens need a proof unless HUB_DPOP=off; plain
   *  tokens pass under off/warn (warn counts and logs them) and are refused under require. WebSocket upgrades are checked
   *  here too: machine clients send the header on the handshake (htm is GET). */
  async dpopGate(req: Request, url: URL, token: string, jkt: string | null): Promise<Response | null> {
    const mode = this.mode();
    if (mode === "off") return null;
    const refuse = (code: string, message: string) => Response.json({ error: message, code, mode }, { status: 401, headers: { "www-authenticate": `DPoP error="invalid_dpop_proof"`, "cache-control": "no-store" } });
    if (!jkt) {
      if (mode === "require") return refuse("dpop_unbound", L("This machine token is not bound to a device key and HUB_DPOP=require: run `noop init` again to get a bound token.", "这个机器令牌没有绑定设备密钥，而 HUB_DPOP=require：请重新运行 `noop init` 获取绑定的令牌。"));
      this.dpopWarnings++;
      console.warn(`dpop: unbound machine token used (${req.method} ${url.pathname}, host ${(req.headers.get("x-noop-host") ?? "?").slice(0, 60)})`);
      return null;
    }
    const persistent = req.method !== "GET" || req.headers.get("upgrade") === "websocket" || url.pathname === "/api/host/export";
    try { await checkRequest(persistent ? this.jtis : this.jtisMem, req.headers.get("dpop"), { method: req.method, url, token }, jkt); return null; }
    catch (e) { if (e instanceof DpopError) return refuse(e.code, e.message); throw e; }
  }
  async sessionWho(t: string): Promise<{ session: string; scope: "owner" | "mcp" } | null> {
    if (!/^[0-9a-f]{64}$/.test(t)) return null;
    const id = await sha256(t); // store only hashes of session ids
    const r = this.sql.exec("SELECT last_seen, email, ua, scope FROM sessions WHERE id = ?", id).toArray()[0];
    if (!r) return null;
    const now = Date.now();
    if (!this.ownerOk(r.email) || now - (r.last_seen as number) > SESSION_IDLE_MS) {
      this.revokeSession(id, "session expired");
      return null;
    }
    if (now - (r.last_seen as number) > SEEN_EVERY) this.sql.exec("UPDATE sessions SET last_seen = ? WHERE id = ?", now, id);
    const scope = r.scope === "mcp" || (r.scope == null && String(r.ua ?? "").startsWith("mcp:")) ? "mcp" : "owner";
    return { session: id, scope };
  }

  /** Close every socket tagged `k:<hash prefix>` for these session/machine-token ids (and terminal peers). */
  closeSockets(ids: string[], reason: string) {
    for (const id of new Set(ids)) {
      for (const ws of this.ctx.getWebSockets("k:" + id.slice(0, 32))) {
        const tags = this.ctx.getTags(ws);
        if (tags.some((t) => t.startsWith("ts:"))) closePeers(this.termSockets, ws, reason);
        try { ws.close(1008, reason); } catch {}
      }
    }
  }
  /** Drop a login, its push subscriptions, connector refresh tokens and every machine token it minted. */
  revokeSession(session: string, reason: string) {
    const tokens = this.sql.exec("SELECT id FROM machine_tokens WHERE origin = ?", session).toArray().map((r) => String(r.id));
    this.closeSockets([session, ...tokens], reason);
    this.sql.exec("DELETE FROM sessions WHERE id = ?", session);
    this.sql.exec("DELETE FROM push_subs WHERE session = ?", session);
    this.sql.exec("DELETE FROM oauth_refresh WHERE session = ?", session);
    revokeMachinesOf(this.sql, session);
  }

  /** Is the session that minted a machine token still there, within the idle limit and on the allow-list? */
  originAlive(id: string): boolean {
    const r = this.sql.exec("SELECT last_seen, email FROM sessions WHERE id = ?", id).toArray()[0];
    return !!r && this.ownerOk(r.email) && Date.now() - (r.last_seen as number) <= SESSION_IDLE_MS;
  }
  /** True for HUB_TOKEN itself: the root credential, which a machine token minted by /api/host/join is not. */
  isRoot(req: Request, url: URL) { return sameStr(this.credential(req, url), this.env.HUB_TOKEN); }
  /** After a step-up for a bulk operation (export / import page through many requests) the same token may carry on briefly. */
  stepGrants = new Map<string, number>();
  /** Sliding: each use pushes the expiry out again, so a long import (reset, then many pages) is never cut off half way by
   *  the clock, only by 90 s of silence. Expired entries are dropped on every touch. */
  grantUse(key: string, now: number, set = false): boolean {
    for (const [k, at] of this.stepGrants) if (at <= now) this.stepGrants.delete(k);
    if (!set && !this.stepGrants.has(key)) return false;
    this.stepGrants.set(key, now + 90_000);
    return true;
  }
  /** Tables a step-up may not export or import: sign-in state, credentials, the 2FA seed (kv), sealed secrets, OAuth and guests. Only HUB_TOKEN reaches them. */
  stepUpDenied(table: string) { return /^(kv|sessions|machine_tokens|secrets|mcp_oauth|mcp_oauth_pending|auth_codes|auth_sends|push_subs|guests|guest_codes|mcp_sessions|mcp_events|dpop_jti)$|^oauth_/.test(table); }
  /** Failed step-up codes per machine token (10 an hour), kept apart from the sign-in counter: a compromised host must not be able to lock the owner out. */
  stepFailed(id: string, now: number, bump = 0): number {
    const all = (this.get("step_fails") ?? {}) as Record<string, { n: number; at: number }>;
    for (const [k, v] of Object.entries(all)) if (now - v.at > 3600_000) delete all[k];
    const cur = all[id] ?? { n: 0, at: now };
    if (bump) { cur.n = Math.max(0, cur.n + bump); if (bump > 0 && !all[id]) cur.at = now; all[id] = cur; if (cur.n === 0) delete all[id]; this.set("step_fails", all); }
    return cur.n;
  }
  /** Gate for the root-only operations (binding 2FA, revoke-sessions, export, import, rekey). Null = allowed.
   *  HUB_TOKEN passes, as always. Otherwise a machine token (DPoP-checked already by who(); when HUB_DPOP is not off it must
   *  be a bound one) that sends `X-Noop-Totp: <code>`, a fresh code of the already-bound 2FA (steps advance, so a code works
   *  once). The very first 2FA binding stays root-only: with no authenticator bound there is nothing to step up with. */
  async isRootOrStepUp(req: Request, url: URL, op: string): Promise<Response | null> {
    if (this.isRoot(req, url)) return null;
    const deny = (error: string, code = "step_up", status = 403) => json({ error, code }, status);
    const token = this.credential(req, url);
    const jkt = await machineJkt(this.sql, token);
    if (jkt === undefined) return deny(L("This needs the root machine key (HUB_TOKEN), not a joined machine's token", "这个操作需要根机器密钥（HUB_TOKEN），加入的机器自己的令牌不行"));
    const tf = this.totp();
    if (!tf) return deny(L("No 2FA is bound yet, so only the root machine key (HUB_TOKEN) can do this: bind 2FA with it first", "还没有绑定两步验证，现在只有根机器密钥（HUB_TOKEN）能做这个操作：先用它绑定两步验证"), "totp_required");
    if (this.mode() !== "off" && !jkt) return deny(L("A step-up needs a DPoP-bound machine token; this one is not bound (run `noop init` again)", "提权需要绑定了 DPoP 密钥的机器令牌；这个令牌没有绑定（请重新运行 `noop init`）"), "dpop_unbound");
    const id = await sha256(token), now = Date.now();
    if ((op === "export" || op === "import") && this.grantUse(`${op}:${id}`, now)) return null;
    const hdr = req.headers.get("x-noop-totp");
    if (!hdr) return deny(L("This needs the root machine key (HUB_TOKEN), or a bound machine token with a fresh 2FA code in the X-Noop-Totp header", "这个操作需要根机器密钥（HUB_TOKEN），或绑定的机器令牌加上 X-Noop-Totp 请求头里的新两步验证码"), "totp_required");
    if (this.stepFailed(id, now) >= STEP_FAILS_PER_HOUR) return deny(L("Too many wrong step-up codes from this machine token, try again in an hour", "这个机器令牌的提权验证码错误次数太多，一小时后再试"), "locked", 429);
    this.stepFailed(id, now, 1); // reserve the attempt before the await so parallel guesses all count
    const step = await totpMatch(tf.secret, hdr, tf.last ?? -1);
    const host = req.headers.get("x-noop-host") ?? L("a host holding a machine token", "持有机器令牌的主机");
    if (step == null || (this.totp()?.last ?? -1) >= step) {
      const origin = this.origin(req);
      this.alert({ level: "warn", title: L("Wrong 2FA code for a step-up", "提权的两步验证码错误"), lead: L(`A machine token asked for a root operation (${op}) with a wrong or reused 2FA code.`, `有机器令牌用错误或已用过的两步验证码申请根操作（${op}）。`),
        facts: [[L("By", "操作方"), host], ...origin.facts], ua: origin.ua, advice: [L("If this was not you, a machine token is in someone else's hands: revoke sessions from a host with the root key.", "如果不是你本人：机器令牌可能被别人拿到，请在持有根密钥的主机上撤销所有登录。")] });
      return deny(L("The 2FA code is wrong (or already used)", "两步验证码不对（或已用过）"), "totp");
    }
    this.stepFailed(id, now, -1); // right code: give the reserved attempt back
    this.set("totp", { ...this.totp()!, last: step });
    if (op === "export" || op === "import") this.grantUse(`${op}:${id}`, now, true);
    this.alert({ level: "info", title: L("Root operation by step-up", "用提权完成了根操作"), facts: [[L("By", "操作方"), host], [L("Operation", "操作"), op]], advice: [] });
    return null;
  }

  async auth(p: string, req: Request): Promise<Response> {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const body = (await req.json().catch(() => null)) as { email?: unknown; code?: unknown } | null;
    const now = Date.now();
    if (p === "/api/auth/start") {
      const email = normEmail(body?.email);
      if (!validEmail(email)) return json({ error: "invalid email" }, 400);
      const owners = this.owners();
      // No email set up yet: the code is shown on the owner's own machine instead (`noop login`, needs the machine key).
      const send = this.mailer(), cli = !send;
      const isOwner = owners.includes(email) || (cli && !owners.length);
      // Only the allow-list may sign in: anyone else is told so at once, with no code, no mail and no row written.
      if (!isOwner) return json({ error: L("This email is not allowed to log in", "这个邮箱不允许登录") }, 403);
      if (!this.totp()) return json({ error: "totp_not_setup", message: TOTP_MISSING() }, 403); // no mail for a sign-in that can't finish
      this.sql.exec("DELETE FROM auth_sends WHERE ts < ?", now - 3600_000);
      const recent = this.sql.exec("SELECT COUNT(*) AS n FROM auth_sends WHERE email = ? AND ts > ?", email, now - RESEND_MS).toArray()[0]?.n as number;
      if (recent) return json({ error: L("Wait a minute before requesting another code", "请稍等一分钟再重新获取验证码") }, 429);
      const sent = this.sql.exec("SELECT COUNT(*) AS n FROM auth_sends WHERE sent = 1").toArray()[0]?.n as number;
      if (sent >= SENDS_PER_HOUR) return json({ error: L("Too many codes sent, try again in an hour", "验证码发送太频繁，请一小时后再试") }, 429);
      this.sql.exec("INSERT INTO auth_sends (email, ts, sent) VALUES (?, ?, ?)", email, now, isOwner ? 1 : 0);
      const code = newCode();
      this.sql.exec("INSERT OR REPLACE INTO auth_codes (email, hash, expires, attempts) VALUES (?, ?, ?, 0)", email, await sha256(`${email}:${code}`), now + CODE_TTL);
      if (cli) { this.set("cli_code", { email, code, expires: now + CODE_TTL }); return json({ ok: true, delivery: "cli" }); }
      try {
        const mail = loginCodeMail(code);
        await send!(email, mail.subject, mail.text, mail.html);
      } catch (err) {
        console.error(`auth mail failed: ${err}`);
        this.sql.exec("DELETE FROM auth_codes WHERE email = ?", email);
        return json({ error: L("Sending the code email failed, try again later", "验证码邮件发送失败，请稍后再试") }, 502);
      }
      return json({ ok: true });
    }
    if (p === "/api/auth/verify") {
      const r = await this.checkCode(body?.email, body?.code, (body as { totp?: unknown } | null)?.totp, { req, via: L("App / browser login", "App / 浏览器登录") });
      if (!r.email) return json({ error: r.error }, r.status ?? 401);
      return json({ session: await this.newSession(r.email, req.headers.get("user-agent") ?? "") });
    }
    if (p === "/api/auth/logout") {
      const w = await this.who(req, new URL(req.url));
      if (w && w !== "machine") this.revokeSession(w.session, "logged out");
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }

  // ------------------------------------------------------------ MCP OAuth (mcp-oauth.ts)
  mcpHttpServer(name: string) {
    const st = this.get("settings") as { current?: { mcp_servers?: unknown } } | undefined;
    return mcpServers(st?.current?.mcp_servers).find((s) => s.name === name && s.type === "http");
  }
  /** The keys values are sealed with: HUB_TOKEN, plus SECRETS_KEK when the deployment has one. */
  keys() { return { token: this.env.HUB_TOKEN, kek: this.env.SECRETS_KEK || undefined }; }
  /** Opens a stored value; a legacy one (HUB_TOKEN-keyed) is re-sealed under the KEK on the way when there is one (best effort). */
  async openSealed(table: "secrets" | "mcp_oauth", name: string, aad: string, sealed: string): Promise<string | null> {
    const v = await unseal(this.keys(), aad, sealed);
    if (v !== null && this.env.SECRETS_KEK && isLegacySealed(sealed)) {
      try { this.sql.exec(`UPDATE ${table} SET sealed = ? WHERE name = ? AND sealed = ?`, await seal(this.keys(), aad, v), name, sealed); } catch { /* next read retries */ }
    }
    return v;
  }
  /** Re-seals every legacy value under the KEK. `remaining` counts values that do not open with the current keys. Never logs values. */
  async rekey(): Promise<{ secrets: number; mcp_oauth: number; remaining: number }> {
    const n = { secrets: 0, mcp_oauth: 0, remaining: 0 };
    for (const [table, aad] of [["secrets", (name: string) => name], ["mcp_oauth", (name: string) => `mcp-oauth:${name}`]] as const) {
      for (const r of this.sql.exec(`SELECT name, sealed FROM ${table}`).toArray()) {
        const sealed = r.sealed as string, v = await unseal(this.keys(), aad(r.name as string), sealed);
        if (v === null) { n.remaining++; continue; } // unreadable with the current keys (a replaced KEK shows up here too)
        if (!isLegacySealed(sealed)) continue;
        const name = r.name as string;
        for (let attempt = 0, cur = sealed, val: string = v; ; attempt++) {
          const next = await seal(this.keys(), aad(name), val);
          this.sql.exec(`UPDATE ${table} SET sealed = ? WHERE name = ? AND sealed = ?`, next, name, cur);
          if (this.sql.exec(`SELECT 1 FROM ${table} WHERE name = ? AND sealed = ?`, name, next).toArray().length) { n[table]++; break; }
          // the conditional update missed (concurrent reseal, replace or delete): classify what the row holds now
          const now = this.sql.exec(`SELECT sealed FROM ${table} WHERE name = ?`, name).toArray()[0]?.sealed as string | undefined;
          if (now === undefined) break; // deleted
          const nv = await unseal(this.keys(), aad(name), now);
          // the decrypt awaited (the input gate is open): the row may have changed again, so classify what it holds now
          const again = this.sql.exec(`SELECT sealed FROM ${table} WHERE name = ?`, name).toArray()[0]?.sealed as string | undefined;
          if (again === undefined) break; // deleted meanwhile
          if (again !== now) { if (attempt >= 3) { n.remaining++; break; } cur = again; const v2 = await unseal(this.keys(), aad(name), again); if (v2 === null) { n.remaining++; break; } if (!isLegacySealed(again)) break; val = v2; continue; }
          if (nv === null) { n.remaining++; break; }
          if (!isLegacySealed(now)) break; // someone else already resealed it
          if (attempt >= 3) { n.remaining++; break; } // still racing: do not report a rotation-safe zero
          cur = now; val = nv;
        }
      }
    }
    return n;
  }
  mcpOAuthNames(): string[] {
    return this.sql.exec("SELECT name FROM mcp_oauth").toArray().map((r) => r.name as string);
  }
  async mcpOAuthRead(name: string): Promise<OAuthState | null> {
    const r = this.sql.exec("SELECT sealed FROM mcp_oauth WHERE name = ?", name).toArray()[0];
    const v = r ? await this.openSealed("mcp_oauth", name, `mcp-oauth:${name}`, r.sealed as string) : null;
    try { return v ? (JSON.parse(v) as OAuthState) : null; } catch { return null; }
  }
  async mcpOAuthWrite(name: string, s: OAuthState) {
    this.sql.exec("INSERT OR REPLACE INTO mcp_oauth (name, sealed, updated) VALUES (?, ?, ?)", name, await seal(this.keys(), `mcp-oauth:${name}`, JSON.stringify(s)), new Date().toISOString());
  }
  /** The access token to hand a machine now (refreshed when it ends soon), or null. */
  async mcpOAuthToken(name: string): Promise<string | null> {
    const s = await this.mcpOAuthRead(name);
    if (!s?.tokens) return null;
    const { tokens, changed } = await freshTokens(fetch, s);
    if (changed && tokens) await this.mcpOAuthWrite(name, { ...s, tokens });
    return tokens?.access_token ?? null;
  }
  /** What the app shows: signed in or not, until when; never a token. */
  async mcpOAuthList() {
    const out: { name: string; signed_in: boolean; expires_at?: number; renewable: boolean; updated: string }[] = [];
    for (const r of this.sql.exec("SELECT name, updated FROM mcp_oauth ORDER BY name").toArray()) {
      const s = await this.mcpOAuthRead(r.name as string);
      const t = s?.tokens;
      out.push({ name: r.name as string, signed_in: !!t && (!t.expires_at || t.expires_at > Date.now() || !!t.refresh_token), ...(t?.expires_at ? { expires_at: t.expires_at } : {}), renewable: !!t?.refresh_token, updated: r.updated as string });
    }
    return out;
  }
  async mcpOAuthStart(name: string, origin: string): Promise<Response> {
    const server = this.mcpHttpServer(name);
    if (!server?.url) return json({ error: L("No remote MCP server with that name", "没有这个名称的远程 MCP 服务") }, 404);
    const redirect = `${origin}/api/mcp-oauth/callback`;
    const found = await discover(fetch, server.url);
    if (!found) return json({ error: L("This server does not support signing in with OAuth", "这个服务不支持 OAuth 登录") }, 422);
    const prev = await this.mcpOAuthRead(name);
    // reuse the registered client while the server's endpoints are unchanged
    const client = prev && prev.meta.token_endpoint === found.meta.token_endpoint ? prev.client : await register(fetch, found.meta, redirect);
    if (!client) return json({ error: L("This server does not allow registering Noop as a client", "这个服务不允许 Noop 自动注册为客户端") }, 422);
    const s: OAuthState = { meta: found.meta, resource: found.resource, client, ...(prev?.tokens ? { tokens: prev.tokens } : {}) };
    await this.mcpOAuthWrite(name, s);
    const state = randomToken(), verifier = randomToken(48);
    this.sql.exec("DELETE FROM mcp_oauth_pending WHERE created < ?", Date.now() - PENDING_TTL_MS);
    this.sql.exec("INSERT INTO mcp_oauth_pending (state, name, verifier, created) VALUES (?, ?, ?, ?)", state, name, verifier, Date.now());
    return json({ url: authorizeUrl(s, redirect, state, await pkceChallenge(verifier)) });
  }
  async mcpOAuthCallback(url: URL): Promise<Response> {
    const fail = (text: string) => callbackPage(false, L("Sign-in failed", "登录失败"), text);
    const state = url.searchParams.get("state") ?? "";
    const row = this.sql.exec("SELECT name, verifier, created FROM mcp_oauth_pending WHERE state = ?", state).toArray()[0];
    this.sql.exec("DELETE FROM mcp_oauth_pending WHERE state = ?", state); // one use
    if (!row || Date.now() - (row.created as number) > PENDING_TTL_MS) return fail(L("This sign-in link expired. Start again from Noop.", "登录链接已失效，请回到 Noop 重新开始。"));
    const name = row.name as string;
    const code = url.searchParams.get("code");
    if (!code) return fail(url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? L("No authorization code", "没有收到授权码"));
    const s = await this.mcpOAuthRead(name);
    if (!s) return fail(L("Start again from Noop.", "请回到 Noop 重新开始。"));
    const tokens = await tokenRequest(fetch, s, { grant_type: "authorization_code", code, redirect_uri: `${url.origin}/api/mcp-oauth/callback`, code_verifier: row.verifier as string });
    if (!tokens) return fail(L("The server did not issue a token.", "服务没有签发令牌。"));
    await this.mcpOAuthWrite(name, { ...s, tokens });
    this.append({ from: "hub", kind: "notice", text: L(`Signed in to MCP server ${name}; every machine uses it from its next task.`, `已登录 MCP 服务 ${name}，各机器下一个任务起即可使用。`) });
    return callbackPage(true, L(`Signed in to ${name}`, `已登录 ${name}`), L("Every machine can use it now. You can close this page.", "所有机器都可以使用了，可以关闭这个页面。"));
  }

  /** Once a day, the usage counts to NsMetry (telemetry.ts), only when explicitly opted in. */
  report = new DailyReport({
    enabled: () => telemetryOn(this.env.HUB_TELEMETRY),
    build: () => this.env.NOOP_BUILD || "unknown",
    lastDay: () => String(this.get("nsmetry_day") ?? ""),
    markDay: (day) => this.set("nsmetry_day", day),
    installId: () => {
      const id = this.get("nsmetry_id");
      if (typeof id === "string") return id;
      const fresh = crypto.randomUUID();
      this.set("nsmetry_id", fresh);
      return fresh;
    },
    seen: () => ({
      machines: ((this.get("status")?.hosts ?? []) as unknown[]).length,
      // the sessions table holds a handful of rows (one per signed-in device); read once a day
      sessions: this.sql.exec("SELECT ua, scope FROM sessions WHERE last_seen > ?", Date.now() - 86_400_000).toArray()
        .map((r) => ({ ua: String(r.ua ?? ""), scope: r.scope == null ? null : String(r.scope) })),
    }),
    post: (body) => fetch(NSMETRY_URL, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }).then((r) => r.status),
  });

  async fetch(req: Request): Promise<Response> {
    try { return await this.handle(req); } finally {
      this.settle(1, routeKey(req));
      const send = this.report.tick();
      if (send) this.ctx.waitUntil(send);
    }
  }

  /** Public routes: no credential yet (login, OAuth callback). */
  private publicRoutes(): PublicRoute[] {
    return [
      { path: (p) => p.startsWith("/api/auth/"), access: "public", handle: (c) => this.auth(c.p, c.req) },
      { methods: ["POST"], path: "/api/guest/join", access: "public", handle: (c) => guestJoin(this.sql, c.req, (text) => { this.append({ from: "hub", kind: "notice", text }); }) },
      { methods: ["GET"], path: "/api/mcp-oauth/callback", access: "public", handle: (c) => this.mcpOAuthCallback(c.url) },
    ];
  }

  /** Declarative route table: every protected route carries its explicit auth policy. */
  private routes(): AuthedRoute[] {
    return [
      // push: vapid key is readable by any authenticated client; every mutating route is owner-only
      { methods: ["GET"], path: "/api/push/vapid", access: "any", handle: (c) => this.push(c.p, c.req, c.who) },
      { methods: ["POST"], path: "/api/push/answer", access: "owner", handle: (c) => this.push(c.p, c.req, c.who) },
      { methods: ["POST"], path: "/api/push/subscribe", access: "owner", handle: (c) => this.push(c.p, c.req, c.who) },
      { methods: ["POST"], path: "/api/push/unsubscribe", access: "owner", handle: (c) => this.push(c.p, c.req, c.who) },
      { methods: ["POST"], path: "/api/push/test", access: "owner", handle: (c) => this.push(c.p, c.req, c.who) },
      { path: (p) => p.startsWith("/api/push/"), access: "any", handle: (c) => this.push(c.p, c.req, c.who) },
      // guest administration (role rules inside guestsAdmin)
      { path: (p) => p === "/api/guests" || p.startsWith("/api/guests/"), access: "any", handle: async (c) => (await guestsAdmin(this.sql, c.req, c.url, c.who === "machine" ? "machine" : "owner")) ?? json({ error: "not found" }, 404) },
      // files: read-only owner/machine views, machine sync endpoints, owner history/revert
      { methods: ["GET"], path: "/api/files/list", access: "any", handle: (c) => handleReadFiles(this.sql, c.url) ?? json({ error: "not found" }, 404) },
      { methods: ["GET"], path: "/api/files/read", access: "any", handle: (c) => handleReadFiles(this.sql, c.url) ?? json({ error: "not found" }, 404) },
      { methods: ["POST"], path: "/api/files/commit", access: "machine", handle: (c) => this.filesRoute(c) },
      { methods: ["GET"], path: "/api/files/changes", access: "machine", handle: (c) => this.filesRoute(c) },
      { methods: ["GET"], path: "/api/files/history", access: "owner", handle: (c) => this.filesRoute(c) },
      { methods: ["POST"], path: "/api/files/revert", access: "owner", handle: (c) => this.filesRoute(c) },
      { path: (p) => p.startsWith("/api/files/"), access: "machine", handle: (c) => this.filesRoute(c) },
      // host: 2FA, join, root operations, state, sockets, inbox
      { methods: ["GET"], path: "/api/host/2fa", access: "machine", handle: (c) => this.host2fa(c) },
      { methods: ["POST"], path: "/api/host/2fa/setup", access: "root_or_stepup", step: "2fa", handle: (c) => this.host2fa(c) },
      { methods: ["POST"], path: "/api/host/2fa/confirm", access: "root_or_stepup", step: "2fa", handle: (c) => this.host2fa(c) },
      { path: (p) => p.startsWith("/api/host/2fa/"), access: "root_or_stepup", step: "2fa", handle: (c) => this.host2fa(c) },
      { path: "/api/host/login-code", access: "machine", handle: (c) => { const code = this.get("cli_code"); return code && code.expires > Date.now() ? json(code) : json({ error: "no pending code" }, 404); } },
      { methods: ["POST"], path: "/api/host/join", access: "owner", handle: (c) => this.hostJoin(c) },
      { methods: ["POST"], path: "/api/host/revoke-sessions", access: "root_or_stepup", step: "revoke-sessions", handle: (c) => this.revokeAll(c) },
      { methods: ["GET"], path: "/api/host/export", access: "root_or_stepup", step: "export", handle: (c) => this.hostExport(c) },
      { methods: ["POST"], path: "/api/host/import", access: "root_or_stepup", step: "import", handle: (c) => this.hostImport(c) },
      { methods: ["POST"], path: "/api/host/rekey", access: "root_or_stepup", step: "rekey", handle: (c) => this.hostRekey(c) },
      { methods: ["PUT"], path: "/api/host/state", access: "machine", handle: (c) => this.hostState(c) },
      { methods: ["PUT"], path: "/api/host/prs", access: "machine", handle: (c) => this.hostPrs(c) },
      { methods: ["GET"], path: "/api/host/stream", access: "machine", handle: (c) => this.hostStream(c) },
      { path: "/api/host/inbox", access: "machine", handle: (c) => this.hostInbox(c) },
      // terminals (term() enforces machine/owner roles per sub-route)
      { path: (p) => p === "/api/term" || p.startsWith("/api/term/"), access: "any", handle: (c) => this.term(c.p, c.m, c.req, c.url, c.who) },
      { path: (p) => p === "/api/screen" || p.startsWith("/api/screen/"), access: "any", handle: (c) => this.screen(c.p, c.m, c.req, c.url, c.who) },
      // owner stream and owner/machine content
      { methods: ["GET"], path: "/api/stream", access: "owner", handle: (c) => this.openOwnerStream(c) },
      { methods: ["GET"], path: "/api/usage", access: "any", handle: () => json(this.usageView()) },
      { path: "/api/feed", access: "any", handle: (c) => this.feed(c) },
      { methods: ["POST"], path: "/api/messages", access: "owner", handle: (c) => this.messages(c) },
      { methods: ["POST"], path: "/api/uploads", access: "owner", handle: (c) => this.uploads(c) },
      { methods: ["POST"], path: "/api/media", access: "machine", handle: (c) => this.mediaUpload(c) },
      { path: (p) => p.startsWith("/media/"), access: "any", handle: (c) => this.mediaGet(c) },
      { path: "/api/status", access: "any", handle: () => json(this.statusView()) },
      { methods: ["GET"], path: "/api/prs", access: "any", handle: () => json(this.get("prs") ?? { items: [], repos: [], updatedAt: "", ops: [] }) },
      { methods: ["POST"], path: (p) => p === "/api/prs/refresh" || p === "/api/prs/detail" || p === "/api/prs/merge" || p === "/api/prs/title" || p === "/api/prs/override" || p === "/api/prs/action", access: "owner", handle: (c) => this.prsPost(c) },
      // allow-list (read-only on the Worker)
      { methods: ["GET"], path: "/api/allow-ips", access: "any", handle: (c) => json(this.allowView(c.req)) },
      { methods: ["PUT"], path: "/api/allow-ips", access: "any", handle: async (c) => { await c.req.text().catch(() => ""); return json({ error: L("The IP allow-list is set on the Worker deployment, not in the app: run `wrangler secret put HUB_ALLOW_IPS`, then redeploy.", "IP 白名单不能在客户端修改：在部署 Worker 的机器上运行 `wrangler secret put HUB_ALLOW_IPS`，然后重新部署（redeploy）。") }, 409); } },
      // shared secrets
      { methods: ["GET"], path: "/api/secrets", access: "any", handle: () => json({ secrets: this.sql.exec("SELECT name, updated FROM secrets ORDER BY name").toArray() }) },
      { methods: ["PUT"], path: "/api/secrets", access: "owner", handle: (c) => this.putSecret(c) },
      { methods: ["GET"], path: "/api/secrets/values", access: "machine", handle: (c) => this.secretValues(c) },
      // MCP OAuth (remote servers)
      { methods: ["GET"], path: "/api/mcp-oauth", access: "any", handle: async () => json({ servers: await this.mcpOAuthList() }) },
      { methods: ["POST"], path: "/api/mcp-oauth/start", access: "owner", handle: async (c) => { const b = (await c.req.json().catch(() => ({}))) as { name?: unknown }; return this.mcpOAuthStart(String(b?.name ?? ""), c.url.origin); } },
      { methods: ["DELETE"], path: "/api/mcp-oauth", access: "owner", handle: async (c) => { this.sql.exec("DELETE FROM mcp_oauth WHERE name = ?", c.url.searchParams.get("name") ?? ""); return json({ servers: await this.mcpOAuthList() }); } },
      // settings, tasks, channels, owner actions
      { methods: ["GET"], path: "/api/settings", access: "any", handle: () => json(this.get("settings") ?? { current: {}, effective: {}, options: {} }) },
      { methods: ["PUT"], path: "/api/settings", access: "owner", handle: (c) => this.putSettings(c) },
      { methods: ["GET"], path: "/api/tasks", access: "any", handle: (c) => json(taskHistory(this.mcp.store(), { query: c.url.searchParams.get("q") ?? "", offset: Number(c.url.searchParams.get("offset")), limit: Number(c.url.searchParams.get("limit")), state: c.url.searchParams.get("state") ?? "", sort: c.url.searchParams.get("sort") ?? "" })) },
      { methods: ["GET"], path: "/api/tasks/get", access: "any", handle: (c) => this.taskGet(c) },
      { methods: ["POST"], path: "/api/tasks/cancel", access: "owner", handle: (c) => this.taskCancel(c) },
      { methods: ["POST"], path: "/api/tasks/star", access: "owner", handle: (c) => this.taskStar(c) },
      { methods: ["GET"], path: "/api/channels", access: "any", handle: () => json(channelsView(this.mcp.store())) },
      { methods: ["GET"], path: "/api/channels/feed", access: "any", handle: (c) => this.channelFeed(c) },
      { methods: ["POST"], path: "/api/channels", access: "owner", handle: (c) => this.channelEdit(c) },
      { methods: ["POST"], path: "/api/briefing/feedback", access: "owner", handle: (c) => this.briefingFeedback(c) },
      { methods: ["POST"], path: "/api/slack/check", access: "owner", handle: async (c) => { this.toInbox({ type: "slack_check" }); return json({ ok: true }); } },
      { methods: ["POST"], path: "/api/fleet/login", access: "owner", handle: (c) => this.fleetLogin(c) },
      { methods: ["POST"], path: "/api/fleet/quota", access: "owner", handle: async () => { this.toInbox({ type: "quota" }); return json({ ok: true }); } },
      // fleet machine writers
      { methods: ["POST"], path: "/api/events", access: "machine", handle: (c) => this.postEvent(c) },
    ];
  }

  private async checkAccess(r: AuthedRoute, c: AuthedCtx): Promise<Response | null> {
    if (r.access === "any") return null;
    if (r.access === "owner") return c.who === "machine" ? json({ error: "owner session required" }, 403) : null;
    if (r.access === "machine") return c.who !== "machine" ? json({ error: "forbidden" }, 403) : null;
    if (r.access === "root_or_stepup") {
      if (c.who !== "machine") return json({ error: "forbidden" }, 403);
      return this.isRootOrStepUp(c.req, c.url, r.step ?? "");
    }
    return null;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname, m = req.method;
    for (const r of this.publicRoutes()) if (matches(r, m, p)) return r.handle({ req, url, p, m });
    // guest workers (guests.ts): a one-time code joins; a guest token reaches /api/guest/* and nothing else
    const gt = this.credential(req, url);
    if (GUEST_TOKEN.test(gt)) {
      const g = await guestWho(this.sql, gt);
      if (!g) return json({ error: "unauthorized" }, 401);
      return guestApi(this.sql, req, url, g, (id, guest) => this.append({ from: "hub", kind: "notice", ref: id, text: L(`Guest machine ${guest} returned the result of ${id} (not reviewed).`, `访客机器 ${guest} 交回了 ${id} 的结果（未经审查）。`) }));
    }
    const { who, deny } = await this.whoEx(req, url);
    if (deny) return deny;
    if (isMcpPath(p)) return this.mcp.fetch(req, who);
    if (!who) return json({ error: "unauthorized" }, 401);
    // a connector's OAuth token is for /mcp only: never the owner API (settings, machine key via /api/host/join, …)
    if (who !== "machine" && who.scope === "mcp") return json({ error: "forbidden" }, 403);
    const c: AuthedCtx = { req, url, p, m, who };
    for (const r of this.routes()) {
      if (!matches(r, m, p)) continue;
      const no = await this.checkAccess(r, c);
      if (no) return no;
      return r.handle(c);
    }
    return json({ error: "not found" }, 404);
  }

  // ------------------------------------------------------------ route handlers
  private async filesRoute(c: AuthedCtx): Promise<Response> {
    const { req, url, m, who } = c;
    if (url.pathname === "/api/files/commit" && m === "POST" && this.level() === "shed") { // over budget: heartbeats and journals wait
      const b = (await req.clone().json().catch(() => null)) as { changes?: { path?: string }[] } | null;
      if (b?.changes?.length && b.changes.every((x) => latestOnly(String(x.path ?? ""))))
        return Response.json({ error: "over the daily budget", retry_after: 600 }, { status: 429, headers: { "retry-after": "600" } });
    }
    const actor = who === "machine" ? (req.headers.get("x-noop-host") ?? "machine") : "owner";
    const r = await handleFiles(this.sql, req, url, actor);
    if (r && m === "POST" && r.status === 200) { // tasks / decisions changed → MCP resources/updated and worker wakeups
      try {
        const j = await r.clone().json() as { rev?: number; files?: { path?: string }[] };
        const paths = (j.files ?? []).map((x) => String(x.path ?? "")).filter(Boolean);
        const rev = Number(j.rev ?? 0);
        const uris = new Set<string>();
        for (const f of paths) {
          const t = f.match(/^tasks\/[^/]+\/(T-[^/]+)\.md$/)?.[1];
          if (t) { uris.add(`noop://tasks/${t}`); uris.add("noop://status"); }
          if (f.startsWith("decisions/")) uris.add("noop://decisions");
        }
        if (uris.size) this.mcp.onChanged([...uris]);
        if (paths.length) this.wakeWorkers(rev, paths, actor);
      } catch {}
    }
    return r ?? json({ error: "not found" }, 404);
  }

  private async host2fa(c: AuthedCtx): Promise<Response> {
    const { req, url, p, m } = c;
    const host = req.headers.get("x-noop-host") ?? L("a host holding the machine key", "持有机器密钥的主机");
    if (p === "/api/host/2fa" && m === "GET") { // also what `noop security` can't see from config.toml: live secrets/policy
      const t = this.totp(), allow = parsedAllow(this.env.HUB_ALLOW_IPS);
      return json({ bound: !!t, since: t?.bound ?? null, allow_ips: this.env.HUB_ALLOW_IPS?.trim() ? allow.nets.length : null,
        owners: this.owners(), mail: !!this.mailer(),
        dpop: { mode: this.mode(), ...machineCounts(this.sql), warnings: this.dpopWarnings }, kek: !!this.env.SECRETS_KEK });
    }
    if (p === "/api/host/2fa/setup" && m === "POST") {
      const secret = newSecret();
      this.set("totp_pending", { secret, expires: Date.now() + 10 * 60_000 });
      return json({ secret, uri: otpauthUri(secret, this.owners()[0] ?? "owner") });
    }
    if (p === "/api/host/2fa/confirm" && m === "POST") {
      const { totp } = (await req.json().catch(() => ({}))) as { totp?: unknown };
      const pend = this.get("totp_pending");
      if (!pend?.secret || pend.expires < Date.now()) return json({ error: L("No binding waiting for confirmation (valid for 10 minutes), run noop 2fa setup again", "没有待确认的绑定（10 分钟内有效），重新运行 noop 2fa setup") }, 400);
      const step = await totpMatch(pend.secret, totp);
      if (step === null) return json({ error: L("The 2FA code is wrong: check your phone's clock and enter the latest number in the authenticator app", "两步验证码不对：确认手机时间准确，输入验证器 App 上的最新数字") }, 400);
      const was = !!this.totp();
      this.set("totp", { secret: pend.secret, last: step, bound: Date.now() });
      this.sql.exec("DELETE FROM kv WHERE k = 'totp_pending'"); this.mem.delete("totp_pending");
      this.alert({ level: was ? "warn" : "info", title: L(was ? "2FA re-bound" : "2FA turned on", was ? "两步验证已换绑" : "两步验证已开启"), facts: [[L("By", "操作方"), host]],
        advice: [L(was ? "The old authenticator no longer works. If this was not you, someone has your machine key: check your host now." : "From now on, logging in needs the email code and the 2FA code from your authenticator app.", was ? "旧的验证器从现在起失效。如果不是你本人操作：有人拿到了你的机器密钥，立即检查你的主机。" : "从现在起，登录需要邮箱验证码 + 验证器 App 上的两步验证码。")] });
      return json({ ok: true, replaced: was });
    }
    return json({ error: "not found" }, 404);
  }

  private async hostJoin(c: AuthedCtx): Promise<Response> {
    const session = c.who === "machine" ? "" : c.who.session;
    const b = (await c.req.json().catch(() => null)) as { host?: unknown; jwk?: unknown } | null;
    if (!b || typeof b !== "object") return json({ error: "bad json" }, 400);
    const { host, jwk } = b;
    // With a device public key the token is bound to it (dpop.ts): every later request needs a proof signed by that key.
    let jkt: string | null = null;
    if (jwk !== undefined && jwk !== null) {
      jkt = await thumbprint(cleanJwk(jwk));
      if (!jkt) return json({ error: L("jwk must be a P-256 public key {kty:\"EC\", crv:\"P-256\", x, y}", "jwk 必须是 P-256 公钥 {kty:\"EC\", crv:\"P-256\", x, y}"), code: "dpop_key" }, 400);
    }
    // Its own revocable credential, tied to this login: signing the login out (or revoking all) kills it. Never HUB_TOKEN.
    const token = await mintMachine(this.sql, session, String(host ?? "?"), jkt);
    this.append({ from: "hub", kind: "notice", text: L(`New machine ${String(host ?? "?").slice(0, 60)} joined the team.`, `新机器 ${String(host ?? "?").slice(0, 60)} 已加入团队。`) });
    return json({ token, bound: !!jkt });
  }

  private async revokeAll(c: AuthedCtx): Promise<Response> {
    await c.req.text().catch(() => ""); // drain body
    const n = Number(this.sql.exec("SELECT COUNT(*) AS n FROM sessions").toArray()[0]?.n ?? 0);
    const sessionIds = this.sql.exec("SELECT id FROM sessions").toArray().map((r) => String(r.id));
    const tokenIds = this.sql.exec("SELECT id FROM machine_tokens").toArray().map((r) => String(r.id));
    this.closeSockets([...sessionIds, ...tokenIds], "session revoked");
    this.sql.exec("DELETE FROM sessions");
    this.sql.exec("DELETE FROM push_subs");
    sweepMachines(this.sql); // every machine token's login is gone now, so they all go
    // connectors too: a refresh token would otherwise mint a fresh session right back
    this.sql.exec("DELETE FROM oauth_refresh");
    this.sql.exec("DELETE FROM oauth_codes");
    this.sql.exec("DELETE FROM auth_codes");
    for (const w of this.ctx.getWebSockets("owner")) try { w.close(1008, "session revoked"); } catch {} // live event streams too
    for (const w of this.ctx.getWebSockets("to")) { closePeers(this.termSockets, w, "session revoked"); try { w.close(1008, "session revoked"); } catch {} } // live shells go with the logins
    for (const w of this.ctx.getWebSockets("so")) { closeScreenPeers(this.termSockets, w, "session revoked"); try { w.close(1008, "session revoked"); } catch {} } // live remote screen sessions go too
    this.alert({ level: "warn", title: L("All logins revoked", "所有登录已撤销"), lead: L(`${n} login(s) (phones, browsers, MCP connectors) were signed out and need to log in again with an email code.`, `${n} 个登录（手机、浏览器、MCP 连接器）已被踢下线，需要重新用邮箱验证码登录。`),
      facts: [[L("By", "操作方"), c.req.headers.get("x-noop-host") ?? L("a host holding the machine key", "持有机器密钥的主机")]], advice: [] });
    return json({ ok: true, revoked: n });
  }

  private async hostExport(c: AuthedCtx): Promise<Response> {
    const { req, url } = c;
    const stepped = !this.isRoot(req, url);
    const t = url.searchParams.get("table");
    const names = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray().map((r) => r.name as string);
    if (!t) return json({ tables: Object.fromEntries(names.filter((n) => !stepped || !this.stepUpDenied(n)).map((n) => [n, this.sql.exec(`SELECT COUNT(*) AS n FROM "${n}"`).one().n])) });
    if (!names.includes(t)) return json({ error: "no such table" }, 404);
    if (stepped && this.stepUpDenied(t)) return json({ error: L(`Table ${t} holds credentials or sign-in state: only the root machine key (HUB_TOKEN) can export it`, `表 ${t} 里是凭据或登录状态：只有根机器密钥（HUB_TOKEN）能导出`), code: "root_only_table" }, 403);
    // ?after=<rowid of the last row> walks the table by key; ?offset= (old copiers) re-reads every skipped row
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 1000), after = url.searchParams.get("after");
    const rows = (after != null
      ? this.sql.exec(`SELECT rowid AS _rowid, * FROM "${t}" WHERE rowid > ? ORDER BY rowid LIMIT ?`, Number(after), limit)
      : this.sql.exec(`SELECT rowid AS _rowid, * FROM "${t}" ORDER BY rowid LIMIT ? OFFSET ?`, limit, Number(url.searchParams.get("offset") ?? 0))).toArray().map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) =>
      [k, v instanceof ArrayBuffer ? { $b64: b64enc(new Uint8Array(v)) } : v])));
    return json({ rows });
  }

  private async hostImport(c: AuthedCtx): Promise<Response> {
    const { req, url } = c;
    const b = (await req.json().catch(() => null)) as { table?: unknown; rows?: unknown; reset?: unknown } | null;
    if (!b || typeof b.table !== "string" || !Array.isArray(b.rows)) return json({ error: "table and rows[] required" }, 400);
    const t = b.table, rows = b.rows as Record<string, unknown>[], reset = b.reset === true;
    for (const r of rows) if (!r || typeof r !== "object" || Array.isArray(r)) return json({ error: "rows must be objects" }, 400);
    const known = new Set(this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray().map((r) => r.name as string));
    if (!known.has(t)) return json({ error: "no such table" }, 404);
    if (!this.isRoot(req, url) && this.stepUpDenied(t)) return json({ error: L(`Table ${t} holds credentials or sign-in state: only the root machine key (HUB_TOKEN) can import into it`, `表 ${t} 里是凭据或登录状态：只有根机器密钥（HUB_TOKEN）能导入`), code: "root_only_table" }, 403);
    const real = new Set(this.sql.exec(`PRAGMA table_info("${t}")`).toArray().map((col) => col.name as string)); // column names go into SQL: only the table's own
    for (const r of rows) for (const col of Object.keys(r)) if (col !== "_rowid" && !(/^[A-Za-z_][A-Za-z0-9_]*$/.test(col) && real.has(col))) return json({ error: `no such column: ${col.slice(0, 40)}`, code: "bad_column" }, 400);
    this.ctx.storage.transactionSync(() => {
      if (reset) this.sql.exec(`DELETE FROM "${t}"`);
      for (const r of rows) {
        const cols = Object.keys(r).filter((col) => col !== "_rowid"); // the export's paging key
        const vals = cols.map((col) => { const v = r[col] as any; return v && typeof v === "object" && "$b64" in v ? b64dec(v.$b64) : v; });
        this.sql.exec(`INSERT OR REPLACE INTO "${t}" (${cols.map((col) => `"${col}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...vals);
      }
    });
    return json({ ok: true, n: rows.length });
  }

  private async hostRekey(c: AuthedCtx): Promise<Response> {
    await c.req.text().catch(() => "");
    if (!this.env.SECRETS_KEK) return json({ error: L("SECRETS_KEK is not set: run `wrangler secret put SECRETS_KEK` and redeploy first", "还没有设置 SECRETS_KEK：先运行 `wrangler secret put SECRETS_KEK` 并重新部署"), code: "kek_missing" }, 409);
    return json(await this.rekey());
  }

  private async hostState(c: AuthedCtx): Promise<Response> {
    const b = (await c.req.json().catch(() => null)) as { status?: unknown; settings?: unknown; inbox?: number } | null;
    if (!b || typeof b !== "object") return json({ error: "bad json" }, 400);
    const { status, settings, inbox } = b;
    // over budget the dashboard refreshes at most every 10 minutes
    const shed = this.level() === "shed" && Date.now() - (this.flushed.get("status_at") ?? 0) < 10 * 60_000;
    if (status && !shed) { this.flushed.set("status_at", Date.now()); this.set("status", status); this.mcp.onChanged(["noop://status"]); this.pushStatus(); }
    if (settings) {
      // The primary works through its inbox in order, so this snapshot can be older than a save still waiting there
      // (`inbox`: the last item it handled). Lay those saves over it, or the owner's edits snap back until their turn.
      const waiting = this.sql.exec("SELECT json FROM inbox WHERE seq > ? ORDER BY seq", Number(inbox) || this.acked)
        .toArray().map((r) => JSON.parse(r.json as string));
      this.set("settings", waiting.filter((it) => it.type === "settings").reduce((v, it) => withSettingsPatch(v, it.patch), settings));
    }
    this.touchHost();
    // watchers: owner clients connected right now. With none, the primary skips live-activity-only refreshes.
    return json({ ok: true, watchers: this.ctx.getWebSockets("owner").length, level: this.level() });
  }

  private async hostPrs(c: AuthedCtx): Promise<Response> {
    const prs = await c.req.json().catch(() => null);
    if (!prs || typeof prs !== "object") return json({ error: "bad json" }, 400);
    const shed = this.level() === "shed" && Date.now() - (this.flushed.get("prs_at") ?? 0) < 10 * 60_000;
    if (!shed) { this.flushed.set("prs_at", Date.now()); this.set("prs", prs); this.pushPrs(); }
    this.touchHost();
    return json({ ok: true, watchers: this.ctx.getWebSockets("owner").length, level: this.level() });
  }

  private async hostStream(c: AuthedCtx): Promise<Response> {
    const { req, url } = c;
    if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket expected" }, 426);
    const kt = await this.credentialTag(req, url);
    if (url.searchParams.get("role") === "worker") {
      const hostName = (url.searchParams.get("host") || req.headers.get("x-noop-host") || "").trim();
      if (!HOST_NAME.test(hostName)) return json({ error: "bad host name" }, 400);
      for (const old of this.ctx.getWebSockets(`w:${hostName}`)) try { old.close(1000, "replaced"); } catch {}
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["worker", `w:${hostName}`, kt]);
      return new Response(null, { status: 101, webSocket: client });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["host", kt]);
    this.touchHost();
    this.pushStatus();
    this.tellWatchers();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async hostInbox(c: AuthedCtx): Promise<Response> {
    const after = Number(c.url.searchParams.get("after") ?? 0);
    if (after > this.acked) { this.sql.exec("DELETE FROM inbox WHERE seq <= ?", after); this.acked = after; } // acked
    this.touchHost();
    const items = this.sql.exec("SELECT seq, json FROM inbox ORDER BY seq LIMIT 50").toArray()
      .map((r) => ({ seq: r.seq as number, ...JSON.parse(r.json as string) }));
    return json({ items });
  }

  private async openOwnerStream(c: AuthedCtx): Promise<Response> {
    const { req, url } = c;
    if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket expected" }, 426);
    const [client, server] = Object.values(new WebSocketPair());
    // ?v=2 clients take {"$status": …} frames, so they need not poll /api/status
    const kt = await this.credentialTag(req, url);
    this.ctx.acceptWebSocket(server, url.searchParams.get("v") === "2" ? ["owner", "v2", kt] : ["owner", kt]);
    this.tellWatchers();
    return new Response(null, { status: 101, webSocket: client });
  }

  private feed(c: AuthedCtx): Response {
    const since = c.url.searchParams.get("since") ?? "";
    const rows = this.sql.exec("SELECT json FROM (SELECT seq, json FROM events WHERE ts > ? ORDER BY ts DESC LIMIT 300) ORDER BY seq", since).toArray();
    return json({ events: rows.map((r) => JSON.parse(r.json as string)) });
  }

  private async messages(c: AuthedCtx): Promise<Response> {
    const body = (await c.req.json().catch(() => null)) as { text?: string; reply_to?: string; attachments?: unknown; thread?: unknown; client_id?: unknown; channel?: unknown } | null;
    if (!body || typeof body !== "object") return json({ error: "bad json" }, 400);
    const { text = "", reply_to, attachments, thread, client_id, channel } = body;
    // One primary-key lookup instead of listing and parsing every channel file on each message.
    const room = typeof channel === "string" && channel ? (CHANNEL_SLUG.test(channel) && !!readFile(this.sql, `channels/${channel}.md`) ? channel : undefined) : undefined;
    if (channel !== undefined && channel !== "" && !room) return json({ error: "channel not found" }, 400);
    if (client_id !== undefined && (typeof client_id !== "string" || !/^[\w:-]{1,100}$/.test(client_id)))
      return json({ error: "bad client_id" }, 400);
    const files = ownerAttachments(attachments);
    if (files === null) return json({ error: "bad attachments" }, 400);
    if (files.some((f) => !this.sql.exec("SELECT 1 FROM media WHERE id = ? LIMIT 1", f.slice(7)).toArray().length))
      return json({ error: "attachment not found" }, 400);
    if (!text.trim() && !files.length) return json({ error: "text required" }, 400);
    return json(this.ownerMessage(text, reply_to, files, thread === true && /^T-/.test(reply_to ?? ""), client_id as string | undefined, room));
  }

  private async uploads(c: AuthedCtx): Promise<Response> {
    const req = c.req;
    const cl = req.headers.get("content-length");
    if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > MAX_UPLOAD + 64 * 1024) return json({ error: "file too large (10 MB max)" }, 413);
    const f = (await req.formData().catch(() => null))?.get("file");
    if (!f || typeof f === "string") return json({ error: "file required" }, 400);
    // Check the size before reading the body into memory: a huge upload must not become an ArrayBuffer first.
    if (f.size <= 0) return json({ error: "empty file" }, 400);
    if (f.size > MAX_UPLOAD) return json({ error: "file too large (10 MB max)" }, 413);
    const bytes = new Uint8Array(await f.arrayBuffer());
    const type = sniffImage(bytes.subarray(0, 16), f.type);
    const bad = uploadProblem(type, f.size);
    if (bad) return json({ error: bad.error }, bad.status);
    const id = uploadId(f.name);
    for (let i = 0, n = 0; i < bytes.length; i += CHUNK, n++)
      this.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", id, n, type, bytes.slice(i, i + CHUNK));
    return json({ url: `/media/${id}` });
  }

  private async prsPost(c: AuthedCtx): Promise<Response> {
    const { p, req } = c;
    if (p === "/api/prs/refresh") {
      const b = (await req.json().catch(() => ({}))) as { force?: unknown; repo?: unknown };
      const repoRaw = typeof b.repo === "string" ? b.repo.trim().toLowerCase() : "";
      const repo = repoRaw && validRepo(repoRaw) ? repoRaw : "";
      this.toInbox({ type: "pr_refresh", force: b.force === true, ...(repo ? { repo } : {}) });
      return json({ ok: true, queued: true });
    }
    if (p === "/api/prs/detail") {
      const b = (await req.json().catch(() => ({}))) as { repo?: unknown; number?: unknown };
      const repo = String(b.repo ?? "").trim().toLowerCase(), number = Number(b.number);
      if (!validRepo(repo) || !Number.isInteger(number) || number <= 0)
        return json({ error: "repo and number required" }, 400);
      this.toInbox({ type: "pr_detail", repo, number });
      return json({ ok: true, queued: true });
    }
    if (p === "/api/prs/merge") {
      const b = (await req.json().catch(() => ({}))) as { repo?: unknown; number?: unknown; headSha?: unknown; method?: unknown; subject?: unknown; body?: unknown; title?: unknown; deleteBranch?: unknown; baseRef?: unknown; ledgerSeen?: unknown };
      const repo = String(b.repo ?? "").trim().toLowerCase(), number = Number(b.number), headSha = String(b.headSha ?? "").trim();
      const method = typeof b.method === "string" && ["squash", "merge", "rebase"].includes(b.method) ? b.method : undefined;
      const subject = typeof b.subject === "string" ? b.subject.trim().slice(0, 256) : "";
      const body = typeof b.body === "string" ? b.body.slice(0, 8000) : undefined;
      const title = typeof b.title === "string" ? b.title.trim().slice(0, 256) : "";
      if (!validRepo(repo) || !Number.isInteger(number) || number <= 0 || !/^[0-9a-f]{7,40}$/i.test(headSha))
        return json({ error: "repo, number and headSha required" }, 400);
      const opId = `merge:${repo}#${number}:${Date.now()}`;
      this.toInbox({ type: "pr_merge", repo, number, headSha, ...(method ? { method } : {}), ...(subject ? { subject } : {}), ...(body !== undefined ? { body } : {}), ...(title ? { title } : {}), ...prSeen(b), deleteBranch: b.deleteBranch === true, opId });
      return json({ ok: true, queued: true, opId });
    }
    if (p === "/api/prs/title") {
      const b = (await req.json().catch(() => ({}))) as { repo?: unknown; number?: unknown; title?: unknown };
      const repo = String(b.repo ?? "").trim().toLowerCase(), number = Number(b.number);
      const title = typeof b.title === "string" ? b.title.trim().slice(0, 256) : "";
      if (!validRepo(repo) || !Number.isInteger(number) || number <= 0 || !title)
        return json({ error: "repo, number and title required" }, 400);
      const opId = `title:${repo}#${number}:${Date.now()}`;
      this.toInbox({ type: "pr_title", repo, number, title, opId });
      return json({ ok: true, queued: true, opId });
    }
    if (p === "/api/prs/override") {
      const b = (await req.json().catch(() => ({}))) as { repo?: unknown; number?: unknown; status?: unknown; reason?: unknown; dispatchFix?: unknown };
      const repo = String(b.repo ?? "").trim().toLowerCase(), number = Number(b.number);
      const status = b.status === "approved" || b.status === "changes_requested" ? b.status : "";
      if (!validRepo(repo) || !Number.isInteger(number) || number <= 0 || !status)
        return json({ error: "repo, number and status required" }, 400);
      const opId = `override:${repo}#${number}:${Date.now()}`;
      this.toInbox({ type: "pr_override", repo, number, status, reason: typeof b.reason === "string" ? b.reason.slice(0, 4000) : "", dispatchFix: b.dispatchFix === true, opId });
      return json({ ok: true, queued: true, opId });
    }
    if (p === "/api/prs/action") {
      const b = (await req.json().catch(() => ({}))) as { repo?: unknown; number?: unknown; action?: unknown; note?: unknown; headSha?: unknown; baseRef?: unknown; ledgerSeen?: unknown };
      const repo = String(b.repo ?? "").trim().toLowerCase(), number = Number(b.number);
      const allowed = new Set(["resolve_conflict", "resolve_conflict_and_merge", "followup_stale", "review", "fix_ci", "cancel_merge", "custom"]);
      const action = typeof b.action === "string" && allowed.has(b.action) ? b.action : "";
      if (!validRepo(repo) || !Number.isInteger(number) || number <= 0 || !action)
        return json({ error: "repo, number and action required" }, 400);
      const opId = `action:${action}:${repo}#${number}:${Date.now()}`;
      this.toInbox({ type: "pr_action", repo, number, action, note: typeof b.note === "string" ? b.note.slice(0, 1200) : "",
        ...(typeof b.headSha === "string" && /^[0-9a-f]{40}$/i.test(b.headSha) ? { headSha: b.headSha } : {}), ...prSeen(b), opId });
      return json({ ok: true, queued: true, opId });
    }
    return json({ error: "not found" }, 404);
  }

  private async putSecret(c: AuthedCtx): Promise<Response> {
    const { name, value } = (await c.req.json().catch(() => ({}))) as { name?: unknown; value?: unknown };
    const bad = secretProblem(name, value);
    if (bad) return json({ error: bad }, 400);
    if (value === null || value === "") this.sql.exec("DELETE FROM secrets WHERE name = ?", name as string);
    else this.sql.exec("INSERT OR REPLACE INTO secrets (name, sealed, updated) VALUES (?, ?, ?)", name as string, await seal(this.keys(), name as string, value as string), new Date().toISOString());
    return json({ secrets: this.sql.exec("SELECT name, updated FROM secrets ORDER BY name").toArray() });
  }

  private async secretValues(_c: AuthedCtx): Promise<Response> {
    const out: Record<string, string> = {};
    for (const r of this.sql.exec("SELECT name, sealed FROM secrets").toArray()) {
      const v = await this.openSealed("secrets", r.name as string, r.name as string, r.sealed as string);
      if (v !== null) out[r.name as string] = v;
    }
    for (const name of this.mcpOAuthNames()) {
      const t = await this.mcpOAuthToken(name);
      if (t) out[oauthVar(name)] = t;
    }
    return Response.json({ values: out }, { headers: { "Cache-Control": "no-store" } });
  }

  private async putSettings(c: AuthedCtx): Promise<Response> {
    const patch = await c.req.json().catch(() => null);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return json({ error: "bad json" }, 400);
    delete (patch as Record<string, unknown>).terminal; // only /api/term/enable (with 2FA) switches a shell on
    delete (patch as Record<string, unknown>).screen; // only /api/screen/enable (with 2FA) switches remote screen on
    this.toInbox({ type: "settings", patch });
    const view = withSettingsPatch(this.get("settings") ?? {}, patch);
    this.set("settings", view);
    if (patch && typeof patch === "object" && "media_days" in patch) this.pruneMedia(true);
    return json(view);
  }

  private taskGet(c: AuthedCtx): Response {
    const t = taskInfo(this.mcp.store(), c.url.searchParams.get("id") ?? "");
    if (!t) return json({ error: "not found" }, 404);
    // its whole conversation, however far back: the feed the app holds only has the newest events
    const refs = [t.id, ...t.decisions];
    const rows = this.sql.exec(`SELECT json FROM events WHERE ref IN (${refs.map(() => "?").join(",")}) ORDER BY seq`, ...refs).toArray();
    return json({ ...t, events: rows.map((r) => JSON.parse(r.json as string)) });
  }

  private async taskCancel(c: AuthedCtx): Promise<Response> {
    const { id, done } = (await c.req.json().catch(() => ({}))) as { id?: string; done?: boolean };
    if (!id || !/^T-[\w]*\d{4}$/.test(id)) return json({ error: "id required" }, 400);
    this.toInbox({ type: "cancel", id, done: done === true });
    return json({ ok: true });
  }

  private async taskStar(c: AuthedCtx): Promise<Response> {
    const { id, on } = (await c.req.json().catch(() => ({}))) as { id?: unknown; on?: unknown };
    if (typeof id !== "string" || !/^T-[A-Z]?\d{4,}$/.test(id) || typeof on !== "boolean") return json({ error: "id and on required" }, 400);
    this.toInbox({ type: "star", id, on });
    return json({ ok: true });
  }

  private channelFeed(c: AuthedCtx): Response {
    const ch = channelsView(this.mcp.store()).channels.find((x) => x.slug === c.url.searchParams.get("slug"));
    if (!ch) return json({ error: "not found" }, 404);
    const rows = this.sql.exec("SELECT json FROM events WHERE ref IN (SELECT value FROM json_each(?)) OR json_extract(json, '$.channel') = ? ORDER BY seq DESC LIMIT 5000", JSON.stringify(ch.refs ?? []), ch.slug).toArray().reverse();
    return json({ events: channelDigest(rows.map((r) => JSON.parse(r.json as string)), ch.refs ?? [], ch.slug) });
  }

  private async channelEdit(c: AuthedCtx): Promise<Response> {
    const { slug, goal, archived } = (await c.req.json().catch(() => ({}))) as { slug?: string; goal?: unknown; archived?: unknown };
    if (!slug || !CHANNEL_SLUG.test(slug)) return json({ error: "slug required" }, 400);
    this.toInbox({ type: "channel", slug, ...(typeof goal === "string" ? { goal: goal.slice(0, 500) } : {}), ...(typeof archived === "boolean" ? { archived } : {}) });
    return json({ ok: true });
  }

  private async briefingFeedback(c: AuthedCtx): Promise<Response> {
    const { agent, useful } = (await c.req.json().catch(() => ({}))) as { agent?: unknown; useful?: unknown };
    if (typeof agent !== "string" || !/^[\w-]{1,40}$/.test(agent) || typeof useful !== "boolean") return json({ error: "agent and useful required" }, 400);
    this.toInbox({ type: "brief", agent, useful });
    return json({ ok: true });
  }

  private async fleetLogin(c: AuthedCtx): Promise<Response> {
    const { host, cli, action, id, code } = (await c.req.json().catch(() => ({}))) as { host?: unknown; cli?: unknown; action?: unknown; id?: unknown; code?: unknown };
    if (typeof host !== "string" || !/^[\w.-]{1,64}$/.test(host) || typeof cli !== "string" || !["claude", "codex", "agy", "opencode", "devin"].includes(cli)) return json({ error: "host and cli required" }, 400);
    if (action !== "start" && action !== "code" && action !== "cancel") return json({ error: "action must be start, code or cancel" }, 400);
    if (id !== undefined && (typeof id !== "string" || !/^L-\d{4,}$/.test(id))) return json({ error: "bad login id" }, 400);
    if (code !== undefined && (typeof code !== "string" || code.length > 512)) return json({ error: "code must be at most 512 characters" }, 400);
    if (action === "code" && (typeof id !== "string" || !id || typeof code !== "string" || !code)) return json({ error: "code action needs id and code" }, 400);
    this.toInbox({ type: "login", host, cli, action, ...(typeof id === "string" && id ? { id } : {}), ...(typeof code === "string" && code ? { code } : {}) });
    return json({ ok: true });
  }

  private async postEvent(c: AuthedCtx): Promise<Response> {
    const e = await c.req.json().catch(() => null) as Partial<Ev> | null;
    if (!e || typeof e !== "object" || Array.isArray(e)) return json({ error: "bad json" }, 400);
    // over budget, routine fleet chatter is dropped (still in the local journal); what the owner must see still goes through
    if (this.level() === "shed" && SHEDDABLE.has(String(e.kind ?? ""))) return json({ dropped: "write budget" });
    // the event id is the idempotency key: a host that never saw the reply (timeout, Worker restart, a retry after a
    // dropped response) posts the same event again, and storing it twice shows the same message twice in the chat.
    // Same rule ownerMessage already applies to client_id. The check and the insert below run without an await in
    // between, so two requests carrying one id cannot both get past it.
    if (typeof e.id === "string" && this.sql.exec("SELECT 1 FROM events WHERE json_extract(json, '$.id') = ? LIMIT 1", e.id).toArray().length)
      return json({ duplicate: true });
    return json(this.append(e));
  }

  private async mediaUpload(c: AuthedCtx): Promise<Response> {
    const f = (await c.req.formData().catch(() => null))?.get("file");
    if (!f || typeof f === "string") return json({ error: "file required" }, 400);
    if (f.size > MAX_MEDIA) return json({ error: "file too large" }, 413);
    const id = mediaId(f.name || "file");
    const buf = new Uint8Array(await f.arrayBuffer());
    for (let i = 0, n = 0; i < buf.length; i += CHUNK, n++)
      this.sql.exec("INSERT INTO media (id, n, type, data) VALUES (?, ?, ?, ?)", id, n, f.type || "application/octet-stream", buf.slice(i, i + CHUNK));
    return json({ url: `/media/${id}` });
  }

  private async mediaGet(c: AuthedCtx): Promise<Response> {
    const { req, p } = c;
    let id: string;
    try { id = decodeURIComponent(p.slice(7)); } catch { return json({ error: "bad media id" }, 400); }
    const meta = this.sql.exec("SELECT type, SUM(LENGTH(data)) AS total FROM media WHERE id = ?", id).toArray()[0];
    if (!meta || meta.total == null) return json({ error: "not found" }, 404);
    const type = String(meta.type || "application/octet-stream"), total = Number(meta.total);
    const headers = mediaHeaders(type, id);
    headers["accept-ranges"] = "bytes";
    headers["content-length"] = String(total);
    if (req.method === "HEAD") return new Response(null, { headers });
    const range = req.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/i);
    if (range && (range[1] || range[2]) && !req.headers.has("if-range")) {
      const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (start > end || start >= total) {
        headers["content-range"] = `bytes */${total}`;
        headers["content-length"] = "0";
        return new Response(null, { status: 416, headers });
      }
      // Only fetch the chunks that cover the requested byte range.
      const n0 = Math.floor(start / CHUNK), n1 = Math.floor(end / CHUNK);
      const rows = this.sql.exec("SELECT n, data FROM media WHERE id = ? AND n BETWEEN ? AND ? ORDER BY n", id, n0, n1).toArray();
      const parts: Uint8Array[] = [];
      for (const r of rows) {
        const n = Number(r.n), data = new Uint8Array(r.data as ArrayBuffer), base = n * CHUNK;
        const from = Math.max(0, start - base), to = Math.min(data.length, end - base + 1);
        if (to > from) parts.push(data.subarray(from, to));
      }
      headers["content-range"] = `bytes ${start}-${end}/${total}`;
      headers["content-length"] = String(end - start + 1);
      return new Response(new Blob(parts as any[]), { status: 206, headers });
    }
    const rows = this.sql.exec("SELECT data FROM media WHERE id = ? ORDER BY n", id).toArray();
    return new Response(new Blob(rows.map((r) => new Uint8Array(r.data as ArrayBuffer)) as any[]), { headers });
  }

  /** The authenticator's code, asked again for anything that gives a shell (a terminal, or switching terminals on). Null = fine.
   *  A stolen session must not be enough: without a bound authenticator there is no second factor to ask, so no shell either. */
  async askTotp(req: Request, totp: unknown, what: string): Promise<Response | null> {
    const tf = this.totp();
    if (!tf) return json({ error: L("Bind two-factor authentication first (`noop 2fa setup` on a machine)", "请先绑定两步验证（在机器上运行 `noop 2fa setup`）"), code: "totp_required" }, 403);
    const day = new Date().toISOString().slice(0, 10), fails = this.get("auth_fails"); // the sign-in's counter: both share one daily allowance
    const failed = fails?.day === day ? Number(fails.n) || 0 : 0;
    if (failed >= FAILS_PER_DAY) return json({ error: L("Too many failed verifications today, locked until 00:00 UTC", "今天验证失败次数太多，已锁定到 UTC 0 点"), code: "locked" }, 429);
    // 403, not 401: a mistyped code must not look like an expired session (the app signs out on 401)
    const code = typeof totp === "string" ? totp.replace(/\s/g, "") : "";
    if (!/^\d{6}$/.test(code)) return json({ error: L("Enter a fresh 2FA code (each code works once)", "请输入新的两步验证码（每个验证码只能用一次）"), code: "totp" }, 403);
    this.set("auth_fails", { day, n: failed + 1 }); // reserve the attempt before the await so parallel guesses all count
    const step = await totpMatch(tf.secret, code, tf.last ?? -1);
    if (step == null || (this.totp()?.last ?? -1) >= step) {
      this.alert({ level: "warn", title: L("Wrong 2FA code for a terminal", "终端的两步验证码错误"), lead: L(`Someone signed in as the owner ${what} with a wrong 2FA code.`, `已登录的账号${what}，但两步验证码不对。`),
        ...this.origin(req), advice: [L("If this was not you, a session token may be stolen: run `noop revoke-sessions` on your host.", "如果不是你本人：会话令牌可能被盗，请在主机上运行 `noop revoke-sessions`。")] });
      return json({ error: L("The 2FA code is wrong (or already used)", "两步验证码不对（或已用过）"), code: "totp" }, 403);
    }
    const now = this.get("auth_fails"); // right code: give the reserved attempt back
    if (now?.day === day) this.set("auth_fails", { day, n: Math.max(0, (Number(now.n) || 1) - 1) });
    this.set("totp", { ...tf, last: step });
    return null;
  }

  /** Remote terminals (cloud/src/term.ts). A machine key may only offer its own shell; opening one needs an owner session. */
  async term(p: string, m: string, req: Request, url: URL, who: "machine" | { session: string; scope: "owner" | "mcp" }): Promise<Response> {
    const ws = req.headers.get("upgrade") === "websocket";
    const hostName = (req.headers.get("x-noop-host") ?? "").trim();
    if (p === "/api/term/host") { // a machine that allows terminals keeps one hibernating socket open, like /api/host/stream
      if (who !== "machine") return json({ error: "forbidden" }, 403);
      if (!ws) return json({ error: "websocket expected" }, 426);
      if (!HOST_NAME.test(hostName)) return json({ error: "bad host name" }, 400);
      const ip = req.headers.get("cf-connecting-ip") ?? "";
      if (this.termHeldOff(hostName)) return json({ error: "terminal switched off" }, 403); // the machine has not read the owner's off switch yet
      // A socket already under this name is replaced, but first asked whether it is still alive: after a restart, a sleep or a
      // network change the old one is a leftover that never closed, and that is not worth an alert. One that answers is a real
      // second client, and the owner is told, with where the new one came from.
      const old = hostSockets(this.termSockets, hostName);
      const alive = old.length ? await this.probeTermSockets(old) : [];
      for (const o of old) try { o.close(1000, "replaced"); } catch {}
      if (alive.length && this.termAlertDue(`twice:${hostName}`)) {
        const was = alive.map((w) => (w as unknown as WebSocket).deserializeAttachment?.() as { ip?: string } | null).map((a) => a?.ip).filter(Boolean).join(", ");
        this.append({ from: "hub", kind: "notice", text: L(`${hostName} registered its terminal again while its earlier connection was still answering (new IP ${ip || "unknown"}${was ? `, earlier IP ${was}` : ""}). If no second copy of Noop is running on it, another holder of its machine key may be posing as it.`, `${hostName} 的终端在旧连接仍然响应时又注册了一次（新连接 IP ${ip || "未知"}${was ? `，旧连接 IP ${was}` : ""}）。如果这台机器上没有第二个 Noop 在运行，可能是持有它机器密钥的另一方在冒充。`) });
      }
      const kt = await this.credentialTag(req, url);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["termhost", `th:${hostName}`, kt]);
      server.serializeAttachment({ ip, at: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (p === "/api/term/pipe") { // the machine's side of one session, dialled after it was told to open
      if (who !== "machine") return json({ error: "forbidden" }, 403);
      if (!ws) return json({ error: "websocket expected" }, 426);
      const id = url.searchParams.get("id") ?? "";
      if (!SESSION_ID.test(id)) return json({ error: "bad session" }, 400);
      const peers = this.ctx.getWebSockets(sessionTag(id));
      const owner = peers.find((w) => this.ctx.getTags(w).includes("to"));
      // only the machine the owner picked may answer, and only once
      if (!owner || owner.deserializeAttachment()?.host !== hostName || peers.some((w) => this.ctx.getTags(w).includes("tp"))) return json({ error: "no such session" }, 404);
      const kt = await this.credentialTag(req, url);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["tp", sessionTag(id), kt]);
      try { owner.send(JSON.stringify({ type: "ready" })); } catch {}
      return new Response(null, { status: 101, webSocket: client });
    }
    if (who === "machine") return json({ error: "owner session required" }, 403);
    if (p === "/api/term/hosts" && m === "GET") {
      const names = new Set<string>();
      for (const w of this.ctx.getWebSockets("termhost")) for (const t of this.ctx.getTags(w)) if (t.startsWith("th:")) names.add(t.slice(3));
      return json({ hosts: [...names].sort(), enabled: this.termEnabled(), level: this.level() });
    }
    if (p === "/api/term/enable" && m === "POST") { // switch a machine's terminal on or off from the app (src/term.ts reads it back from settings)
      const body = (await req.json().catch(() => null)) as { host?: unknown; enabled?: unknown; totp?: unknown } | null;
      const host = String(body?.host ?? "");
      if (!HOST_NAME.test(host) || typeof body?.enabled !== "boolean") return json({ error: "host and enabled required" }, 400);
      if (body.enabled) { // turning a shell on asks for the authenticator like opening one does; turning it off never gets in the way
        const bad = await this.askTotp(req, body.totp, L(`switched the terminal on for ${host}`, `想为 ${host} 开启终端`));
        if (bad) return bad;
      }
      const list = new Set(this.termEnabled());
      if (body.enabled) list.add(host); else list.delete(host);
      this.set("term_enabled", { hosts: [...list].sort() });
      const off: Record<string, number> = { ...(this.get("term_off") ?? {}) }; // off holds the machine out for a while; on lifts it
      for (const [h, until] of Object.entries(off)) if (Number(until) <= Date.now()) delete off[h];
      if (body.enabled) delete off[host]; else off[host] = Date.now() + 10 * 60_000;
      this.set("term_off", off);
      this.toInbox({ type: "terminal", host, enabled: body.enabled });
      if (!body.enabled) { // off means off now: live shells and the machine's offer go, the machine stops offering at its next settings read
        for (const w of hostSockets(this.termSockets, host)) try { w.close(1000, "terminal switched off"); } catch {}
        for (const w of this.ctx.getWebSockets("to")) if (w.deserializeAttachment()?.host === host) { closePeers(this.termSockets, w, "terminal switched off"); try { w.close(1000, "terminal switched off"); } catch {} }
      }
      this.append({ from: "hub", kind: "notice", text: body.enabled ? L(`The terminal on ${host} was switched on from the app or web (2FA confirmed). If that was not you, run \`noop revoke-sessions\`.`, `${host} 的终端已从网页或 App 开启（已通过两步验证）。如果不是你本人，请运行 \`noop revoke-sessions\`。`) : L(`The terminal on ${host} was switched off.`, `${host} 的终端已关闭。`) });
      return json({ ok: true, enabled: [...list].sort() });
    }
    if (p === "/api/term/ticket" && m === "POST") {
      const body = (await req.json().catch(() => null)) as { host?: unknown; totp?: unknown; term?: unknown; cwd?: unknown; task?: unknown; repo?: unknown } | null;
      const host = String(body?.host ?? "");
      if (!HOST_NAME.test(host) || !hostSockets(this.termSockets, host).length) return json({ error: L("That machine has no terminal on (switch it on in Settings → Machines, or set [terminal] enabled = true there)", "这台机器没有开启终端（在 设置 → 机器 里开启，或在它的配置里写 [terminal] enabled = true）"), code: "host_offline" }, 404);
      if (this.level() === "shed") return json({ error: L("Over today's free-plan budget; terminals are off until 00:00 UTC", "今日免费额度已用尽，终端暂停到 UTC 零点"), code: "shed" }, 503);
      if (openSessions(this.termSockets) >= MAX_SESSIONS) return json({ error: L("Too many open terminals", "打开的终端太多了"), code: "busy" }, 429);
      // a code given within the last TERM_GRACE_MS opens terminals for the same login without asking again; a new code is always accepted and renews it
      const unlocked = unlockedFor(this.get("term_unlock"), who.session);
      if (!unlocked || body?.totp) {
        const bad = await this.askTotp(req, body?.totp, L(`asked for a terminal on ${host}`, `想在 ${host} 上打开终端`));
        if (bad) return bad;
        this.set("term_unlock", { session: who.session, until: Date.now() + TERM_GRACE_MS });
      }
      const until = Number(this.get("term_unlock")?.until) || 0;
      return json({ ticket: this.tickets.issue(who.session, host, req.headers.get("user-agent") ?? "", Date.now(), typeof body?.term === "string" ? body.term : "", cleanTarget(body)), unlocked_until: until });
    }
    if (p === "/api/term" && m === "GET") {
      if (!ws) return json({ error: "websocket expected" }, 426);
      const t = this.tickets.redeem(url.searchParams.get("ticket") ?? "", who.session);
      if (!t) return json({ error: "bad ticket" }, 403);
      const target = hostSockets(this.termSockets, t.host)[0];
      if (!target) return json({ error: "host offline" }, 404);
      if (openSessions(this.termSockets) >= MAX_SESSIONS) return json({ error: "busy" }, 429);
      const id = randomHex(16), size = clampSize(url.searchParams.get("cols"), url.searchParams.get("rows"));
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["to", sessionTag(id), "k:" + who.session.slice(0, 32)]);
      server.serializeAttachment({ host: t.host });
      try { target.send(JSON.stringify({ type: "open", id, ...size, ...(t.term ? { term: t.term } : {}), ...t.target })); } catch { try { server.close(1011, "host offline"); } catch {} }
      setTimeout(() => { // the machine never answered: free the slot instead of leaving a dead terminal
        if (!this.ctx.getWebSockets(sessionTag(id)).some((w) => this.ctx.getTags(w).includes("tp"))) try { server.close(1011, "host did not answer"); } catch {}
      }, 15_000);
      this.append({ from: "hub", kind: "notice", text: L(`Terminal opened on ${t.host}${targetNote(t.target)} from ${deviceOf(t.ua)}.`, `终端已在 ${t.host}${targetNote(t.target)} 上打开（来自 ${deviceOf(t.ua)}）。`) });
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "not found" }, 404);
  }

  /** Remote screen control WebRTC signaling (cloud/src/screen.ts). Strictly signaling-only: media and input travel P2P. */
  async screen(p: string, m: string, req: Request, url: URL, who: "machine" | { session: string; scope: "owner" | "mcp" }): Promise<Response> {
    const ws = req.headers.get("upgrade") === "websocket";
    const hostName = (req.headers.get("x-noop-host") ?? "").trim();
    if (p === "/api/screen/host") {
      if (who !== "machine") return json({ error: "forbidden" }, 403);
      if (!ws) return json({ error: "websocket expected" }, 426);
      if (!HOST_NAME.test(hostName)) return json({ error: "bad host name" }, 400);
      const ip = req.headers.get("cf-connecting-ip") ?? "";
      if (this.screenHeldOff(hostName)) return json({ error: "remote screen switched off" }, 403);
      const old = screenHostSockets(this.termSockets, hostName);
      const alive = old.length ? await this.probeScreenSockets(old) : [];
      // The off switch may have been flipped while we were probing; its handler only closed the sockets it knew about.
      if (this.screenHeldOff(hostName)) return json({ error: "remote screen switched off" }, 403);
      for (const o of old) try { o.close(1000, "replaced"); } catch {}
      if (alive.length && this.termAlertDue(`screen-twice:${hostName}`)) {
        const was = alive.map((w) => (w as unknown as WebSocket).deserializeAttachment?.() as { ip?: string } | null).map((a) => a?.ip).filter(Boolean).join(", ");
        this.append({ from: "hub", kind: "notice", text: L(`${hostName} registered its remote screen host again while an earlier connection was still answering (new IP ${ip || "unknown"}${was ? `, earlier IP ${was}` : ""}).`, `${hostName} 的远程控制主机在旧连接仍然响应时又注册了一次（新连接 IP ${ip || "未知"}${was ? `，旧连接 IP ${was}` : ""}）。`) });
      }
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["screenhost", `sh:${hostName}`]);
      server.serializeAttachment({ ip, at: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (p === "/api/screen/pipe") {
      if (who !== "machine") return json({ error: "forbidden" }, 403);
      if (!ws) return json({ error: "websocket expected" }, 426);
      const id = url.searchParams.get("id") ?? "";
      if (!SESSION_ID.test(id)) return json({ error: "bad session" }, 400);
      const peers = this.ctx.getWebSockets(screenSessionTag(id));
      const owner = peers.find((w) => this.ctx.getTags(w).includes("so"));
      if (!owner || owner.deserializeAttachment()?.host !== hostName || peers.some((w) => this.ctx.getTags(w).includes("sp"))) {
        return json({ error: "no such session" }, 404);
      }
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["sp", screenSessionTag(id)]);
      try { owner.send(JSON.stringify({ type: "ready" })); } catch {}
      return new Response(null, { status: 101, webSocket: client });
    }
    if (who === "machine") return json({ error: "owner session required" }, 403);
    if (p === "/api/screen/hosts" && m === "GET") {
      const names = new Set<string>();
      for (const w of this.ctx.getWebSockets("screenhost")) {
        for (const t of this.ctx.getTags(w)) if (t.startsWith("sh:")) names.add(t.slice(3));
      }
      return json({ hosts: [...names].sort(), enabled: this.screenEnabled(), level: this.level() });
    }
    if (p === "/api/screen/enable" && m === "POST") {
      const body = (await req.json().catch(() => null)) as { host?: unknown; enabled?: unknown; totp?: unknown } | null;
      const host = String(body?.host ?? "");
      if (!HOST_NAME.test(host) || typeof body?.enabled !== "boolean") return json({ error: "host and enabled required" }, 400);
      if (body.enabled) {
        const bad = await this.askTotp(req, body.totp, L(`switched remote screen on for ${host}`, `想为 ${host} 开启远程控制`));
        if (bad) return bad;
      }
      const list = new Set(this.screenEnabled());
      if (body.enabled) list.add(host); else list.delete(host);
      this.set("screen_enabled", { hosts: [...list].sort() });
      const off: Record<string, number> = { ...(this.get("screen_off") ?? {}) };
      for (const [h, until] of Object.entries(off)) if (Number(until) <= Date.now()) delete off[h];
      if (body.enabled) delete off[host]; else off[host] = Date.now() + 10 * 60_000;
      this.set("screen_off", off);
      this.toInbox({ type: "screen", host, enabled: body.enabled });
      if (!body.enabled) {
        for (const w of screenHostSockets(this.termSockets, host)) try { w.close(1000, "remote screen switched off"); } catch {}
        for (const w of this.ctx.getWebSockets("so")) {
          if (w.deserializeAttachment()?.host === host) {
            closeScreenPeers(this.termSockets, w, "remote screen switched off");
            try { w.close(1000, "remote screen switched off"); } catch {}
          }
        }
      }
      this.append({ from: "hub", kind: "notice", text: body.enabled ? L(`Remote screen on ${host} was switched on (2FA confirmed).`, `${host} 的远程控制已开启（已通过两步验证）。`) : L(`Remote screen on ${host} was switched off.`, `${host} 的远程控制已关闭。`) });
      return json({ ok: true, enabled: [...list].sort() });
    }
    if (p === "/api/screen/ticket" && m === "POST") {
      const body = (await req.json().catch(() => null)) as { host?: unknown; totp?: unknown; fps?: unknown; bitrate_kbps?: unknown } | null;
      const host = String(body?.host ?? "");
      if (!HOST_NAME.test(host) || !screenHostSockets(this.termSockets, host).length) {
        return json({ error: L("That machine does not have remote screen enabled", "这台机器没有开启远程控制（在 设置 → 机器 里开启，或在它的配置里写 [screen] enabled = true）"), code: "host_offline" }, 404);
      }
      if (this.level() === "shed") {
        return json({ error: L("Over today's free-plan budget; remote screen is paused until 00:00 UTC", "今日免费额度已用尽，远程控制暂停到 UTC 零点"), code: "shed" }, 503);
      }
      if (openScreenSessions(this.termSockets) >= MAX_SCREEN_SESSIONS) {
        return json({ error: L("Too many open remote screen sessions", "打开的远程控制会话太多了"), code: "busy" }, 429);
      }
      // One unlock record per owner session, so another browser's ticket never overwrites this one's grace period.
      const unlocks: Record<string, number> = {};
      for (const [s, u] of Object.entries((this.get("screen_unlock") ?? {}) as Record<string, unknown>)) if (Number(u) > Date.now()) unlocks[s] = Number(u);
      if (!(unlocks[who.session] > Date.now()) || body?.totp) {
        const bad = await this.askTotp(req, body?.totp, L(`asked for remote screen on ${host}`, `想远程控制 ${host}`));
        if (bad) return bad;
        unlocks[who.session] = Date.now() + SCREEN_GRACE_MS;
        this.set("screen_unlock", unlocks);
      }
      const params = clampScreenParams(body);
      const iceServers = await buildIceServers(this.env, who.session);
      const until = unlocks[who.session] || 0;
      const ticket = this.screenTickets.issue(who.session, host, req.headers.get("user-agent") ?? "", params, iceServers);
      return json({ ticket, ice_servers: iceServers, fps: params.fps, bitrate_kbps: params.bitrate_kbps, unlocked_until: until });
    }
    if (p === "/api/screen" && m === "GET") {
      if (!ws) return json({ error: "websocket expected" }, 426);
      const t = this.screenTickets.redeem(url.searchParams.get("ticket") ?? "", who.session);
      if (!t) return json({ error: "bad ticket" }, 403);
      const target = screenHostSockets(this.termSockets, t.host)[0];
      if (!target) return json({ error: "host offline" }, 404);
      if (openScreenSessions(this.termSockets) >= MAX_SCREEN_SESSIONS) return json({ error: "busy" }, 429);
      const id = randomHex(16);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["so", screenSessionTag(id)]);
      server.serializeAttachment({ host: t.host });
      try {
        target.send(JSON.stringify({
          type: "open",
          id,
          ice_servers: t.iceServers,
          fps: t.fps,
          bitrate_kbps: t.bitrate_kbps,
        }));
      } catch {
        try { server.close(1011, "host offline"); } catch {}
      }
      setTimeout(() => {
        if (!this.ctx.getWebSockets(screenSessionTag(id)).some((w) => this.ctx.getTags(w).includes("sp"))) {
          try { server.close(1011, "host did not answer"); } catch {}
        }
      }, 15_000);
      this.append({ from: "hub", kind: "notice", text: L(`Remote screen session opened on ${t.host} from ${deviceOf(t.ua)}.`, `远程控制已在 ${t.host} 上打开（来自 ${deviceOf(t.ua)}）。`) });
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "not found" }, 404);
  }

  /** Ask machine screen host sockets whether anyone is there; resolves to the ones that answered within `probeMs`. */
  probeScreenSockets(socks: WebSocket[]): Promise<WebSocket[]> {
    return new Promise((resolve) => {
      const nonce = randomHex(8), alive: WebSocket[] = [];
      let waiting = 0;
      const done = () => { clearTimeout(timer); this.screenProbes.delete(nonce); resolve(alive); };
      const timer = setTimeout(done, this.probeMs);
      this.screenProbes.set(nonce, (ws) => { alive.push(ws); if (alive.length >= waiting) done(); });
      for (const w of socks) try { w.send(JSON.stringify({ type: "probe", n: nonce })); waiting++; } catch { /* dead */ }
      if (!waiting) done();
    });
  }

  /** Ask machine terminal sockets whether anyone is there; resolves to the ones that answered within `probeMs`. */
  probeMs = PROBE_MS;
  probeTermSockets(socks: Sock[]): Promise<Sock[]> {
    return new Promise((resolve) => {
      const nonce = randomHex(8), alive: Sock[] = [];
      let waiting = 0;
      const done = () => { clearTimeout(timer); this.termProbes.delete(nonce); resolve(alive); };
      const timer = setTimeout(done, this.probeMs);
      this.termProbes.set(nonce, (ws) => { alive.push(ws); if (alive.length >= waiting) done(); });
      for (const w of socks) try { w.send(JSON.stringify({ type: "probe", n: nonce })); waiting++; } catch { /* dead */ }
      if (!waiting) done();
    });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) { // incoming frames bill as 1/20 of a request (pings are auto-answered)
    this.settle(1 / 20, "ws");
    if (typeof data === "string" && data.length < 100 && data.includes("probe-ack") && this.ctx.getTags(ws).includes("termhost")) {
      try { const d = JSON.parse(data) as { type?: unknown; n?: unknown }; if (d.type === "probe-ack") this.termProbes.get(String(d.n))?.(ws); } catch {}
      return;
    }
    if (typeof data === "string" && data.length < 100 && data.includes("probe-ack") && this.ctx.getTags(ws).includes("screenhost")) {
      try { const d = JSON.parse(data) as { type?: unknown; n?: unknown }; if (d.type === "probe-ack") this.screenProbes.get(String(d.n))?.(ws); } catch {}
      return;
    }
    if (this.ctx.getTags(ws).some((t) => t.startsWith("ss:"))) {
      if (this.level() === "shed") { closeScreenPeers(this.termSockets, ws, "budget"); try { ws.close(1013, "over today's budget"); } catch {} return; }
      if (!forwardScreen(this.termSockets, ws, data)) try { ws.close(1009, "signaling only"); } catch {}
      return;
    }
    if (data != null && this.ctx.getTags(ws).some((t) => t.startsWith("ts:"))) {
      if (this.level() === "shed") { closePeers(this.termSockets, ws, "budget"); try { ws.close(1013, "over today's budget"); } catch {} return; } // established terminals stop too
      if (!forward(this.termSockets, ws, data)) try { ws.close(1009, "bad frame"); } catch {}
    }
  }
  webSocketClose(ws: WebSocket) {
    try { ws.close(); } catch {}
    const tags = this.ctx.getTags(ws);
    if (tags.some((t) => t.startsWith("ts:"))) closePeers(this.termSockets, ws);
    if (tags.some((t) => t.startsWith("ss:"))) closeScreenPeers(this.termSockets, ws);
    if (tags.includes("host")) { this.touchHost(); this.pushStatus(); }
    if (tags.includes("owner")) this.tellWatchers();
    this.settle(0, "ws");
  }
  webSocketError(ws: WebSocket) { this.webSocketClose(ws); }
}
