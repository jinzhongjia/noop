// Remote-assisted CLI login: device codes, link extraction, fleet/login.json and retry backoff (split out of accounts.ts).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_CLIS, type Cfg, L, P, cliName, commitPush, executionModel, hostName, journal, refreshHeartbeat, which } from "./core";
import { notify } from "./notify";
import { serverNow } from "./sync";
import { writeFileAtomic } from "./integrity";
import { spawnBounded } from "./spawn";
import { type Account, type AState, type State, accountEnv, accounts, accountGateway, claudeOAuthToken, defaultAccount, key, load, loginHint, opencodeCredentials, refreshIdentities, resetIdentityCache, resolvedModel, save, usable } from "./accounts";

// ------------------------------------------------------------------ remote-assisted login
type Pending = { id: string; account: string; proc: ReturnType<typeof Bun.spawn>; started: number };
const pending = new Map<string, Pending>();
const cancelled = new Set<string>();
/** Push this machine's heartbeat with its changed account/login state right away (owner-visible, budget: one per change). */
async function pushLoginChange(cfg: Cfg, msg: string) {
  try { refreshHeartbeat(cfg); } catch {}
  await commitPush(msg, { force: true }).catch(() => {});
}
function setLoginError(cfg: Cfg, a: Account, text: string, journalLine: string) {
  const k = key(a), s = load(), prev = s.accounts[k] ?? {};
  s.accounts[k] = { ...prev, login: undefined, login_id: undefined, login_error: text, login_error_at: Date.now() };
  save(s);
  journal(hostName(cfg), journalLine);
  void pushLoginChange(cfg, `[${hostName(cfg)}] ${k} login error`);
}

/** OpenCode sign-in methods that finish without a browser on this machine: a device code entered on any device.
 *  Browser and PKCE methods redirect to localhost here, and key methods would need the secret sent over chat. */
const OPENCODE_DEVICE_METHODS = ["device", "chatgpt-headless"];

type OpencodeIntegration = { id: string; methods: { type: string; id?: string }[] };
/** Which OpenCode integration to sign in again, and with which device-code method. With a configured model it is that
 *  model's: its provider's integration (`opencode-go` models sign in through the `opencode` integration), and none when
 *  that one has no device code, since another provider's login would not fix the failing runs. Without one, the first
 *  integration that already holds a login (`credential` rows) and offers a device code. */
export function opencodeLoginTarget(integrations: OpencodeIntegration[], signedIn: string[], model = "", providers: { id: string; integrationID?: string }[] = []): [string, string] | null {
  const device = (id: string) => integrations.find((i) => i.id === id)?.methods.find((m) => m.type === "oauth" && OPENCODE_DEVICE_METHODS.includes(m.id ?? ""));
  const provider = model.includes("/") ? model.split("/")[0]! : "";
  if (provider) {
    const id = providers.find((p) => p.id === provider)?.integrationID || provider;
    const m = device(id);
    return m ? [id, m.id!] : null;
  }
  for (const id of signedIn) { const m = device(id); if (m) return [id, m.id!]; }
  return null;
}

/** A list from OpenCode's background service (`opencode api <operation>`), without blocking the daemon. A service that
 *  just started answers with an empty list while its catalogue loads, so an empty answer is asked again. */
async function opencodeList(operation: string): Promise<any[]> {
  for (let i = 0; i < 3; i++) {
    try {
      const p = await spawnBounded(["opencode", "api", operation], { timeoutMs: 60_000 });
      const list = p.code === 0 && !p.timedOut ? JSON.parse(p.out).data ?? [] : [];
      if (Array.isArray(list) && list.length) return list;
    } catch {}
    await Bun.sleep(3000);
  }
  return [];
}

