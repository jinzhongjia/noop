// noop init: set up this machine's data and its link to the Worker. Running the daemon (`noop run`) as a service
// is left to the package that installed it, such as `brew services`.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA, P } from "./core";
import { machineName } from "./machine";
import { type DpopKey, createKey, loadKey } from "./dpop";
import { dpopRefusal, hubFetch, tokenState } from "./hub";
import { readHubToml, removeHubTomlKeys, syncMode, writeHubToml } from "./sync";
import { TEMPLATES } from "./templates";

const STATE_DIRS = [
  "tasks/proposed", "tasks/rejected", "tasks/waiting", "tasks/inbox", "tasks/active", "tasks/blocked", "tasks/failed", "tasks/done",
  "decisions/open", "decisions/closed", "journal", "fleet/hosts", "reports/daily", "evolution", "reviews",
];

/** Copy template files that don't exist yet (never overwrite user-evolved agents/memory/policies). */
function seedTemplates() {
  for (const [rel, content] of Object.entries(TEMPLATES)) {
    const target = P(rel);
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, content);
  }
  for (const d of STATE_DIRS) { mkdirSync(P(d), { recursive: true }); if (!readdirSync(P(d)).length) writeFileSync(P(d, ".gitkeep"), ""); }
}

/** The device key for a login: the saved one (a key file left by an earlier attempt is reused: it is not bound to anything yet), or a new one. */
function deviceKey(): DpopKey {
  return loadKey() ?? createKey(); // a key file that exists but cannot be read is an error (createKey), never overwritten
}

export type Login = { token: string; jkt?: string };

const CONFIRM_ROOT_REMOVAL = "The root key (HUB_TOKEN) saved in noop.toml will be REMOVED from this disk and this machine will have its own login instead. Make sure the root key is saved elsewhere (a password manager) first: otherwise it only exists in the Worker secret. Continue? [y/N]";

/** Worker host: owner email login → POST /api/host/join {host, jwk} → this machine's own revocable token, bound to this
 *  machine's DPoP key (never the fleet-wide HUB_TOKEN). Returns the token and the key thumbprint to record. */
export async function joinViaLogin(url: string, host: string, keepRoot = false): Promise<Login | null> {
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)) { console.error(`refusing ${url}: login codes and tokens would travel unencrypted. Use https:// (http:// only for localhost)`); return null; }
  const cfg = { cloud: { url } };
  const post = async (path: string, body: unknown, session?: string) => {
    const r = await hubFetch(cfg, path, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json" } }, { token: session ?? "", key: null }).catch(() => null); // an owner session, not a hub token: no device key
    return { ok: !!r?.ok, status: r?.status ?? 0, json: (await r?.json().catch(() => ({}))) as any };
  };
  const email = (prompt("owner email:") ?? "").trim();
  if (!email) return null;
  const s = await post("/api/auth/start", { email });
  if (!s.ok) { console.error(`login failed (${s.status}): ${s.json?.error ?? ""}`); return null; }
  const code = (prompt("code from the email:") ?? "").trim();
  const totp = (prompt("6-digit code from the authenticator app:") ?? "").replace(/\s/g, "");
  const v = await post("/api/auth/verify", { email, code, totp });
  if (!v.ok || !v.json?.session) { console.error(`verification failed (${v.status}): ${v.json?.error ?? ""}`); return null; }
  const key = deviceKey();
  const j = await post("/api/host/join", { host, jwk: key.pub }, v.json.session);
  // No logout here: the machine token lives and dies with this login (logging it out kills the token; `noop revoke-sessions` is root-key only and sweeps all machine tokens).
  if (!j.ok || !j.json?.token) { console.error(`join failed (${j.status}): ${j.json?.error ?? ""}; or use: noop init ${url} --token <machine-token>`); return null; }
  const token = String(j.json.token);
  // Only a Worker that confirms the binding gets a jkt recorded; an older one hands back a plain bearer token.
  const bound = j.json.bound === true;
  if (!bound) {
    console.error("warning: Worker too old, token not bound to the device key (the Worker did not confirm the binding): upgrade the Worker");
    if (keepRoot) { console.error("the saved root key was NOT replaced; run noop init again after upgrading the Worker"); return null; }
  }
  // An older Worker or CLI pairing can hand back a token that is already dead (e.g. its login was logged out): check it now.
  const chk = await hubFetch(cfg, "/api/status", { signal: AbortSignal.timeout(30_000) }, { token, key }).catch(() => null);
  if (!chk?.ok) {
    const why = chk ? (await dpopRefusal(chk)) ?? `HTTP ${chk.status}` : "no response";
    console.error(`the new machine token does not work (GET /api/status: ${why}); upgrade the Worker and this CLI together, then run init again`);
    return null;
  }
  return bound ? { token, jkt: key.jkt } : { token };
}

