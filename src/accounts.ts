// One account per CLI: the CLI's own login on this machine, plus remote-assisted login via Slack/Discord and the app.
// Accounts are per machine (credentials never enter the shared data repo):
//   ~/.noop/accounts/state.json      → cooldowns, auth status, pending logins
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync, rmSync, statSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Cfg, AGENT_CLIS, L, P, allowedClis, cliName, commitPush, executionClis, executionModel, failoverAllowed, hm, hostAllowsCli, hostName, journal, refreshHeartbeat, setBeatAccounts, which, HOME_DIR } from "./core";
import { notify } from "./notify";
import { serverNow } from "./sync";
import { writeFileAtomic } from "./integrity";
import { cliCommand, startModel } from "./runner";
import { spawnBounded } from "./spawn";

const HOME = join(HOME_DIR, "accounts");
const STATE = join(HOME, "state.json");

import { gatewayAuth, codexGatewayAuth, usesGateway, accountGateway, isTransientOverload, networkBlocked, cliUnavailable, classify, classifyFor, resetTime, statedReset, quotaCooldownUntil, ACCOUNT_WIDE_QUOTA, CORE_QUOTA_WINDOWS, type Failure } from "./classify";
export * from "./classify";
export * from "./assisted-login";
import { loginIsPending, loginRetryDue, startLogin } from "./assisted-login";

export type Account = { cli: string; name: string; dir: string; default?: boolean; auth?: "oauth" | "api" };
export type QuotaWindow = {
  id: string;
  label: string;
  used_pct: number; // 0..100 integer
  reset_at?: string; // ISO-8601
  window_mins?: number;
};
export type AccountQuota = {
  source: "stream" | "api" | "cli";
  updated_at: string;
  plan?: string;
  windows: QuotaWindow[];
  credits?: string;
  status?: "ok" | "warning" | "exhausted";
  error?: string;
};
export type QuotaBackoff = { strikes: number; until?: string };
type ModelCooldown = { cooldown_until?: string; last_error?: string };
export type LoginState = { id: string; url: string; code?: string; needs_code: boolean; started: number };
export type AState = {
  cooldown_until?: string;
  models?: Record<string, ModelCooldown>;
  quota?: AccountQuota;
  quota_backoff?: QuotaBackoff;
  needs_login?: boolean; last_error?: string; login_id?: string; token?: string;
  /** The live assisted login while pending (url may still be empty until the CLI prints it). */
  login?: LoginState;
  /** Why the last login attempt could not start or did not finish, kept briefly for the app. */
  login_error?: string; login_error_at?: number;
  /** When the cooldown was last set, on the server's clock. */ limited_at?: string;
  cred?: number; told?: string; login_fails?: number; login_tried?: number;
};
export type State = { accounts: Record<string, AState>; seq: number; alerted?: Record<string, string>; login_seq?: Record<string, number> };

export const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { accounts: {}, seq: 0 });
export const save = (s: State) => {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { chmodSync(HOME, 0o700); } catch {}
  writeFileAtomic(STATE, JSON.stringify(s, null, 2), { mode: 0o600 });
  try { chmodSync(STATE, 0o600); } catch {}
};
export const key = (a: Account) => `${a.cli}-${a.name}`;
const userHome = () => process.env.HOME || homedir();

/** One read-change-write of accounts/state.json at a time across processes (daemon, CLI login helpers). */
export function updateState<T>(fn: (s: State) => T): T {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const lock = join(HOME, "state.lock");
  let denied = 0;
  for (;;) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPERM" && process.platform === "win32") {
        denied ||= Date.now();
        if (Date.now() - denied > 2000) throw e;
        Bun.sleepSync(5);
        continue;
      }
      if (code !== "EEXIST") throw e;
      denied = 0;
      try { if (Math.abs(Date.now() - statSync(lock).mtimeMs) > 5000) rmSync(lock, { force: true }); } catch {}
      Bun.sleepSync(5);
    }
  }
  try { const s = load(), out = fn(s); save(s); return out; } finally { rmSync(lock, { force: true }); }
}

/** Model the CLI is actually configured to run: an explicit model, else the CLI's own config default. */
export function resolvedModel(cfg: Cfg, cli: string, model?: string): string {
  const chosen = (model ?? executionModel(cfg, cli)).trim();
  if (chosen) return chosen;
  try { return startModel(cli, cliCommand(cli, cfg, false, [], { model: "" })) ?? ""; } catch { return ""; }
}

/** The single account a CLI on this machine has: its own login. */
export function defaultAccount(cli: string): Account {
  const base: Account = { cli, name: "default", dir: "", default: true };
  return { ...base, auth: usesGateway(base) ? "api" : "oauth" };
}
/** Accounts this machine may use for a CLI: [] when the owner switched that CLI off here (`fleet.host_clis`). */
export function accounts(cfg: Cfg, cli: string): Account[] {
  return hostAllowsCli(cfg, cli) ? [defaultAccount(cli)] : [];
}

