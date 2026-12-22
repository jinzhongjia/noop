// hub init / install — out-of-the-box setup and the OS service.
import { $ } from "bun";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { DATA, HOME_DIR, P } from "./core";
import { machineName } from "./machine";
import { selfCommand } from "./self";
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

/** Worker host: owner email login → POST /api/host/join → this machine's token. */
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
  await post("/api/auth/logout", {}, v.json.session); // the session was only needed to mint the machine token
  if (!j.ok || !j.json?.token) { console.error(`join failed (${j.status}): ${j.json?.error ?? ""}; or use: noop init ${url} --token <machine-token>`); return null; }
  return String(j.json.token);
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
    const token = opts.token ?? (url === joined ? readHubToml().server?.token : undefined) ?? await joinViaLogin(url, me);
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
    console.log(`✔ joined ${url}; data mirrored to ${DATA}\n  next: noop install   (runs the daemon as a service) or noop run`);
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
  console.log(`✔ data: ${DATA}\n  next: noop install   (runs the daemon as a service) or noop run`);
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
    writeFileSync(P("config.local.toml"), `# per-machine overrides & secrets (never synced)\n[host]\n# name = "${me}"\n# caps = []\n# max_parallel = 3\n\n[notify]\n# slack_bot_token = ""\n# discord_bot_token = ""\n`, { mode: 0o600 }); // it holds keys
}

// ------------------------------------------------------------------ service install
/** Machines installed before the rename keep their service name. */
export const SERVICE = existsSync(join(homedir(), ".config/systemd/user/agent-hub.service")) || existsSync(join(homedir(), "Library/LaunchAgents/com.agent-hub.daemon.plist")) ? "agent-hub" : "noop";
const LABEL = SERVICE === "agent-hub" ? "com.agent-hub.daemon" : "dev.noop.daemon";
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The Windows Scheduled Task, as Task Scheduler XML.
 *  - No window: bun is a console program, so a plain task opened a terminal window (titled "claude" by the agents
 *    sharing it). Closing it ended the daemon and every running agent at once (exit 0xC000013A, 2026-11-27).
 *    A headless conhost gives the same console without a window; the task stays in the logon session, so GUI work
 *    still has a desktop. Output goes to logs/daemon.log, as on macOS.
 *  - Kept alive: nothing restarted the daemon after `noop restart` or a crash (launchd has KeepAlive,
 *    systemd Restart=always). A time trigger from the install on repeats every minute and IgnoreNew drops the repeat
 *    while it runs. A repeat on the logon trigger only begins at the next logon: installed in a running session, the
 *    daemon exited by `noop restart` stayed down (2026-11-27). The logon trigger starts it at logon.
 *    `noop stop` disables the task so the repeat does not bring it back.
 *  - No battery or 72-hour limits (schtasks' defaults). */
export function winTaskXml(user: string, bun: string, cli: string, log: string, windir = "C:\\Windows", now = new Date()): string {
  const program = cli ? `"${bun}" "${cli}"` : `"${bun}"`;
  const run = `--headless cmd.exe /d /c "${program} start --foreground >> "${log}" 2>&1"`;
  const p = (n: number) => String(n).padStart(2, "0");
  const start = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}:00`; // local time
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Noop fleet daemon</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(user)}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>${start}</StartBoundary>
      <Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <Enabled>true</Enabled>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>${xml(win32.join(windir, "System32", "conhost.exe"))}</Command><Arguments>${xml(run)}</Arguments></Exec>
  </Actions>
</Task>
`;
}