async function loginCommand(a: Account, cfg?: Cfg): Promise<{ cmd: string[]; needsCode: boolean } | null> {
  // codex prints a device code: the owner enters it on any device and the CLI finishes by itself
  if (a.cli === "codex") return { cmd: ["codex", "login", "--device-auth"], needsCode: false };
  // claude setup-token prints an OAuth URL, waits for the pasted code, then prints a long-lived token
  if (a.cli === "claude") return { cmd: ["claude", "setup-token"], needsCode: true };
  // agy prints a Google sign-in URL and reads the authorization code (or the callback URL) from stdin
  if (a.cli === "agy") return { cmd: ["agy", "login", "--no-browser"], needsCode: true };
  // devin prints a sign-in URL and reads the code from the page in its TUI
  if (a.cli === "devin") return { cmd: ["devin", "auth", "login", "--force-manual-token-flow"], needsCode: true };
  if (a.cli === "opencode") {
    const model = cfg ? resolvedModel(cfg, "opencode", executionModel(cfg, "opencode")) : "";
    const [integrations, providers] = await Promise.all([opencodeList("integration.list"), model.includes("/") ? opencodeList("provider.list") : []]);
    const t = opencodeLoginTarget(integrations, opencodeCredentials().providers, model, providers);
    return t ? { cmd: ["opencode", "auth", "login", t[0], "--method", t[1]], needsCode: false } : null;
  }
  return null;
}

/** How to run a login command so it can print its link without a monitor.
 * - codex `login --device-auth` prints plain text: run it as is. Wrapping it in BSD `script` on macOS broke it,
 *   because Bun's stdin pipe is a socket and `script` exits 1 with "tcgetattr/ioctl: Operation not supported on socket".
 * - claude `setup-token` and devin `auth login` are TUIs that need a terminal: give them a real pseudo-terminal
 *   (Bun's `terminal` spawn option) on macOS, `script` on Linux, the bare command elsewhere. */
export function loginSpawn(cli: string, cmd: string[], platform: string = process.platform, hasScript = which("script")): { argv: string[]; pty: boolean } {
  // codex, opencode and agy print plain text and read a code from stdin; devin, like claude, needs a terminal
  // (from a pipe it reads EOF and cancels)
  if (cli === "codex" || cli === "opencode" || cli === "agy") return { argv: cmd, pty: false };
  if (platform === "linux" && hasScript) {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return { argv: ["script", "-qfec", cmd.map(q).join(" "), "/dev/null"], pty: false };
  }
  if (platform === "darwin") return { argv: cmd, pty: true };
  return { argv: cmd, pty: false };
}

export async function loginArgv(a: Account, cfg?: Cfg): Promise<string[]> {
  const lc = await loginCommand(a, cfg);
  return lc ? lc.cmd : [];
}

/** Terminal escapes out of a login command's output. OSC sequences end in BEL or ST (ESC \): devin wraps its link
 *  in an OSC 8 hyperlink ended by ST, which an only-BEL pattern ran past, swallowing the link itself. */
export const stripTerminal = (t: string): string => t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]|\x1b[=>]/g, "");
/** A login command's output so far as plain text: whole escapes stripped, one still open at the end held back. */
export const loginText = (raw: string): string => stripTerminal(raw).replace(/\x1b(?:\][^\x07\x1b]*|\[[0-9;?]*)?$/, "");