/** Claude API credentials from this machine's ~/.claude/settings.json (the CLI's own config; Noop just uses it). */
export function claudeApiEnv(dir = join(userHome(), ".claude")): Record<string, string> {
  try {
    const env = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))?.env ?? {};
    return Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]
      .map((key) => [key, env[key]])
      .filter(([, value]) => typeof value === "string" && value.length));
  } catch { return {}; }
}

/** The subscription token this machine's assisted `claude setup-token` login saved. */
export function claudeOAuthToken(a: Account): string | undefined {
  return load().accounts[key(a)]?.token;
}

/** OpenCode v2 keeps its logins in its SQLite database (`credential` rows), not in a file: when one was last written,
 *  and the providers signed in (`integration_id`; `mcp_*` rows are MCP sign-ins). Never reads `value`, the secret. */
export function opencodeCredentials(db = join(process.env.XDG_DATA_HOME || join(userHome(), ".local", "share"), "opencode", "opencode.db")): { stamp: number; providers: string[] } {
  if (!existsSync(db)) return { stamp: 0, providers: [] };
  let d: Database | undefined;
  try {
    d = new Database(db, { readonly: true });
    const rows = d.query("SELECT integration_id AS id, active, time_updated AS at FROM credential").all() as { id: string | null; active: number | null; at: number }[];
    const providers = [...new Set(rows.filter((r) => r.active && r.id && !r.id.startsWith("mcp_")).map((r) => r.id!))].sort();
    return { stamp: Math.max(0, ...rows.map((r) => r.at)), providers };
  } catch { return { stamp: 0, providers: [] }; } finally { d?.close(); }
}

/** When the CLI's login was last written: a new login changes it. */
function credStamp(a: Account): number {
  const data = process.env.XDG_DATA_HOME || join(userHome(), ".local", "share");
  if (a.cli === "opencode") return opencodeCredentials(join(data, "opencode", "opencode.db")).stamp;
  if (a.cli === "devin") { try { return statSync(join(data, "devin", "credentials.toml")).mtimeMs; } catch { return 0; } }
  // Antigravity CLI keeps its Google login in the macOS Keychain
  if (a.cli === "agy") return process.platform === "darwin" ? keychainStamp("gemini", "antigravity") : 0;
  const dir = join(userHome(), a.cli === "claude" ? ".claude" : ".codex");
  const f = join(dir, a.cli === "claude" ? ".credentials.json" : "auth.json");
  try { return statSync(f).mtimeMs; } catch {}
  // On macOS Claude Code keeps its default login in the Keychain, not .credentials.json: without this the stamp is
  // always 0, a stale needs_login never clears after the owner logs in again, and the fleet stays paused for good.
  if (a.cli === "claude" && process.platform === "darwin") return keychainStamp("Claude Code-credentials");
  return 0;
}