/** Write a launch agent without loading it; also supports fresh macOS accounts. */
export function writeMacAgent(home: string, data: string, bun: string, cli: string, path: string, label: string): string {
  const plist = join(home, `Library/LaunchAgents/${label}.plist`);
  mkdirSync(join(plist, ".."), { recursive: true });
  mkdirSync(join(data, "logs"), { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/caffeinate</string><string>-i</string>${[bun, ...(cli ? [cli] : []), "start", "--foreground"].map((v) => `<string>${xml(v)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string><key>HUB_DATA</key><string>${xml(data)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>5400</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(join(data, "logs", "daemon.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(data, "logs", "daemon.log"))}</string>
</dict></plist>
`);
  return plist;
}

export async function install() {
  // Compiled: the executable itself runs `start --foreground`; from a checkout: bun runs src/cli.ts.
  const start = selfCommand("start", "--foreground");
  const [bun, ...startArgs] = start;
  const cli = startArgs[0] === "start" ? "" : startArgs[0]!;
  const path = [join(homedir(), ".bun/bin"), join(homedir(), ".local/bin"), join(homedir(), ".cargo/bin"), join(homedir(), "go/bin"), join(homedir(), ".local/share/mise/shims"),
    join(homedir(), ".local/share/mise/command-wrappers/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const execStart = start.map(quote).join(" ");
  if (process.platform === "linux") {
    const unit = join(homedir(), `.config/systemd/user/${SERVICE}.service`);
    mkdirSync(join(unit, ".."), { recursive: true });
    writeFileSync(unit, `[Unit]
Description=Noop fleet daemon
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${execStart}
Restart=always
RestartSec=10
# stopping lets running agents finish (the daemon drains), so a restart never throws work away.
# The stop timeout must outlast the longest agent run (clis.timeout_minutes, default 60), or systemd
# SIGKILLs the agents mid-run and the restarted daemon redoes them.
KillMode=mixed
TimeoutStopSec=90min
Environment=PATH=${path}
Environment=HUB_DATA=${DATA}
Nice=5
# the daemon itself holds a systemd-inhibit sleep lock while it runs (src/awake.ts)

[Install]
WantedBy=default.target
`);
    await $`systemctl --user daemon-reload`.nothrow();
    await $`systemctl --user enable --now ${SERVICE}.service`.nothrow();
    await $`loginctl enable-linger ${process.env.USER ?? ""}`.nothrow(); // run without a login session / monitor
    console.log(`✔ systemd user service installed: ${unit}
  logs:   journalctl --user -u ${SERVICE} -f
  24/7:   linger enabled (runs with no one logged in). To prevent sleep on this always-on box:
          sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target`);
  } else if (process.platform === "darwin") {
    const plist = writeMacAgent(homedir(), DATA, bun!, cli, path, LABEL);
    await $`launchctl bootout gui/${process.getuid!()} ${plist}`.quiet().nothrow();
    await $`launchctl bootstrap gui/${process.getuid!()} ${plist}`;
    console.log(`✔ launchd agent installed: ${plist} (starts at login; the daemon blocks idle and system sleep while it runs). Keep a primary Mac logged in and awake: sleep, logout or closing the lid pauses coordination until it returns.`);
  } else if (process.platform === "win32") {
    const log = join(DATA, "logs", "daemon.log");
    mkdirSync(join(DATA, "logs"), { recursive: true });
    const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME ?? "";
    const file = join(HOME_DIR, "noop-task.xml");
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(file, Buffer.from(`﻿${winTaskXml(user, bun!, cli, log, process.env.SystemRoot ?? process.env.windir)}`, "utf16le")); // schtasks reads UTF-16
    const r = await $`schtasks /Create /F /TN ${SERVICE} /XML ${file}`.nothrow();
    if (r.exitCode !== 0) return void console.log(`✗ schtasks could not create the task: ${r.stderr.toString().trim()}`);
    await $`schtasks /Run /TN ${SERVICE}`.nothrow();
    console.log(`✔ Scheduled Task '${SERVICE}' installed (runs at logon without a window, restarted within a minute when it exits). Logs: ${log}. Disable sleep: powercfg /change standby-timeout-ac 0`);
  }
}

// ------------------------------------------------------------------ service control (noop start / stop / status)
export type ServiceManager = "launchd" | "systemd" | "schtasks";
/** What the OS service manager says about Noop on this machine. */
export type ServiceState = { manager: ServiceManager | null; installed: boolean; running: boolean; pid?: number; since?: string; lastExit?: string; logs?: string };

/** `launchctl print gui/<uid>/<label>`: only the job's own (one-tab) lines; nested endpoints print their own `state`. */
export function parseLaunchctl(out: string): Pick<ServiceState, "running" | "pid" | "lastExit"> {
  const pid = Number(out.match(/^\tpid = (\d+)/m)?.[1]) || undefined;
  const lastExit = out.match(/^\tlast exit code = (.+)$/m)?.[1]?.trim();
  return { running: /^\tstate = running$/m.test(out), pid, lastExit };
}

/** `systemctl --user show <unit> -p LoadState,ActiveState,SubState,MainPID,ActiveEnterTimestamp`. */
export function parseSystemctl(out: string): Pick<ServiceState, "installed" | "running" | "pid" | "since"> {
  const v = Object.fromEntries(out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  return { installed: v.LoadState === "loaded", running: v.ActiveState === "active" || v.ActiveState === "deactivating",
    pid: Number(v.MainPID) || undefined, since: v.ActiveState === "active" && v.ActiveEnterTimestamp ? v.ActiveEnterTimestamp : undefined };
}

/** `schtasks /Query /TN <name> /FO LIST /V`: the Status line says Running / Ready / Disabled. */
export function parseSchtasks(out: string): Pick<ServiceState, "running" | "lastExit"> {
  return { running: /^Status:\s+Running/im.test(out), lastExit: out.match(/^Last Result:\s+(.+)$/im)?.[1]?.trim() };
}

const macPlist = () => join(homedir(), `Library/LaunchAgents/${LABEL}.plist`);
const macTarget = () => `gui/${process.getuid!()}/${LABEL}`;

export async function serviceState(): Promise<ServiceState> {
  if (process.platform === "darwin") {
    const installed = existsSync(macPlist()), logs = join(DATA, "logs", "daemon.log");
    if (!installed) return { manager: "launchd", installed, running: false, logs };
    const r = await $`launchctl print ${macTarget()}`.quiet().nothrow();
    return { manager: "launchd", installed, logs, ...(r.exitCode === 0 ? parseLaunchctl(r.stdout.toString()) : { running: false }) };
  }
  if (process.platform === "linux") {
    if (!Bun.which("systemctl")) return { manager: null, installed: false, running: false };
    const r = await $`systemctl --user show ${SERVICE}.service -p LoadState,ActiveState,SubState,MainPID,ActiveEnterTimestamp`.quiet().nothrow();
    return { manager: "systemd", logs: `journalctl --user -u ${SERVICE} -f`, ...parseSystemctl(r.stdout.toString()) };
  }
  if (process.platform === "win32") {
    const r = await $`schtasks /Query /TN ${SERVICE} /FO LIST /V`.quiet().nothrow();
    return { manager: "schtasks", installed: r.exitCode === 0, ...(r.exitCode === 0 ? parseSchtasks(r.stdout.toString()) : { running: false }) };
  }
  return { manager: null, installed: false, running: false };
}

/** `noop start`: install the service the first time, otherwise (re)start it. Returns false when it could not. */
export async function startService(): Promise<boolean> {
  const st = await serviceState();
  if (!st.manager) { console.log("No service manager here (systemd / launchd / Task Scheduler). Run it in this terminal instead: noop start --foreground"); return false; }
  if (!st.installed) { await install(); return (await serviceState()).running || process.platform === "win32"; }
  if (st.running) { console.log(`✓ noop is already running${st.pid ? ` (pid ${st.pid})` : ""}. To pick up new code: noop restart`); return true; }
  if (st.manager === "launchd") {
    const loaded = (await $`launchctl print ${macTarget()}`.quiet().nothrow()).exitCode === 0;
    const r = loaded ? await $`launchctl kickstart ${macTarget()}`.quiet().nothrow() : await $`launchctl bootstrap gui/${process.getuid!()} ${macPlist()}`.quiet().nothrow();
    if (r.exitCode !== 0) { console.log(`✗ launchctl failed: ${r.stderr.toString().trim()}`); return false; }
  } else if (st.manager === "systemd") {
    const r = await $`systemctl --user start ${SERVICE}.service`.quiet().nothrow();
    if (r.exitCode !== 0) { console.log(`✗ systemctl failed: ${r.stderr.toString().trim()}`); return false; }
  } else {
    await $`schtasks /Change /TN ${SERVICE} /ENABLE`.quiet().nothrow(); // `noop stop` disabled it
    const r = await $`schtasks /Run /TN ${SERVICE}`.quiet().nothrow();
    if (r.exitCode !== 0) { console.log(`✗ schtasks failed: ${r.stderr.toString().trim()}`); return false; }
  }
  const now = await serviceState();
  console.log(now.running || st.manager === "schtasks" ? `✓ noop started${now.pid ? ` (pid ${now.pid})` : ""}` : `✗ noop did not stay up; see ${st.logs ?? "the service logs"}`);
  return now.running || st.manager === "schtasks";
}

/** `noop stop`: stop the service until the next `noop start` (or login/boot). Running tasks finish first. */
export async function stopService(): Promise<boolean> {
  const st = await serviceState();
  if (!st.installed) { console.log("noop is not installed as a service; nothing to stop"); return true; }
  // the task's one-minute repeat would start the daemon again; disabled, it stays stopped until `noop start` or `noop install`
  if (st.manager === "schtasks") await $`schtasks /Change /TN ${SERVICE} /DISABLE`.quiet().nothrow();
  if (!st.running) { console.log("✓ noop is not running"); return true; }
  console.log("stopping noop: running tasks finish first, this can take a while…");
  // launchd and systemd send SIGTERM, which the daemon answers by draining (ExitTimeOut / TimeoutStopSec allow 90 min)
  const r = st.manager === "launchd" ? await $`launchctl bootout ${macTarget()}`.quiet().nothrow()
    : st.manager === "systemd" ? await $`systemctl --user stop ${SERVICE}.service`.quiet().nothrow()
    : await $`schtasks /End /TN ${SERVICE}`.quiet().nothrow();
  if (r.exitCode !== 0) { console.log(`✗ could not stop noop: ${r.stderr.toString().trim()}`); return false; }
  console.log("✓ noop stopped. Start it again with: noop start");
  return true;
}
