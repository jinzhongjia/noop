// noop init: set up this machine's data and its link to the Worker. Running the daemon (`noop run`) as a service
// is left to the package that installed it, such as `brew services`.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA, P } from "./core";
import { machineName } from "./machine";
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

/** Worker host: owner email login → POST /api/host/join → this machine's own revocable token (never the fleet-wide HUB_TOKEN). */
async function joinViaLogin(url: string, host: string): Promise<string | null> {
  const post = async (path: string, body: unknown, auth?: string) => {
    const r = await fetch(url + path, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } }).catch(() => null);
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
  const j = await post("/api/host/join", { host }, v.json.session);
  // No logout here: the machine token lives and dies with this login (logging it out kills the token; `noop revoke-sessions` is root-key only and sweeps all machine tokens).
  if (!j.ok || !j.json?.token) { console.error(`join failed (${j.status}): ${j.json?.error ?? ""}; or use: noop init ${url} --token <machine-token>`); return null; }
  const token = String(j.json.token);
  // An older Worker or CLI pairing can hand back a token that is already dead (e.g. its login was logged out): check it now.
  const chk = await fetch(url + "/api/status", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!chk?.ok) { console.error(`the new machine token does not work (GET /api/status: ${chk ? `HTTP ${chk.status}` : "no response"}); upgrade the Worker and this CLI together, then run init again`); return null; }
  return token;
}

/** `hub init [<hub-url>] [--token <machine-token>]` (the default): join an existing hub as a worker and mirror its data.
 *  `hub init --primary [<worker-url> --token <machine-token>]`: the fleet's one primary: seed templates and push them,
 *  or join a Worker that is already deployed.
 *  A host already set up as the primary (or already joined) keeps its role when init runs again. */
export async function init(opts: { worker?: string; token?: string; primary?: boolean } = {}) {
  const { commitPush, pull, loadConfig } = await import("./core");
  const { readHubToml, syncMode, writeHubToml } = await import("./sync");
  mkdirSync(DATA, { recursive: true });
  const me = machineName();
  const joined = readHubToml().cloud?.url;
  const primaryHere = existsSync(P("config.toml")) && new RegExp(`^\\s*primary\\s*=\\s*"${me}"`, "m").test(readFileSync(P("config.toml"), "utf8"));
  if (!opts.primary && !primaryHere) {
    const url = (opts.worker || joined || (prompt("your noop URL (e.g. https://noop.example.com; set up the first machine with --primary):") ?? "")).trim().replace(/\/$/, "");
    if (!url) { console.error("no noop URL: run init <noop-url>, or init --primary on the machine that hosts it"); process.exitCode = 1; return; }
    let token = opts.token ?? (url === joined ? readHubToml().server?.token : undefined);
    // a saved token that the Worker now refuses (expired, revoked) must not skip the login: ask for a new one
    if (token && !opts.token) {
      const chk = await fetch(url + "/api/status", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
      if (chk?.status === 401) { console.error("the saved machine token was refused (revoked or expired); logging in again"); token = undefined; }
    }
    token ??= await joinViaLogin(url, me) ?? undefined;
    if (!token) { process.exitCode = 1; return; }
    writeHubToml({ cloud: { url }, server: { token } });
    // The first pull mirrors all of the data and can take minutes: show it moving instead of a silent terminal.
    let shown = false;
    const progress = (files: number, bytes: number) => {
      shown = true;
      process.stdout.write(`\r  syncing from ${url}: ${files.toLocaleString("en-US")} files, ${(bytes / 1e6).toFixed(1)} MB`);
    };
    const synced = await pull({ progress });
    if (shown) process.stdout.write("\n");
    if (!synced) { console.error(`could not sync from ${url} (check the URL / token)`); process.exitCode = 1; return; }
    writeLocalConfig(me);
    console.log(`✔ joined ${url}; data mirrored to ${DATA}\n  next: noop run   (or start it with your package's service, e.g. brew services start noop)`);
    return;
  }
  // `init --primary <url> --token <HUB_TOKEN>`: join a Worker that is already deployed (a new primary for an existing
  // fleet)
  const adopt = opts.primary && opts.worker ? adoptedWorker(opts.worker, opts.token) : undefined;
  if (adopt === null) { process.exitCode = 1; return; }
  if (adopt) writeHubToml({ cloud: adopt.cloud, server: { token: adopt.token } });
  if (await syncMode() === "remote" && !(await pull()) && adopt) { // re-running init: start from what the Worker has
    console.error(`could not sync from ${adopt.cloud.url}: check the URL and that --token is the Worker's HUB_TOKEN`);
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
  // the machine token is the Worker's HUB_TOKEN; it stays machine-local (noop.toml), not in the shared data
  if (!readHubToml().server?.token && !loadConfig().server?.token) writeHubToml({ server: { token: crypto.randomUUID().replace(/-/g, "") } });
  writeLocalConfig(me);
  // init never deploys: the Worker is its own step (docs/deploy.md), so a machine with no Worker yet keeps data local
  if (await syncMode() === "remote" && !(await commitPush(`[${me}] init`))) console.error("could not push the initial data; it will sync on the next daemon tick");
  console.log(`✔ data: ${DATA}\n  next: noop run   (or start it with your package's service, e.g. brew services start noop)`);
}

/** The [cloud] settings for a Worker that is already deployed (a new primary taking over), or null with the
 *  reason printed. The Worker name is the first label of a workers.dev address; a custom domain keeps "noop". */
export function adoptedWorker(worker: string, token?: string): { cloud: { url: string; name: string }; token: string } | null {
  const url = worker.trim().replace(/\/$/, "");
  if (!/^https?:\/\/[^/\s]+$/.test(url)) { console.error(`not a Worker address: ${worker} (e.g. https://noop.<you>.workers.dev)`); return null; }
  if (!token?.trim()) { console.error("--token is required: the Worker's HUB_TOKEN"); return null; }
  const name = url.match(/^https:\/\/([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/i)?.[1] ?? "noop";
  return { cloud: { url, name }, token: token.trim() };
}

function writeLocalConfig(me: string) {
  if (!existsSync(P("config.local.toml")))
    writeFileSync(P("config.local.toml"), `# per-machine overrides & secrets (never synced)\n[host]\n# name = "${me}"\n# caps = []\n# max_parallel = 3\n# unattended = true  # a Mac nobody sits at: agents use all its cores, not only the efficiency cores\n# bench_tasks = 2  # benchmark tasks side by side; their measurements still run one at a time\n\n[notify]\n# slack_bot_token = ""\n# discord_bot_token = ""\n`, { mode: 0o600 }); // it holds keys
}