/** Modification time of a macOS Keychain generic password (no secret is read), 0 if missing. */
function keychainStamp(service: string, account?: string): number {
  try {
    const r = Bun.spawnSync(["security", "find-generic-password", "-s", service, ...(account ? ["-a", account] : [])], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 ? parseKeychainMdat(r.stdout.toString()) : 0;
  } catch { return 0; }
}

/** `"mdat"<timedate>=0x… "20261126020914Z\000"` → epoch ms, 0 if absent. */
export function parseKeychainMdat(out: string): number {
  const m = out.match(/"mdat"<timedate>=\S*\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
}

export function usable(a: Account, model?: string): boolean {
  const all = load();
  const s = all.accounts[key(a)] ?? {};
  if (s.cooldown_until && !s.needs_login && s.last_error && /API Error: 50[234]\b/.test(s.last_error) && classify(s.last_error) === null) {
    // Older versions treated the gateway's vague retry hint as exhausted credits.
    all.accounts[key(a)] = { ...s, cooldown_until: undefined, told: undefined };
    save(all);
    return true;
  }
  if ((s.needs_login || s.cooldown_until || s.models) && s.cred !== undefined && credStamp(a) > s.cred) {
    // the owner logged in again (maybe another account): try it right away instead of waiting out the old limit
    all.accounts[key(a)] = { ...s, needs_login: false, cooldown_until: undefined, models: undefined, cred: undefined, told: undefined };
    save(all);
    return true;
  }
  if (s.needs_login) return false;
  if (s.cooldown_until && Date.parse(s.cooldown_until) >= Date.now()) return false;
  const m = model?.trim();
  if (m) {
    const mc = s.models?.[m]?.cooldown_until;
    if (mc && Date.parse(mc) >= Date.now()) return false;
  }
  return true;
}

/** The command that signs a CLI in on a machine, for notices. */
export const loginHint = (cli: string) => LOGIN_HINTS[cli] ?? `${cli} login`;
const LOGIN_HINTS: Record<string, string> = { claude: "claude /login", codex: "codex login", opencode: "opencode auth login", devin: "devin auth login", agy: "agy login" };

/** Pick an available (cli, account) honoring preference order. */
export function pickAccount(cfg: Cfg, clis: string[], modelOrMeta?: string | Record<string, string>): Account | null {
  for (const cli of clis) {
    const raw = typeof modelOrMeta === "string" ? modelOrMeta : executionModel(cfg, cli, modelOrMeta);
    const model = resolvedModel(cfg, cli, raw);
    for (const a of accounts(cfg, cli)) if (usable(a, model)) return a;
  }
  return null;
}

/** Where a CLI's work goes when all its accounts are spent, in order: the other agent CLIs in their default order. */
const OTHER_CLI: Record<string, string[]> = Object.fromEntries(AGENT_CLIS.map((c) => [c, AGENT_CLIS.filter((o) => o !== c)]));

/** After `failed` hit a quota/login wall (or nothing in `wanted` is usable when failed is null):
 *  another usable account of the same CLI first, else the other CLI when `crossOk` allows it. `exclude` skips
 *  accounts this run already tried, so a CLI that dies before answering cannot bounce the run back to itself. */
export function failoverAccount(cfg: Cfg, failed: Account | null, wanted: string[], installed: (cli: string) => boolean = (c) => hostAllowsCli(cfg, c) && which(c), crossOk: (cli: string) => boolean = () => true, exclude: (a: Account) => boolean = () => false, meta?: Record<string, string>): Account | null {
  const same = failed ? [failed.cli] : wanted;
  const first = same.filter(installed);
  for (const cli of first) {
    const model = resolvedModel(cfg, cli, executionModel(cfg, cli, meta));
    for (const a of accounts(cfg, cli)) if (usable(a, model) && !(failed && key(a) === key(failed)) && !exclude(a)) return a;
  }
  const execOrder = executionClis(cfg);
  const others = [...new Set([
    ...wanted.filter((c) => c && !first.includes(c) && installed(c) && crossOk(c)),
    ...execOrder.filter((c) => c && !first.includes(c) && installed(c) && crossOk(c)),
  ])];
  for (const cli of others) {
    const model = resolvedModel(cfg, cli, executionModel(cfg, cli, meta));
    for (const a of accounts(cfg, cli)) if (usable(a, model) && !exclude(a)) return a;
  }
  return null;
}

/** The account a task would start on here right now: a usable account of one of its own CLIs, else the failover
 *  its member policy allows. The picker asks this before claiming and processTask starts on it, so both follow one
 *  rule. Before they shared it the picker only checked that the CLI was installed: a Claude-only task with every
 *  Claude account cooling, on a host whose Codex was usable, was claimed, found unrunnable and put back on every
 *  tick — T-J0506 went inbox ↔ active over 4,100 times in an evening, ~95% of the Durable Object's rows written. */
export function taskAccount(cfg: Cfg, meta: Record<string, string>, installed: (cli: string) => boolean = (c) => hostAllowsCli(cfg, c) && which(c)): Account | null {
  const wanted = allowedClis(meta, cfg);
  return pickAccount(cfg, wanted.filter(installed), meta) ?? failoverAccount(cfg, null, wanted, installed, failoverAllowed(meta, cfg), undefined, meta);
}

/** Runs `attempt` on the CLI's usable accounts in order, the first configured one when none is usable. An attempt that
 *  hit a quota or login wall parks that account (as a task's would) and the next one is tried; any other miss stops,
 *  since another account would fail the same way. Used by one-shot calls (the judge) that have no task to requeue. */
export async function onAccounts<T>(cfg: Cfg, cli: string, attempt: (a: Account) => Promise<{ result: T | null; output: string }>, opts?: { onlyUsable?: boolean; model?: string }): Promise<T | null> {
  const list = accounts(cfg, cli);
  const model = resolvedModel(cfg, cli, opts?.model);
  const tries = list.filter((a) => usable(a, model));
  if (opts?.onlyUsable && !tries.length) return null;
  for (const a of tries.length ? tries : list.slice(0, 1)) {
    const { result, output } = await attempt(a);
    if (result !== null) return result;
    const kind = classifyFor(a, output);
    if (!kind) break;
    await reportFailure(a, kind, output, cfg, { model: model || undefined });
  }
  return null;
}

export function accountEnv(a: Account): Record<string, string> {
  const env: Record<string, string> = {};
  const gateway = accountGateway(a);
  // setup-token is this machine's own Claude login done through Noop; a gateway/API-key machine uses its own config.
  if (a.cli === "claude" && !gateway) {
    const tok = claudeOAuthToken(a);
    if (tok) env.CLAUDE_CODE_OAUTH_TOKEN = tok;
  }
  // Antigravity's ACP server ignores --settings and starts with the sign-in it saved last, so run it with the machine's
  // own mode when that is the Google login. API-key mode uses the machine's own settings/env.
  if (a.cli === "agy" && !gateway) env.NOOP_AGY_AUTH = "oauth-personal";
  return env;
}

export async function reportFailure(a: Account, kind: Failure, output: string, cfg: Cfg, opts?: { model?: string; resetsAt?: string }) {
  if (!kind) return;
  const { st, gateway } = updateState((s) => {
  const st = (s.accounts[key(a)] ??= {});
  const host = hostName(cfg);
  const model = opts?.model?.trim() || "";
  st.last_error = output.slice(-300);
  st.cred = credStamp(a);
  const gateway = kind === "auth" && accountGateway(a);
  if (kind === "quota") {
    st.limited_at = serverNow().toISOString();
    const explicitReset = opts?.resetsAt && Date.parse(opts.resetsAt) > Date.now()
      ? new Date(Date.parse(opts.resetsAt) + 60_000).toISOString()
      : undefined;
    if (isTransientOverload(output)) {
      const until = new Date(Date.now() + 3 * 60_000).toISOString();
      if (model) (st.models ??= {})[model] = { cooldown_until: until, last_error: output.slice(-300) };
      else st.cooldown_until = until;
      journal(host, `${key(a)}${model ? `/${model}` : ""} overloaded → brief cooldown 3m until ${hm(until)}`);
    } else if ((a.cli === "agy" || a.cli === "opencode") && model && !ACCOUNT_WIDE_QUOTA.test(output.slice(-4000))) {
      const until = explicitReset ?? quotaCooldownUntil(st.models?.[model]?.cooldown_until, output);
      (st.models ??= {})[model] = { cooldown_until: until, last_error: output.slice(-300) };
      journal(host, `${key(a)}/${model} hit usage limit → model cooldown until ${hm(until)}`);
    } else {
      st.cooldown_until = explicitReset ?? quotaCooldownUntil(st.cooldown_until, output);
      journal(host, `${key(a)} hit usage limit → cooldown until ${hm(st.cooldown_until)}`);
      if (st.told !== st.cooldown_until) {
        st.told = st.cooldown_until;
        const same = accounts(cfg, a.cli).filter((other) => key(other) !== key(a) && usable(other)).map((other) => `${other.cli}/${other.name}`);
        const others = [...same, ...executionClis(cfg).filter((c: string) => c !== a.cli && which(c) && accounts(cfg, c).some((other) => usable(other, executionModel(cfg, c))))];
        const until = new Date(st.cooldown_until), loc = L("en-US", "zh-CN");
        // Include the date when the cooldown ends on a different day.
        const day = until.toDateString() === new Date().toDateString() ? "" : `${until.toLocaleDateString(loc, { month: "short", day: "numeric" })} `;
        const at = day + until.toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" });
        void notify([L(`${cliName(a.cli)} (${host}) is out of quota. This account is on cooldown until ${at}.`, `${cliName(a.cli)}（${host}）额度用完了。此账号冷却至 ${at}。`),
          others.length
            ? L(`This machine can use ${others.join(", ")} where the member's CLI settings allow it.`, `本机的其他可用选项为 ${others.join("、")}，任务仍按角色配置分配。`)
            : L("No other configured account is available on this machine.", "本机配置的其他账号当前均不可用。"),
          L(`To recover now: run ${loginHint(a.cli)} on this machine to switch account; it is picked up automatically.`, `想马上恢复：在这台机器上运行 ${loginHint(a.cli)} 换个账号，登录后会自动接着用，不用等。`)].join("\n"),
          cfg, { kind: "notice" });
      }
    }
  } else if (gateway) {
    // Gateway/API-key auth has no OAuth login to refresh. Retrying `claude setup-token` / `codex login --device-auth`
    // against a gateway 401s or exits at once, which used to mail a dead login link every 30 minutes while parking
    // the account forever (L-0288…L-0310 for claude, L-0019…L-0073 for a codex gateway).
    st.needs_login = false;
    st.cooldown_until = new Date(Date.now() + 60 * 60_000).toISOString();
    st.limited_at = serverNow().toISOString();
    const day = new Date().toISOString().slice(0, 10);
    if (st.told !== `gateway:${day}`) {
      st.told = `gateway:${day}`;
      journal(host, `${key(a)} gateway auth failed → cooldown 1h (no OAuth login for gateway accounts)`);
      const alertCli = executionClis(cfg).find((c) => c !== a.cli && which(c)) ?? OTHER_CLI[a.cli]?.find((c) => which(c)) ?? OTHER_CLI[a.cli]?.[0] ?? AGENT_CLIS.find((c) => c !== a.cli)!;
      const other = cliName(alertCli);
      const where = a.cli === "claude" ? "~/.claude/settings.json (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN)"
        : a.cli === "codex" ? "~/.codex/config.toml ([model_providers.*]: experimental_bearer_token / env_key / base_url)"
        : a.cli === "agy" ? "GEMINI_API_KEY (modelProvider in ~/.gemini/antigravity-cli/settings.json)" : `${a.cli}'s own settings`;
      void notify([L(`${cliName(a.cli)} (${host}) authenticates through an API gateway and the gateway rejected the token. Tasks go to ${other} for now. No login link will be sent: replace the token in ${where}.`,
        `${cliName(a.cli)}（${host}）使用 API 网关鉴权，网关拒绝了令牌，任务暂时交给 ${other}。这里不适用 OAuth 登录，不会再发登录链接；请更换 ${where} 里的令牌。`)].join("\n"), cfg, { kind: "notice" });
    }
  } else {
    if (!st.needs_login) {
      st.login_tried = undefined;
      st.login_fails = undefined;
      // Once per episode: with every account parked, onAccounts still retries the first one on each router and judge
      // call, so journaling every refusal wrote this line ~1,400 times in a 25-hour outage and crowded every other
      // event out of the recent-journal block in agent prompts. Login attempts and their failures are journaled apart.
      journal(host, `🔑 ${key(a)} needs login`);
    }
    st.needs_login = true;
  }
  return { st, gateway };
  });
  if (kind === "auth" && !gateway && loginRetryDue(st)) await startLogin(a, cfg);
  await alertIfAllExhausted(cfg);
}

/** The model API refused this machine's network. Retrying is worth it (a proxy picks a different exit next
 *  time) but nothing on this machine can fix it, so tell the owner at most once every 6 hours instead of
 *  waking the medic on every run. */
export async function reportNetworkBlock(cfg: Cfg, host: string) {
  const changed = updateState((s) => {
    const last = s.alerted?.network ? Date.parse(s.alerted.network) : 0;
    if (Date.now() - last < 6 * 3600_000) return false;
    (s.alerted ??= {}).network = new Date().toISOString();
    return true;
  });
  if (!changed) return;
  journal(host, `🌐 the model API refused this machine's network (VPN / proxy / unsupported region); runs keep retrying`);
  await notify(L(`${host} cannot reach the model API: it refuses this machine's network (a VPN, proxy, or an unsupported region). Signing in again does not help — check the VPN or proxy on that machine and pick an exit in a supported country.`,
    `${host} 连不上模型 API：对方拒绝了这台机器的网络（VPN、代理或不支持的地区）。重新登录没用——请检查那台机器上的 VPN/代理，换一个受支持地区的节点。`), cfg, { kind: "notice" });
}

async function alertIfAllExhausted(cfg: Cfg) {
  const clis: string[] = executionClis(cfg);
  const installed = clis.filter((c) => hostAllowsCli(cfg, c) && which(c));
  if (pickAccount(cfg, installed)) return;
  // no allowed CLI is the owner's own pause, not an outage to report
  const on = installed.flatMap((c) => accounts(cfg, c));
  if (!on.length) return;
  const s = load();
  const last = s.alerted?.all ? Date.parse(s.alerted.all) : 0;
  if (Date.now() - last < 3 * 3600_000) return;
  (s.alerted ??= {}).all = new Date().toISOString();
  save(s);
  const lines = on.map((a) => {
    const st = load().accounts[key(a)] ?? {};
    return L(`• ${key(a)}: ${st.needs_login ? "needs login" : st.cooldown_until ? `out of quota, back around ${new Date(st.cooldown_until).toLocaleTimeString()}` : "?"}`, `• ${key(a)}：${st.needs_login ? "需要登录" : st.cooldown_until ? `额度用尽，约 ${new Date(st.cooldown_until).toLocaleTimeString()} 恢复` : "?"}`);
  });
  await notify([L(`All AI accounts on ${hostName(cfg)} are unavailable, the fleet is paused:`, `${hostName(cfg)} 上所有 AI 账户都不可用，fleet 暂停中：`), ...lines,
    L(`Options: sign in again from the app (Settings → AI accounts), or run the CLI's login command on this machine.`, `可以：在 App 的「设置 → AI 账号」里重新登录，或在这台机器上运行对应 CLI 的登录命令。`)].join("\n"), cfg);
}

const IDENTITY_TTL_MS = 10 * 60_000;
const cliIdentityCache = new Map<string, { at: number; value?: string }>();
const identityInflight = new Map<string, Promise<void>>();
let identityGen = 0;
/** Forget the cached identity lookups (after a login finished). */
export function resetIdentityCache(): void {
  identityGen++;
  cliIdentityCache.clear();
  identityInflight.clear();
}
function cachedIdentity(cli: string): { fresh: boolean; value?: string } {
  const e = cliIdentityCache.get(cli);
  return e && Date.now() - e.at < IDENTITY_TTL_MS ? { fresh: true, value: e.value } : { fresh: false };
}

/** Devin `auth status` output: `User:\n  Name: …\n  Email: …`; no User ID, token or path ever. */
export function parseDevinAuthStatus(out: string): string | undefined {
  const email = out.match(/^\s*Email:\s*([^\s@]+@[^\s@]+\.[^\s@]+)\s*$/im)?.[1];
  if (email) return email;
  const name = out.match(/^\s*Name:\s*(.+?)\s*$/m)?.[1]?.trim();
  if (!name || /[\\/]/.test(name)) return undefined;
  return name.slice(0, 120);
}
/** Antigravity `login --status`: `Signed in as user@example.com (Google OAuth).` */
export function parseAgyLoginStatus(out: string): string | undefined {
  const m = out.match(/^\s*Signed in as\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?=\s|$|[).,;])/im);
  return m?.[1];
}
/** Claude `auth status` JSON: only the email field, when present. */
export function parseClaudeAuthStatus(out: string): string | undefined {
  try {
    const j = JSON.parse(out) as { email?: unknown };
    return typeof j?.email === "string" && j.email.trim() ? j.email.trim() : undefined;
  } catch { return undefined; }
}