const preparing = new Set<string>();
export async function startLogin(a: Account, cfg: Cfg, opts?: { manual?: boolean }) {
  const k = key(a);
  const host = hostName(cfg);
  if (accountGateway(a)) {
    const msg = L(`${cliName(a.cli)} on ${host} signs in through its own API key/gateway config, not an OAuth login`,
      `${host} 上的 ${cliName(a.cli)} 使用自己的 API Key/网关配置登录，不走 OAuth 登录`);
    setLoginError(cfg, a, msg, `🔑 ${k} login refused: gateway/API-key account`);
    return;
  }
  if (!which(a.cli)) {
    const msg = L(`${cliName(a.cli)} is not installed on ${host}`, `${host} 上没有安装 ${cliName(a.cli)}`);
    setLoginError(cfg, a, msg, `🔑 ${k} login refused: CLI not installed`);
    return;
  }
  if ([...pending.values()].some((p) => p.account === k) || preparing.has(k)) return;
  preparing.add(k);
  let lc: Awaited<ReturnType<typeof loginCommand>>;
  try { lc = await loginCommand(a, cfg); } finally { preparing.delete(k); }
  if (!lc) {
    // no device-code sign-in (an opencode provider with keys or a browser redirect only): parked for the machine. Count
    // it as a failed attempt, so the next try waits out the backoff instead of asking OpenCode again on the next tick.
    const st = load();
    const prev = st.accounts[k] ?? {};
    st.accounts[k] = { ...prev, login_tried: Date.now(), login_fails: nextLoginFails(prev.login_fails ?? 0, false),
      login_error: L("No device-code sign-in is available for this CLI", "这个 CLI 没有可用的设备码登录方式"), login_error_at: Date.now() };
    save(st);
    journal(host, `🔑 ${k} login refused: no device-code sign-in method is available`);
    void pushLoginChange(cfg, `[${host}] ${k} login error`);
    return;
  }
  if ([...pending.values()].some((p) => p.account === k)) return;
  const s = load();
  const id = `L-${String(++s.seq).padStart(4, "0")}`;
  const started = Date.now();
  const prevAtStart = s.accounts[k] ?? {};
  s.accounts[k] = { ...prevAtStart, login_id: id,
    login_tried: opts?.manual && !prevAtStart.needs_login ? prevAtStart.login_tried : started,
    login: { id, url: "", needs_code: lc.needsCode, started }, login_error: undefined, login_error_at: undefined };
  save(s);
  const { needsCode } = lc;
  const env: Record<string, string | undefined> = { ...process.env, ...accountEnv(a), BROWSER: "/bin/false", TERM: "xterm-256color", COLUMNS: "500" };
  if (a.cli === "claude") delete env.CLAUDE_CODE_OAUTH_TOKEN;
  const { argv, pty } = loginSpawn(a.cli, lc.cmd);
  const dec = new TextDecoder();
  const proc = pty
    ? Bun.spawn(argv, { env, terminal: { cols: 500, rows: 50, data: (_t, d) => void onData(dec.decode(d, { stream: true })) } })
    : Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  pending.set(id, { id, account: k, proc, started });
  let buf = "", raw = "";
  let sent = false;
  const onData = async (chunk: string) => {
    // strip the whole output so far: an escape split across chunks is only whole here, and one still open at the end
    // waits for the next chunk
    raw += chunk;
    buf = loginText(raw);
    const url = buf.match(/https:\/\/\S+(?=\s)/)?.[0]; // whole: a link split across chunks was sent cut
    const code = buf.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/)?.[1]; // device code (codex)
    if (url && !sent && (needsCode || code || buf.length > 2000 || /enter|code/i.test(buf))) {
      sent = true;
      const st = load();
      const cur = st.accounts[k];
      if (cur?.login?.id === id) { cur.login = { ...cur.login, url, ...(code ? { code } : {}) }; save(st); }
      journal(host, `🔑 ${id} login link sent for ${k}`);
      void pushLoginChange(cfg, `[${host}] ${k} login link ${id}`);
      void notify([
        L(`🔑 *${id}* · the ${a.cli} account "${a.name}" on ${host} needs to log in again`, `🔑 *${id}* · ${host} 上的 ${a.cli} 账户「${a.name}」需要重新登录`),
        L(`1. Open: ${url}`, `1. 打开：${url}`),
        code ? L(`2. Enter the device code: \`${code}\` (takes effect automatically, no reply needed)`, `2. 输入设备码：\`${code}\`（完成后会自动生效，无需回复）`) : L(`2. After logging in, reply with the code the page gives you: \`${id} <code>\``, `2. 登录后把页面给出的授权码回复：\`${id} <code>\``),
      ].join("\n"), cfg).catch((e) => console.error(`login notify: ${e}`));
    }
    const token = buf.match(/\b(sk-ant-oat[\w-]+)/)?.[1];
    if (token) { const st = load(); const prev = st.accounts[k] ?? {}; st.accounts[k] = { ...prev, token, login_error: undefined, login_error_at: undefined }; save(st); }
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const c of stream) await onData(dec.decode(c));
  };
  if (!pty) void Promise.all([pump(proc.stdout as ReadableStream), pump(proc.stderr as ReadableStream)]);
  proc.exited.then(async (code) => {
    const started = pending.get(id)?.started; // this attempt's own start, kept across a mid-flight backoff reset
    pending.delete(id);
    const wasCancelled = cancelled.delete(id);
    const st = load();
    const prev = st.accounts[k] ?? {};
    if (wasCancelled) {
      st.accounts[k] = { ...prev, login_id: undefined, login: undefined, login_error: undefined, login_error_at: undefined };
      save(st);
      journal(host, `🔑 ${id} login canceled for ${k}`);
      await pushLoginChange(cfg, `[${host}] ${k} login canceled ${id}`);
      return;
    }
    const ok = code === 0;
    const failedText = L(`Login did not finish (exit ${code})`, `登录未完成（exit ${code}）`);
    const preserveWorking = !ok && !!opts?.manual && !prev.needs_login;
    let fails = 0;
    if (ok) {
      st.accounts[k] = { ...prev, needs_login: false, cooldown_until: undefined, models: undefined, told: undefined,
        login_id: undefined, login: undefined, login_fails: undefined, login_error: undefined, login_error_at: undefined };
    } else if (preserveWorking) {
      // A manual "Log in again" on a working (or only cooling) account failed: do not park it or arm backoff.
      st.accounts[k] = { ...prev, needs_login: false, cooldown_until: prev.cooldown_until,
        login_id: undefined, login: undefined, login_error: failedText, login_error_at: Date.now() };
    } else {
      fails = nextLoginFails(prev.login_fails ?? 0, false);
      st.accounts[k] = { ...prev, needs_login: true, login_id: undefined, login: undefined, cooldown_until: undefined,
        login_fails: fails || undefined, login_error: failedText, login_error_at: Date.now() };
      // A reportFailure while this login was pending resets login_tried, and startLogin's pending guard then records
      // nothing: a failed attempt must still re-arm the backoff from when it began, or the next retry skips it.
      st.accounts[k].login_tried = started ?? prev.login_tried ?? Date.now();
    }
    save(st);
    if (ok) {
      resetIdentityCache();
      await refreshIdentities(cfg, { force: true }).catch(() => {});
    }
    const next = fails && !preserveWorking ? ` → next try in ${Math.round(loginBackoffMs(fails) / 60_000)}m` : "";
    journal(host, ok ? `${k} logged in (${id})` : `${k} login ${id} failed (exit ${code})${next}`);
    await pushLoginChange(cfg, `[${host}] ${k} login ${ok ? "finished" : "failed"} ${id}`);
    // The owner can act on a sent link or the first silent failure; repeating the same silent failure is noise.
    if (!preserveWorking && (ok || sent || fails === 1))
      await notify(ok ? L(`${k} logged in, the fleet continues`, `${k} 登录成功，fleet 继续运转`) : sent ? L(`${id} login did not finish (exit ${code}), a new link will follow`, `${id} 登录未完成（exit ${code}），稍后会再发新链接`) : L(`${id} login for ${k} exited (code ${code}) without printing a link; retrying with backoff, run \`${loginHint(a.cli)}\` on ${host} to fix it now`, `${id}：${k} 的登录命令没打出链接就退出了（exit ${code}），之后会逐步拉长重试间隔；可在 ${host} 上手动执行 \`${loginHint(a.cli)}\` 立即修复`), cfg);
  });
  setTimeout(() => { if (pending.has(id)) proc.kill(); }, 30 * 60_000); // link expiry
}

