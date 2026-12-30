// The one egress to the Worker (the hub). Every request that carries this machine's hub token goes through hubFetch (or
// hubWsHeaders for a WebSocket upgrade): it adds `Authorization: Bearer` and, when the token is bound to this machine's
// DPoP key, the `DPoP` proof. test/hub-egress.test.ts fails when other code builds a hub Bearer header.
// Tokens that are not the hub's (guest worker, owner session, Slack, ntfy, model APIs) are separate flows and do not use this.
import { type DpopKey, dpopHeader, keyStore, loadKey } from "./dpop";
import type { Cfg } from "./core";

export type TokenState = "none" | "root" | "bound" | "unbound";
export type HubOpts = {
  /** Use this token instead of cfg.server.token (a freshly minted one, before it is saved). */
  token?: string;
  /** Use this key (null: send no proof) instead of the saved one. */
  key?: DpopKey | null;
  /** A 6-digit authenticator code: step-up for root-only routes when no HUB_TOKEN is on this machine. */
  totp?: string;
  /** Test seam. */
  fetcher?: typeof fetch;
};

export const hubBase = (cfg: Cfg): string => String(cfg.cloud?.url ?? cfg.server?.url ?? "").replace(/\/$/, "");
export const MACHINE_TOKEN_PREFIX = "m_";

/** The key this machine's token is bound to: the saved key, when noop.toml records its thumbprint (`[server] jkt`). */
export function boundKey(cfg: Cfg): DpopKey | null {
  const jkt = String(cfg.server?.jkt ?? "");
  if (!jkt) return null;
  const k = loadKey();
  return k && k.jkt === jkt ? k : null;
}

/** none: no token. bound: token + matching key. unbound: a joined-machine token (m_…) without its key (made before DPoP,
 *  or the key file is gone): it must be replaced by a new login. root: anything else, i.e. the Worker's HUB_TOKEN. */
export function tokenState(cfg: Cfg): TokenState {
  const t = String(cfg.server?.token ?? "");
  if (!t) return "none";
  if (boundKey(cfg)) return "bound";
  return t.startsWith(MACHINE_TOKEN_PREFIX) || cfg.server?.jkt ? "unbound" : "root";
}

function resolve(cfg: Cfg, pathOrUrl: string): string {
  return /^https?:\/\/|^wss?:\/\//i.test(pathOrUrl) ? pathOrUrl : hubBase(cfg) + pathOrUrl;
}

let warnedKey = false;
function warnKeyMissing() {
  if (warnedKey) return;
  warnedKey = true;
  console.error(`warning: this machine's token is bound to a device key, but the key file ${keyStore().describe()} is missing or does not match: requests go out without a DPoP proof and will be refused. Run noop init to log in again`);
}

/** Authorization (+ DPoP, + step-up) headers for one request to the hub. */
export function hubHeaders(cfg: Cfg, method: string, url: string, base: ConstructorParameters<typeof Headers>[0] = {}, o: HubOpts = {}): Headers {
  const h = new Headers(base);
  const token = o.token ?? String(cfg.server?.token ?? "");
  if (token) {
    if (o.token === undefined && cfg.server?.jkt && !boundKey(cfg)) warnKeyMissing();
    h.set("Authorization", `Bearer ${token}`);
    const key = o.key !== undefined ? o.key : boundKey(cfg);
    if (key) h.set("DPoP", dpopHeader(key, method, url, token));
  }
  if (o.totp) h.set("X-Noop-Totp", o.totp);
  return h;
}

export async function hubFetch(cfg: Cfg, pathOrUrl: string, init: RequestInit = {}, o: HubOpts = {}): Promise<Response> { // async: a bad URL or proof failure rejects, never throws synchronously
  const url = resolve(cfg, pathOrUrl);
  const headers = hubHeaders(cfg, init.method ?? "GET", url, init.headers, o);
  // never follow a redirect: it would carry the token (and a proof for the wrong URL) to another address
  return (o.fetcher ?? fetch)(url, { ...init, redirect: "manual", headers });
}