function emailFromJson(value: unknown, trustedKey = false): string | undefined {
  const secretKey = /token|secret|password|passwd|credential|api[_-]?key|private/i;
  const visit = (v: unknown, key: string): string | undefined => {
    if (typeof v === "string") {
      const s = v.trim();
      if (!s || secretKey.test(key)) return undefined;
      if (s.includes("@") && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return s;
      if (trustedKey && /^(user|username|user_name|account|account_name|login)$/i.test(key) && s.length <= 120) return s;
      return undefined;
    }
    if (Array.isArray(v)) for (const x of v) { const r = visit(x, key); if (r) return r; }
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (secretKey.test(k)) continue;
        const r = visit(x, k);
        if (r) return r;
      }
    }
    return undefined;
  };
  return visit(value, "");
}

function hostOf(base: string | undefined): string | undefined {
  if (!base) return undefined;
  try { return new URL(base).host || undefined; } catch { return base; }
}

const devinCredentialsFile = () => join(process.env.XDG_DATA_HOME || join(userHome(), ".local", "share"), "devin", "credentials.toml");
function devinFileIdentity(): string | undefined {
  try { return emailFromJson(Bun.TOML.parse(readFileSync(devinCredentialsFile(), "utf8")), true); } catch { return undefined; }
}
function agyFileIdentity(): string | undefined {
  const home = userHome();
  const dir = join(home, ".gemini", "antigravity-cli");
  const files = [join(dir, "google_accounts.json"), join(dir, "account.json"), join(dir, "settings.json"),
    join(home, ".gemini", "google_accounts.json")];
  try {
    for (const f of readdirSync(dir)) if (/account/i.test(f) && f.endsWith(".json")) files.push(join(dir, f));
  } catch {}
  for (const f of [...new Set(files)]) {
    try {
      const email = emailFromJson(JSON.parse(readFileSync(f, "utf8")));
      if (email) return email;
    } catch {}
  }
  return undefined;
}