/** Record a token in noop.toml, replacing the one there (a saved HUB_TOKEN leaves the disk). jkt = the thumbprint of the key it is bound to. */
function persistToken(login: Login) {
  const was = tokenState(readHubToml());
  writeHubToml({ server: login.jkt ? { token: login.token, jkt: login.jkt } : { token: login.token } });
  if (!login.jkt) removeHubTomlKeys("server", ["jkt"]); // a stale thumbprint would claim a binding this token does not have
  if (was === "root" && login.jkt) console.log("✔ the root key (HUB_TOKEN) saved in noop.toml is gone: this machine now has its own login, bound to a device key");
  const local = P("config.local.toml");
  if (existsSync(local) && /^\s*token\s*=/m.test((readFileSync(local, "utf8").split(/^\[/m).find((x) => x.startsWith("server]")) ?? ""))) // it would override the token above
    console.error(`note: ${local} has its own [server] token, which overrides noop.toml: remove that line`);
}

const warnStored = (token: string) => console.error(token.startsWith("m_")
  ? "warning: a machine token given with --token is not bound to a device key, so anyone who reads noop.toml can use it. Prefer: noop init (email login), which binds it to a key on this machine."
  : "warning: --token stores a root key (HUB_TOKEN) in plain text on this machine. Prefer: noop init (email login: no root key on disk; with --primary it makes this machine the primary).");

/** A token already saved for this hub that has to be replaced by a login: it was refused (revoked), it is a root key, or it
 *  is a machine token without a device key. undefined: nothing to replace (use what is saved, or log in fresh);
 *  null: the login failed; otherwise the new login. */
const KEEP = Symbol("keep the saved root key");
const httpRefused = (url: string) => !/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url);
async function replaceSavedToken(url: string, me: string, interactive: boolean): Promise<Login | null | undefined | typeof KEEP> {
  const saved = readHubToml();
  const state = tokenState(saved);
  const sameHub = !!saved.cloud?.url && String(saved.cloud.url).replace(/\/$/, "") === url;
  if (httpRefused(url)) { console.error(`refusing ${url}: login codes and tokens would travel unencrypted. Use https:// (http:// only for localhost)`); return null; }
  if (!sameHub) { // another hub (or none recorded): the saved token does not apply, but a saved root key must not be dropped without consent
    if (state !== "root") return undefined;
    if (!interactive) { console.error("note: noop.toml holds a root key; run noop init in a terminal to replace it. nothing changed"); return KEEP; }
    if (!/^y(es)?$/i.test((prompt(CONFIRM_ROOT_REMOVAL) ?? "").trim())) { console.error("kept the saved root key; nothing changed"); return KEEP; }
    return await joinViaLogin(url, me, true);
  }
  if (state === "none") return undefined;
  if (state === "bound") {
    const chk = await hubFetch(saved, `${url}/api/status`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (chk?.status !== 401) return undefined;
    console.error((await dpopRefusal(chk)) ?? "the saved machine token was refused (revoked or expired); logging in again");
    return await joinViaLogin(url, me);
  }
  if (!interactive) { console.error(`note: the token saved in noop.toml is ${state === "root" ? "a root key" : "not bound to a device key"}; run noop init in a terminal to log in and replace it`); return undefined; }
  if (state === "root") {
    const yes = /^y(es)?$/i.test((prompt(CONFIRM_ROOT_REMOVAL) ?? "").trim());
    if (!yes) { console.error("kept the saved root key; nothing changed"); return undefined; }
    return await joinViaLogin(url, me, true); // an old Worker cannot bind: then the root key must stay
  }
  console.error("the saved machine token is not bound to a device key (made before device keys); logging in again");
  return await joinViaLogin(url, me);
}

/** `hub init [<hub-url>] [--token <machine-token>]` (the default): join an existing hub as a worker and mirror its data.
 *  `hub init --primary [<worker-url>]`: the fleet's one primary: seed templates and push them, or log in to a Worker that
 *  is already deployed (email code + authenticator code, like any machine: no HUB_TOKEN is written to disk).
 *  `--token` still works (a machine token, or the Worker's HUB_TOKEN with --primary) but stores that secret on disk.
 *  A host already set up as the primary (or already joined) keeps its role when init runs again; a saved token that is
 *  not bound to a device key (a root key, or a machine token from before device keys) is replaced by a login. */
export async function init(opts: { worker?: string; token?: string; primary?: boolean; interactive?: boolean } = {}) {
  const { commitPush, pull, loadConfig } = await import("./core");
  const interactive = opts.interactive ?? !!process.stdin.isTTY;
  mkdirSync(DATA, { recursive: true });
  const me = machineName();
  const joined = readHubToml().cloud?.url;
  const primaryHere = existsSync(P("config.toml")) && new RegExp(`^\\s*primary\\s*=\\s*"${me}"`, "m").test(readFileSync(P("config.toml"), "utf8"));
  if (!opts.primary && !primaryHere) {
    const url = (opts.worker || joined || (prompt("your noop URL (e.g. https://noop.example.com; set up the first machine with --primary):") ?? "")).trim().replace(/\/$/, "");
    if (!url) { console.error("no noop URL: run init <noop-url>, or init --primary on the machine that hosts it"); process.exitCode = 1; return; }
    let login: Login | null | undefined | typeof KEEP;
    if (opts.token && httpRefused(url)) { console.error(`refusing ${url}: the token would travel unencrypted. Use https:// (http:// only for localhost)`); process.exitCode = 1; return; }
    if (opts.token) { warnStored(opts.token); login = { token: opts.token }; }
    else login = await replaceSavedToken(url, me, interactive);
    if (login === null || login === KEEP) { process.exitCode = 1; return; }
    // nothing to replace: keep what is saved for this hub (a bound token, or a root/unbound one that could not be replaced here), else log in
    login ??= String(joined ?? "").replace(/\/$/, "") === url && readHubToml().server?.token ? { token: String(readHubToml().server!.token), jkt: readHubToml().server?.jkt } : await joinViaLogin(url, me);
    if (!login) { process.exitCode = 1; return; }
    writeHubToml({ cloud: { url } });
    persistToken(login);
    // The first pull mirrors all of the data and can take minutes: show it moving instead of a silent terminal.
    let shown = false;
    const progress = (files: number, bytes: number) => {
      shown = true;
      process.stdout.write(`\r  syncing from ${url}: ${files.toLocaleString("en-US")} files, ${(bytes / 1e6).toFixed(1)} MB`);
    };
    const synced = await pull({ progress });
    if (shown) process.stdout.write("\n");
    if (!synced) { console.error(`could not sync from ${url} (check the URL / token / this machine's clock)`); process.exitCode = 1; return; }
    writeLocalConfig(me);
    console.log(`✔ joined ${url}; data mirrored to ${DATA}\n  next: noop run   (or start it with your package's service, e.g. brew services start noop)`);
    return;
  }
  // `init --primary <url>`: join a Worker that is already deployed (a new primary for an existing fleet): by login, or
  // (older way, stores a root key on disk) with --token <HUB_TOKEN>
  let adopt: { cloud: { url: string; name: string }; login: Login } | undefined;
  if (opts.primary && opts.worker) {
    const a = adoptedWorker(opts.worker, opts.token, !!opts.token);
    if (!a) { process.exitCode = 1; return; }
    if (opts.token && httpRefused(a.cloud.url)) { console.error(`refusing ${a.cloud.url}: the token would travel unencrypted. Use https:// (http:// only for localhost)`); process.exitCode = 1; return; }
    let login: Login | null | undefined | typeof KEEP;
    if (opts.token) { warnStored(opts.token); login = { token: a.token }; }
    else {
      login = await replaceSavedToken(a.cloud.url, me, interactive);
      if (login === null || login === KEEP) { process.exitCode = 1; return; } // the login failed or was cancelled: do not fall back to the saved token
      login ??= (String(readHubToml().cloud?.url ?? "").replace(/\/$/, "") === a.cloud.url && readHubToml().server?.token ? { token: String(readHubToml().server!.token), jkt: readHubToml().server?.jkt } : await joinViaLogin(a.cloud.url, me));
    }
    if (!login) { process.exitCode = 1; return; }
    adopt = { cloud: a.cloud, login };
  } else if (primaryHere && joined && !opts.token) { // a primary set up before device keys: swap its root key for a login
    const login = await replaceSavedToken(String(joined).replace(/\/$/, ""), me, interactive);
    if (login === null || login === KEEP) { process.exitCode = 1; return; }
    if (login) persistToken(login);
  }
  if (adopt) { writeHubToml({ cloud: adopt.cloud }); persistToken(adopt.login); }
  if (await syncMode() === "remote" && !(await pull()) && adopt) { // re-running init: start from what the Worker has
    console.error(`could not sync from ${adopt.cloud.url}: check the URL, that the login/--token is valid and this machine's clock`);
    process.exitCode = 1;
    return;
  }
  seedTemplates();
  const cfgPath = P("config.toml");
  let cfg = readFileSync(cfgPath, "utf8");
  if (adopt) { // record it in the shared config too
    const block = `[cloud]\nurl = "${adopt.cloud.url}"\nname = "${adopt.cloud.name}"\n`;
    cfg = /^\[cloud\]/m.test(cfg) ? cfg.replace(/^\[cloud\][^\[]*/m, `${block}\n`) : `${cfg.trimEnd()}\n\n${block}`;
    writeFileSync(cfgPath, cfg);
  }
  if (cfg.includes('primary = "__PRIMARY__"')) {
    cfg = cfg.replace('primary = "__PRIMARY__"', `primary = "${me}"`)
      .replace('# url = "__URL__"', `url = "http://${me}:8787"`);
    writeFileSync(cfgPath, cfg);
    console.log(`this host (${me}) is the fleet primary`);
  }
  // with no Worker, the machine token is only a local secret for the chat server; it stays machine-local (noop.toml), not in the shared data
  if (!readHubToml().server?.token && !loadConfig().server?.token) writeHubToml({ server: { token: crypto.randomUUID().replace(/-/g, "") } });
  writeLocalConfig(me);
  // init never deploys: the Worker is its own step (docs/deploy.md), so a machine with no Worker yet keeps data local
  if (await syncMode() === "remote" && !(await commitPush(`[${me}] init`))) console.error("could not push the initial data; it will sync on the next daemon tick");
  console.log(`✔ data: ${DATA}\n  next: noop run   (or start it with your package's service, e.g. brew services start noop)`);
}

/** The [cloud] settings for a Worker that is already deployed (a new primary taking over), or null with the
 *  reason printed. The Worker name is the first label of a workers.dev address; a custom domain keeps "noop". */
export function adoptedWorker(worker: string, token?: string, requireToken = true): { cloud: { url: string; name: string }; token: string } | null {
  const url = worker.trim().replace(/\/$/, "");
  if (!/^https?:\/\/[^/\s]+$/.test(url)) { console.error(`not a Worker address: ${worker} (e.g. https://noop.<you>.workers.dev)`); return null; }
  if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(url)) { console.error(`refusing ${url}: login codes and tokens would travel unencrypted. Use https:// (http:// only for localhost)`); return null; }
  if (requireToken && !token?.trim()) { console.error("--token is required: the Worker's HUB_TOKEN"); return null; }
  const name = url.match(/^https:\/\/([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/i)?.[1] ?? "noop";
  return { cloud: { url, name }, token: (token ?? "").trim() };
}

function writeLocalConfig(me: string) {
  if (!existsSync(P("config.local.toml")))
    writeFileSync(P("config.local.toml"), `# per-machine overrides & secrets (never synced)\n[host]\n# name = "${me}"\n# caps = []\n# max_parallel = 3\n# unattended = true  # a Mac nobody sits at: agents use all its cores, not only the efficiency cores\n# bench_tasks = 2  # benchmark tasks side by side; their measurements still run one at a time\n\n[notify]\n# slack_bot_token = ""\n# discord_bot_token = ""\n`, { mode: 0o600 }); // it holds keys
}