/** Headers for a WebSocket upgrade to the hub (Bun's WebSocket takes `{ headers }`). The proof is for GET on the
 *  http(s) form of the URL, which is what the Worker sees. */
export function hubWsHeaders(cfg: Cfg, wsUrl: string, extra: Record<string, string> = {}, o: HubOpts = {}): Record<string, string> {
  return Object.fromEntries(hubHeaders(cfg, "GET", wsUrl, extra, o).entries());
}

/** Why the Worker refused a DPoP request, in words; null when the reply is not a DPoP refusal. A clock problem names the clock. */
export async function dpopRefusal(r: Response): Promise<string | null> {
  if (r.status !== 401 && r.status !== 400) return null;
  const err = String(((await r.clone().json().catch(() => ({}))) as { error?: string }).error ?? "");
  if (!/dpop|proof/i.test(err)) return null;
  const skew = Date.parse(r.headers.get("date") ?? "") - Date.now();
  const clock = /iat|clock|skew|expired|future|stale/i.test(err) || Math.abs(skew) > 45_000;
  const hint = !clock ? "" : Number.isFinite(skew) && Math.abs(skew) > 5_000
    ? ` This machine's clock is ${Math.round(Math.abs(skew) / 1000)}s ${skew > 0 ? "behind" : "ahead of"} the server's: fix the machine clock (turn on automatic time) and try again.`
    : " Check this machine's clock (turn on automatic time): proofs are only valid within about a minute of the server's time.";
  return `the Worker rejected the DPoP proof (${err}).${hint}`;
}

/** Where the saved key lives (for messages; never the key). */
export const keyLocation = (): string => keyStore().describe();

/** Pull `--totp <code>` out of an argument list. */
export function takeTotpFlag(args: string[]): { totp?: string; args: string[] } {
  const i = args.indexOf("--totp");
  if (i < 0) return { args };
  return { totp: String(args[i + 1] ?? "").replace(/\s/g, "") || undefined, args: args.filter((_, j) => j !== i && j !== i + 1) };
}

/** Credentials for a root-only route (bind 2FA, revoke-sessions, export/import).
 *  - HUB_TOKEN in the environment: the root key, used for this one command and never written to disk;
 *  - a HUB_TOKEN-style token saved on this machine (legacy): used as is;
 *  - a logged-in machine (bound token): step-up with an authenticator code (X-Noop-Totp), once 2FA is bound.
 *  Returns null (after saying why) when none is available. */
export async function rootAuth(cfg: Cfg, flagTotp: string | undefined, twoFaBound: () => Promise<boolean>): Promise<HubOpts | null> {
  const env = process.env.HUB_TOKEN?.trim();
  if (env) return { token: env, key: null };
  const st = tokenState(cfg);
  if (st === "root") return {};
  if (st !== "bound") { console.error("this machine is not logged in (no usable token): run noop init"); return null; }
  if (!(await twoFaBound().catch(() => false))) {
    console.error("2FA is not bound yet, and binding it for the first time needs the root key (the Worker's HUB_TOKEN), which this machine does not keep.\n  Run once: HUB_TOKEN=<root key> noop 2fa setup   (the value is used for that command only and is not saved)");
    return null;
  }
  let totp = flagTotp; // one code serves one request: callers pass it for the first request only
  if (!totp && process.stdin.isTTY) totp = (prompt("6-digit code from the authenticator app (needed for this action):") ?? "").replace(/\s/g, "");
  if (!totp) { console.error("this action needs an authenticator code: add --totp <6 digits> (or set HUB_TOKEN for a one-off root run)"); return null; }
  return { totp };
}

/** rootAuth for a command that makes several requests: `--totp` serves the first one only; every later request (setup,
 *  confirm, a retry) asks for a new code, since a TOTP is single use. */
export function stepUpSource(cfg: Cfg, flagTotp: string | undefined, twoFaBound: () => Promise<boolean>): () => Promise<HubOpts | null> {
  let used = false;
  return async () => { const a = await rootAuth(cfg, used ? undefined : flagTotp, twoFaBound); used = true; return a; };
}