const streamText = async (s: unknown): Promise<string> => {
  if (!s) return "";
  if (typeof s === "string") return s;
  try { return await new Response(s as ReadableStream<Uint8Array>).text(); } catch { return ""; }
};
async function probeOutput(spawn: typeof Bun.spawn, argv: string[], env: Record<string, string | undefined>): Promise<string> {
  let proc: ReturnType<typeof Bun.spawn>;
  try { proc = spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env }); } catch { return ""; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = new Promise<string>((resolve) => {
    timer = setTimeout(() => { try { proc.kill(); } catch {} resolve(""); }, 5000);
  });
  try {
    const read = (async () => {
      const [out] = await Promise.all([
        streamText(proc.stdout),
        streamText(proc.stderr),
        Promise.resolve(proc.exited).catch(() => 0),
      ]);
      return out;
    })();
    return await Promise.race([read.catch(() => ""), timed]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function startIdentityProbe(cli: string, probe: () => Promise<string | undefined>): Promise<void> {
  const gen = identityGen;
  let task: Promise<void>;
  task = (async () => {
    let value: string | undefined;
    try { value = await probe(); } catch {}
    if (gen === identityGen) cliIdentityCache.set(cli, { at: Date.now(), value });
  })().finally(() => { if (identityInflight.get(cli) === task) identityInflight.delete(cli); });
  identityInflight.set(cli, task);
  return task;
}
/** Refresh the slow per-CLI identity probes off the heartbeat path (10-minute TTL per CLI, in-flight guarded). */
export async function refreshIdentities(cfg: Cfg, opts: { force?: boolean; spawn?: typeof Bun.spawn; which?: (c: string) => unknown } = {}): Promise<void> {
  void cfg;
  const force = opts.force === true;
  const spawn = opts.spawn ?? Bun.spawn;
  const installed = (c: string) => { try { return !!(opts.which ? opts.which(c) : which(c)); } catch { return false; } };
  const fresh = (cli: string) => !force && !!cliIdentityCache.get(cli) && Date.now() - cliIdentityCache.get(cli)!.at < IDENTITY_TTL_MS;
  const tasks: Promise<void>[] = [];
  const schedule = (cli: string, needed: boolean, probe: () => Promise<string | undefined>) => {
    const inflight = identityInflight.get(cli);
    if (inflight) { tasks.push(inflight); return; }
    if (!needed || fresh(cli)) return;
    tasks.push(startIdentityProbe(cli, probe));
  };
  const claude = defaultAccount("claude");
  const tok = accountGateway(claude) ? undefined : claudeOAuthToken(claude);
  schedule("claude", !!tok && installed("claude"), async () => {
    const out = await probeOutput(spawn, ["claude", "auth", "status"], { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: tok! });
    return parseClaudeAuthStatus(out);
  });
  const devin = devinCredentialsFile();
  schedule("devin", existsSync(devin) && !devinFileIdentity() && installed("devin"), async () => {
    return parseDevinAuthStatus(await probeOutput(spawn, ["devin", "auth", "status"], { ...process.env }));
  });
  const agy = defaultAccount("agy");
  schedule("agy", !accountGateway(agy) && !agyFileIdentity() && installed("agy"), async () => {
    return parseAgyLoginStatus(await probeOutput(spawn, ["agy", "login", "--status"], { ...process.env }));
  });
  await Promise.allSettled(tasks);
}

/** Who an account signs in as, without any secret or blocking process: local files first, cached probes second. */
export function accountIdentity(a: Account): string | undefined {
  const home = userHome();
  if (a.cli === "claude") {
    if (accountGateway(a)) return hostOf(claudeApiEnv().ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL) ?? "api.anthropic.com";
    if (claudeOAuthToken(a)) {
      const c = cachedIdentity("claude");
      return (c.fresh && c.value) || L("Subscription token (signed in through Noop)", "订阅令牌（通过 Noop 登录）");
    }
    try {
      const j = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
      return j?.oauthAccount?.emailAddress || undefined;
    } catch { return undefined; }
  }
  if (a.cli === "codex") {
    const dir = join(home, ".codex");
    if (codexGatewayAuth(dir)) {
      try {
        const conf = Bun.TOML.parse(readFileSync(join(dir, "config.toml"), "utf8")) as { model_provider?: string; model_providers?: Record<string, { base_url?: unknown }> };
        const base = conf.model_provider ? conf.model_providers?.[conf.model_provider]?.base_url : undefined;
        return hostOf(typeof base === "string" ? base : undefined) ?? "api.openai.com";
      } catch { return "api.openai.com"; }
    }
    try {
      const tok = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))?.tokens?.id_token;
      const claims = tok ? JSON.parse(Buffer.from(String(tok).split(".")[1], "base64url").toString()) : null;
      return claims?.email || undefined;
    } catch { return undefined; }
  }
  if (a.cli === "opencode") return opencodeCredentials().providers.join(", ") || undefined; // provider ids, never a secret
  if (a.cli === "devin") {
    const fileId = devinFileIdentity();
    if (fileId) return fileId;
    const c = cachedIdentity("devin");
    return c.fresh ? c.value : undefined;
  }
  if (a.cli === "agy") {
    if (accountGateway(a)) return L("Gemini API key", "Gemini API 密钥");
    const fileId = agyFileIdentity();
    if (fileId) return fileId;
    const c = cachedIdentity("agy");
    return c.fresh ? c.value : undefined;
  }
  return undefined;
}

export function getQuotaBackoff(a: Account): QuotaBackoff {
  return load().accounts[key(a)]?.quota_backoff ?? { strikes: 0 };
}

export function setQuotaBackoff(a: Account, backoff: QuotaBackoff | undefined): void {
  updateState((s) => {
    const st = (s.accounts[key(a)] ??= {});
    st.quota_backoff = backoff && (backoff.strikes > 0 || backoff.until) ? backoff : undefined;
  });
}

function quotaSignature(q?: AccountQuota): string {
  if (!q) return "";
  return JSON.stringify([q.status ?? "", q.plan ?? "", q.credits ?? "", q.error ?? "", q.windows.map((w) => [w.id, w.used_pct, w.reset_at ?? ""])]);
}

function maxIso(a: string | undefined, b: string): string {
  if (!a) return b;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Record passive stream or on-demand API/CLI quota observation without unnecessary disk writes. */
export function recordObservedQuota(a: Account, quota: AccountQuota, opts?: { rejected?: boolean; rejectedResetAt?: string | null; authoritative?: boolean }): void {
  const nowMs = Date.now();
  updateState((s) => {
    const st = (s.accounts[key(a)] ??= {});
    const unchanged = quotaSignature(st.quota) === quotaSignature(quota);
    if (unchanged && !opts?.rejected && !opts?.authoritative) return;
    st.quota = quota;
    let dirty = !unchanged;
    if (opts?.rejected) {
      const resetMs = opts.rejectedResetAt ? Date.parse(opts.rejectedResetAt) : NaN;
      const until = Number.isFinite(resetMs) && resetMs > nowMs
        ? new Date(resetMs + 60_000).toISOString()
        : new Date(nowMs + 60 * 60_000).toISOString();
      st.cooldown_until = maxIso(st.cooldown_until, until);
      st.last_error = "rate_limit_event: rejected";
      dirty = true;
    } else if (a.cli === "claude" || a.cli === "codex" || a.cli === "opencode") {
      const exhaustedResets = quota.windows
        .filter((w) => CORE_QUOTA_WINDOWS.has(w.id) && w.used_pct >= 100 && w.reset_at && Date.parse(w.reset_at) > nowMs)
        .map((w) => Date.parse(w.reset_at!));
      if (exhaustedResets.length) {
        const until = new Date(Math.max(...exhaustedResets) + 60_000).toISOString();
        st.cooldown_until = maxIso(st.cooldown_until, until);
        dirty = true;
      } else if (opts?.authoritative && !quota.error && quota.status !== "exhausted" && st.cooldown_until && !st.needs_login) {
        st.cooldown_until = undefined;
        st.told = undefined;
        dirty = true;
      }
    } else if (a.cli === "agy" && quota.windows.length > 0) {
      if (quota.windows.every((w) => w.used_pct >= 100)) {
        const resets = quota.windows
          .filter((w) => w.reset_at && Date.parse(w.reset_at) > nowMs)
          .map((w) => Date.parse(w.reset_at!));
        if (resets.length) {
          const until = new Date(Math.min(...resets) + 60_000).toISOString();
          st.cooldown_until = maxIso(st.cooldown_until, until);
          dirty = true;
        }
      } else if (opts?.authoritative && !quota.error && quota.status !== "exhausted" && st.cooldown_until && !st.needs_login) {
        st.cooldown_until = undefined;
        st.told = undefined;
        dirty = true;
      }
    }
    void dirty;
  });
}

export function formatQuotaCompact(q?: AccountQuota): string {
  if (!q?.windows?.length) return "";
  const parts = q.windows.slice(0, 3).map((w) => `${w.label} ${Math.max(0, 100 - w.used_pct)}% left`);
  if (q.credits) parts.push(q.credits);
  return q.plan ? `${q.plan} · ${parts.join(" · ")}` : parts.join(" · ");
}

function compactQuota(q?: AccountQuota): AccountQuota | undefined {
  if (!q) return undefined;
  return {
    ...q,
    windows: q.windows.slice(0, 6),
    error: q.windows.length > 0 ? undefined : q.error,
  };
}

function activeCoolingModels(st: AState): { model: string; until: string }[] | undefined {
  const nowMs = Date.now();
  const entries = Object.entries(st.models ?? {})
    .filter(([, v]) => v?.cooldown_until && Date.parse(v.cooldown_until) > nowMs)
    .map(([model, v]) => ({ model, until: v.cooldown_until! }))
    .sort((x, y) => x.until.localeCompare(y.until));
  return entries.length ? entries : undefined;
}

export type AccountInfo = { cli: string; name: string; auth: "oauth" | "api"; enabled: boolean; identity?: string; active?: boolean;
  state: "ok" | "cooldown" | "login" | "off"; until?: string; model?: string; quota?: AccountQuota; cooling_models?: { model: string; until: string }[];
  login?: LoginState; login_error?: string };

/** Structured account states for this machine (its heartbeat → the app): every installed CLI, whether enabled,
 *  who it is signed in as, its state, and a live login if one is running. */
export function accountsInfo(cfg: Cfg): AccountInfo[] {
  const s = load();
  const order = [...executionClis(cfg), ...AGENT_CLIS.filter((c) => !executionClis(cfg).includes(c))];
  return order.filter((c) => which(c)).map((c): AccountInfo => {
    const a = defaultAccount(c);
    const st = s.accounts[key(a)] ?? {};
    const cool = !!st.cooldown_until && Date.parse(st.cooldown_until) > Date.now();
    const enabled = hostAllowsCli(cfg, c);
    const using = enabled ? accounts(cfg, c).find((x) => usable(x, executionModel(cfg, c))) : undefined;
    const recentError = st.login_error && st.login_error_at && Date.now() - st.login_error_at < 10 * 60_000 ? st.login_error : undefined;
    const liveLogin = st.login && loginIsPending(st.login.id) ? st.login : undefined;
    return { cli: a.cli, name: a.name, auth: a.auth ?? (usesGateway(a) ? "api" : "oauth"), enabled, identity: accountIdentity(a),
      active: !!using && key(using) === key(a), state: st.needs_login ? "login" : cool ? "cooldown" : "ok", until: cool ? st.cooldown_until : undefined,
      quota: compactQuota(st.quota), cooling_models: activeCoolingModels(st), login: liveLogin, ...(recentError ? { login_error: recentError } : {}) };
  });
}

export function accountsStatus(cfg: Cfg): string[] {
  const s = load();
  return AGENT_CLIS.filter((c) => which(c)).map((c) => {
    const a = defaultAccount(c), st = s.accounts[key(a)] ?? {};
    const allowed = hostAllowsCli(cfg, c);
    const state = !allowed ? "off" : st.needs_login ? "needs login" : st.cooldown_until && Date.parse(st.cooldown_until) > Date.now()
      ? `cooldown → ${new Date(st.cooldown_until).toLocaleTimeString()}` : "ok";
    const q = formatQuotaCompact(st.quota);
    const coolModels = state === "ok" ? activeCoolingModels(st)?.map((m) => `${m.model} → ${new Date(m.until).toLocaleTimeString()}`).join(", ") : "";
    return `${key(a).padEnd(20)} ${state}${q ? ` (${q})` : ""}${coolModels ? ` [cooling: ${coolModels}]` : ""}`;
  });
}

setBeatAccounts(accountsInfo);