export const pendingLoginIds = () => new Set(pending.keys());
export const loginIsPending = (id: string) => pending.has(id);

/** Type a pasted login code, then press Enter in a separate write. `claude setup-token` (an Ink TUI) reads one
 *  multi-character chunk as a paste and drops the "\r" inside it: the code sat in the field unsubmitted until the
 *  30-minute kill (exit 143), so every code the owner replied with was lost. */
export function typeLoginCode(write: (s: string) => void, code: string, enterDelayMs = 500): void {
  write(code.trim());
  setTimeout(() => write("\r"), enterDelayMs);
}

export function submitLoginCode(id: string, code: string): boolean {
  const p = pending.get(id);
  if (!p) return false;
  if (p.proc.terminal) { const t = p.proc.terminal; typeLoginCode((s) => t.write(s), code); return true; }
  const stdin = p.proc.stdin as import("bun").FileSink;
  typeLoginCode((s) => { stdin.write(s); stdin.flush(); }, code);
  return true;
}

/** fleet/login.json (synced): { "<host>": { "<cli>": { seq, action, id?, code?, at } } }. Only the primary writes it. */
export const LOGIN_FILE = () => P("fleet", "login.json");
export type LoginRequest = { seq: number; action: "start" | "code" | "cancel"; id?: string; code?: string; at: string };

/** Act on one owner login request for a CLI's default account on this machine. */
export async function handleLoginAction(cfg: Cfg, cli: string, action: string, id?: string, code?: string): Promise<void> {
  if (!AGENT_CLIS.includes(cli)) return;
  const a = defaultAccount(cli), k = key(a), host = hostName(cfg);
  if (action === "start") {
    await startLogin(a, cfg, { manual: true });
    return;
  }
  if (action === "code") {
    if (!id || typeof code !== "string") return;
    const p = pending.get(id);
    if (p && p.account === k && submitLoginCode(id, code)) {
      journal(host, `🔑 ${id} login code submitted from the app`);
      // clear the code from the synced file as soon as it is consumed: it must not travel to the cloud again
      try {
        const all = JSON.parse(readFileSync(LOGIN_FILE(), "utf8")) ?? {};
        if (all?.[host]?.[cli]?.code !== undefined) {
          delete all[host][cli].code;
          writeFileAtomic(LOGIN_FILE(), JSON.stringify(all, null, 2));
          await commitPush(`[${host}] login code consumed ${cli}`).catch(() => {});
        }
      } catch {}
    }
    return;
  }
  if (action === "cancel") {
    const ids = id ? [id] : [...pending.values()].filter((p) => p.account === k).map((p) => p.id);
    let n = 0;
    for (const pid of ids) {
      const p = pending.get(pid);
      if (!p || p.account !== k) continue;
      cancelled.add(pid);
      try { p.proc.kill(); } catch {}
      n++;
    }
    journal(host, n ? `🔑 ${cli} login canceled from the app` : `🔑 ${cli} login cancel ignored: nothing pending`);
  }
}

/** Every machine, each tick after its pull: act on its own entry in fleet/login.json once per seq. */
export async function processLoginRequests(cfg: Cfg): Promise<void> {
  const file = LOGIN_FILE();
  if (!existsSync(file)) return;
  let all: Record<string, Record<string, Partial<LoginRequest>>>;
  try { all = JSON.parse(readFileSync(file, "utf8")) ?? {}; } catch { return; }
  const row = all?.[hostName(cfg)];
  if (!row || typeof row !== "object") return;
  for (const [cli, req] of Object.entries(row)) {
    if (!AGENT_CLIS.includes(cli) || !req || typeof req !== "object") continue;
    const seq = Number(req.seq);
    const st = load();
    const handled = st.login_seq ??= {};
    if (!Number.isFinite(seq) || seq <= (handled[cli] ?? 0)) continue;
    const at = Date.parse(String(req.at ?? ""));
    if (!Number.isFinite(at) || Date.now() - at > 30 * 60_000) continue; // stale request: ignore
    handled[cli] = seq;
    save(st);
    const action = String(req.action ?? "");
    if (action !== "start" && action !== "code" && action !== "cancel") continue;
    await handleLoginAction(cfg, cli, action, typeof req.id === "string" ? req.id : undefined, typeof req.code === "string" ? req.code : undefined);
  }
}

/** Consecutive logins that did not finish. Both kinds back off: a command that dies before printing a link
 * (L-0001…L-0019 overnight), and a link that expires unanswered — once the link could be sent, a fresh one every
 * 30 minutes meant two owner notifications per half hour while nobody was at the machine (L-0009…L-0022 overnight). */
export function nextLoginFails(prev: number, ok: boolean): number {
  return ok ? 0 : prev + 1;
}

/** Retry delay after `fails` consecutive logins that did not finish: 30m, 1h, 2h … capped at 12h. */
export function loginBackoffMs(fails: number): number {
  return Math.min(30 * 60_000 * 2 ** Math.max(0, fails - 1), 12 * 3600_000);
}

export function loginRetryDue(st: AState): boolean {
  // startLogin persists the attempt before spawning, so the schedule survives daemon restarts.
  return st.login_tried === undefined || Date.now() - st.login_tried >= loginBackoffMs(st.login_fails ?? 0);
}

/** Periodically retry logins for accounts still flagged (e.g. after an expired link). */
export async function retryLogins(cfg: Cfg) {
  const s = load();
  for (const cli of AGENT_CLIS) for (const a of accounts(cfg, cli)) {
    const st = s.accounts[key(a)];
    if (!st?.needs_login || pending.size || !which(cli)) continue;
    if (accountGateway(a)) {
      // A gateway account signs in with its gateway token; setup-token can never finish. Clear a stale flag
      // (left by an older build) and let the next task try instead of sending another dead link.
      const cur = load();
      cur.accounts[key(a)] = { ...st, needs_login: false, told: undefined };
      save(cur);
      journal(hostName(cfg), `${key(a)} is gateway-authenticated; cleared the stale login flag instead of sending an OAuth link`);
      continue;
    }
    if (loginRetryDue(st)) await startLogin(a, cfg);
  }
}
