// Guest worker client: a low-trust machine (a shared Windows test box, a public device) that runs one task at a time.
// It stores only its own guest token (no HUB_TOKEN, no DATA mirror, no memory, no GitHub credentials of ours) in
// NOOP_GUEST_HOME (default ~/.noop-guest). Each OS account / person on a shared machine uses its own home, so several
// people's guests on one device never see each other. Tasks run in a fresh scratch folder with this machine's own
// claude/codex/opencode/devin login; the answer (text + `git diff`) goes back as an untrusted result the primary reviews.
//   noop guest join <url> <code>   ·   noop guest run [--cli claude|codex|agy|opencode|devin] [--once]   ·   noop guest install [--cli …] | uninstall
// Primary (machine key): noop guest invite <label> · noop guest list · noop guest assign <G-id> <T-id> [title] [-b body] [--repo url] · noop guest results · noop guest revoke <G-id>
import { $ } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { GUEST_IDLE_MS } from "../cloud/src/budget";
import { opencodeAgents, opencodeMessages, opencodePermissionDoc, opencodeTurnError } from "./opencode-output";
import { acpMessages } from "./acp-run";
import { agyEvent, agyInput, agyMessages } from "./agy-output";
import { AGENT_CONFIG_ENTRIES, devinRunConfig } from "./devin-config";
import { selfCommand } from "./self";

/** The CLIs a guest can run tasks with. */
export const GUEST_CLIS = ["claude", "codex", "opencode", "devin", "agy"];

const HOME = () => process.env.NOOP_GUEST_HOME || join(homedir(), ".noop-guest");
type GuestCfg = { url: string; id: string; token: string };

export function readGuestCfg(): GuestCfg | null {
  const f = join(HOME(), "guest.json");
  try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null; } catch { return null; }
}

async function call(c: GuestCfg, path: string, init: RequestInit = {}) {
  const r = await fetch(c.url + path, { ...init, headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  return r;
}

/** A guest task's prompt: the task as the primary wrote it, plus the guest's limits. Nothing else is sent or added. */
export function guestPrompt(t: { id: string; title: string; body: string; repo?: string }) {
  return [`You are running on a shared test machine as a low-trust guest worker. Task ${t.id}: ${t.title}`, "", t.body, "",
    "Rules: work only inside the current folder. Do not push, open PRs, post comments or use any credentials you find.",
    "Finish with a short plain-text report of what you did and what you observed; code changes stay in the working tree."].join("\n");
}

/** The agent command for a guest task. The cloned repo is untrusted: its project settings, hooks and MCP servers must
 *  never load (they run shell commands), and the agent gets no shell or network so it can't reach other machines. */
export function guestCommand(cli: string, devinConfig: string[] = []): string[] {
  // Devin over ACP in bypass mode, under a run config (`devinConfig`, see guestDevin) whose hook allows only reading
  // and editing files inside the task folder; anything that still asks for a permission is refused
  if (cli === "devin") return selfCommand("acp-run", "--mode", "bypass", "--deny-all", "--", "devin", ...devinConfig, "acp");
  // Antigravity as the noop-guest agent agyGuestAgent writes: file tools only, under its path-checking hook. Its web
  // search asks for no permission and no setting turns it off (agy 1.6.1); an agent's `tools` list leaves it out
  if (cli === "agy") return ["agy", "--agent", AGY_GUEST_AGENT, "--input-format", "stream-json", "--output-format", "stream-json",
    "--dangerously-skip-permissions", "--settings", JSON.stringify(AGY_GUEST_SETTINGS), "-p", ""];
  if (cli === "codex") return ["codex", "exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false", "-"];
  if (cli === "opencode") return ["opencode", "run", "--standalone", "--archived", "--auto", "--format", "json"];
  return ["claude", "-p", "--output-format", "text", "--permission-mode", "acceptEdits", "--setting-sources", "user", "--strict-mcp-config",
    "--disallowedTools", "Bash", "WebFetch", "WebSearch", "--"];
}

/** OpenCode has no sandbox flag: its config does the same job. Project config (`opencode.json`, `.opencode/` with its
 *  plugins, agents and MCP servers) is switched off, and every tool is denied except reading and editing files, so the
 *  model never sees a shell, web fetch or MCP tool (verified with opencode 2.5.1). */
export const GUEST_OPENCODE_TOOLS = ["read", "edit", "write", "apply_patch", "glob", "grep", "list", "todowrite"];
export function guestEnv(cli: string, agents?: string[] | null): Record<string, string> {
  if (cli !== "opencode") return {};
  // on every agent too: an agent's own permission in this machine's OpenCode config would otherwise win
  const permission = { "*": "deny", ...Object.fromEntries(GUEST_OPENCODE_TOOLS.map((t) => [t, "allow"])) };
  return { OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodePermissionDoc(permission, agents)) };
}

/** Devin loads hooks and MCP servers from the workspace (`.devin/`, `.windsurf/`, even `.claude/settings.json`) in any
 *  folder, trusted or not, and runs them (verified with devin 3000.17). Before a Devin guest run, an untrusted clone's
 *  agent config entries move out to `held`; `restore` puts them back before the diff is taken. */
export function holdAgentConfig(cwd: string, held: string): { restore: () => void } {
  const moved: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(cwd); } catch {}
  for (const name of names) {
    if (name === ".git" || !AGENT_CONFIG_ENTRIES.includes(name)) continue;
    mkdirSync(held, { recursive: true, mode: 0o700 });
    renameSync(join(cwd, name), join(held, name));
    moved.push(name);
  }
  return { restore: () => { for (const name of moved) { rmSync(join(cwd, name), { recursive: true, force: true }); renameSync(join(held, name), join(cwd, name)); } } };
}

export const AGY_GUEST_AGENT = "noop-guest";
/** Denied as well, should a call get past the agent's tool list and hook: commands, URLs and MCP tools. */
export const AGY_GUEST_SETTINGS = { permissions: { allow: [], deny: ["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] } };

/** Writes the noop-guest Antigravity agent into the clone (whose own `.agents/` holdAgentConfig has moved out; the run
 *  removes this one before the diff). `excludeDefaultComponents` drops the built-in tools and prompt sections, so the
 *  agent has only the file tools it lists, and is told the folder its tools need as absolute paths. Its hook
 *  (src/devin-gate.ts agy-guest) refuses any other tool, any path outside the folder and any agent config file.
 *  A custom agent's hooks run in an untrusted folder too (verified with agy 1.6.1). */
export function agyGuestAgent(cwd: string, bun = process.execPath, gate?: string): void {
  const dir = join(cwd, ".agents", "agents", AGY_GUEST_AGENT);
  mkdirSync(dir, { recursive: true });
  const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const generated = selfCommand("devin-gate", "agy-guest", cwd);
  const hookArgv = gate ? [bun, gate, "agy-guest", cwd] : bun === process.execPath ? generated : [bun, ...generated.slice(1)];
  writeFileSync(join(dir, "hooks.json"), JSON.stringify({ "noop-guest-policy": { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: hookArgv.map(q).join(" "), timeout: 30 }] }] } }, null, 2));
  writeFileSync(join(dir, "agent.md"), ["---", `name: ${AGY_GUEST_AGENT}`, "description: A low-trust guest that reads and edits files in one folder.", "mainAgent: true",
    "excludeDefaultComponents: true", "tools: [view_file, write_to_file, replace_file_content, multi_replace_file_content, grep_search, list_dir, find_by_name]",
    "hooks: [hooks.json]", "---", "# System", `You are a coding agent working in the folder ${cwd}. Your tools need absolute paths inside it.`, ""].join("\n"));
}

class Revoked extends Error {}

async function runOne(c: GuestCfg, cli: string): Promise<boolean> {
  const r = await call(c, "/api/guest/next"); // also the heartbeat: the Worker refreshes last_seen on every guest request
  if (r?.status === 401) throw new Revoked("this guest was revoked or its token is invalid: run `noop guest join` again");
  const t = r?.ok ? ((await r.json()) as any).task : null;
  if (!t) return false;
  console.log(`▶ ${t.id} ${t.title}`);
  const dir = mkdtempSync(join(tmpdir(), "noop-guest-"));
  let ok = false, text = "", patch = "";
  try {
    let cwd = dir;
    if (t.repo) {
      if (!/^https:\/\/[^\s]+$/.test(String(t.repo))) throw new Error("only https:// repositories are allowed");
      // `--` keeps a hostile URL from being read as a git option; no hooks/templates from outside the clone
      const clone = Bun.spawnSync(["git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "clone", "--depth", "50", "--no-recurse-submodules", "--", t.repo, "repo"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (clone.exitCode !== 0) throw new Error(`git clone failed: ${clone.stderr.toString().slice(-500)}`);
      cwd = join(dir, "repo");
    }
    let devinConfig: string[] = [], held: { restore: () => void } | null = null, devinDir = "";
    try {
      // set up inside the try: a failed write still restores the held config and removes Devin's private config dir
      if (cli === "devin" || cli === "agy") held = holdAgentConfig(cwd, join(dir, "held"));
      if (cli === "devin") devinConfig = devinRunConfig({ kind: "guest", root: cwd }, devinDir = mkdtempSync(join(tmpdir(), "noop-guest-devin-")));
      if (cli === "agy") agyGuestAgent(cwd);
      const cmd = guestCommand(cli, devinConfig);
      const p = Bun.spawn(cmd, { cwd, stdin: new Blob([cli === "agy" ? agyInput(guestPrompt(t)) : guestPrompt(t)]), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...guestEnv(cli, cli === "opencode" ? opencodeAgents(cwd, { ...process.env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" }) : undefined) } });
      const [raw, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const out = cli === "opencode" ? opencodeMessages(raw) : cli === "devin" ? acpMessages(raw) : cli === "agy" ? agyMessages(raw) : raw;
      // OpenCode still exits 0 on a provider/auth error: detect the error event too
      const failed = (cli === "opencode" || cli === "agy") && raw.split("\n").some((line) => {
        try { const e = JSON.parse(line); return cli === "agy" ? !!agyEvent(e).error : !!opencodeTurnError(e); } catch { return false; }
      });
      ok = (await p.exited) === 0 && !failed;
      // a failed run keeps stderr's diagnostic even after partial output
      text = (ok ? out || err : [out, err.trim()].filter(Boolean).join("\n\n")).slice(-200_000);
    } finally {
      if (cli === "agy") rmSync(join(cwd, ".agents"), { recursive: true, force: true }); // the noop-guest agent
      held?.restore();
      if (devinDir) rmSync(devinDir, { recursive: true, force: true });
    }
    if (t.repo) patch = Bun.spawnSync(["git", "diff"], { cwd }).stdout.toString().slice(0, 50_000);
  } catch (e) { text = String((e as Error).message ?? e); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const res = await call(c, "/api/guest/result", { method: "POST", body: JSON.stringify({ id: t.id, ok, text, ...(patch ? { patch } : {}) }) });
  console.log(`${ok ? "✓" : "✗"} ${t.id} reported (${res?.status ?? "network error"})`);
  return true;
}

/** Untrusted text for a terminal: drop C0/C1 controls and DEL (escape sequences could rewrite the screen or the clipboard). */
export const safe = (s: unknown) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

async function admin(cfg: any, path: string, init: RequestInit = {}) {
  const url = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
  if (!url || !cfg.server?.token) throw new Error("this machine isn't connected to a Noop cloud");
  const r = await fetch(url + path, { ...init, headers: { Authorization: `Bearer ${cfg.server.token}`, "Content-Type": "application/json" } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${(b as any).error ?? ""}`);
  return b as any;
}

/** What `noop guest invite` prints: the commands that join the guest machine, no login. Noop is installed there from
 *  source first (docs/deploy.md, "Guest machines"): there is no installer script to pipe into a shell. */
export function guestInvite(url: string, code: string): string {
  return [
    "", "  on the guest machine, in the account that runs it (the code is valid 10 minutes, once):", "",
    "  1. install Noop from source: docs/deploy.md, \"Guest machines\"",
    `  2. noop guest join ${url} ${code}`,
    "  3. noop guest install      (runs it in the background; or noop guest run in the foreground)", "",
  ].join("\n");
}

export async function guestCmd(rest: string[], loadCfg: () => any) {
  const [sub, ...a] = rest;
  const flag = (n: string) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : undefined; };
  switch (sub) {
    case "join": {
      const url = a[0];
      // the code is read from stdin when omitted, so it never shows up in `ps` or shell history for other accounts
      const code = a[1] ?? (process.stdin.isTTY ? prompt("join code:") : (await Bun.stdin.text()).trim());
      if (!url || !code) { process.exitCode = 1; return void console.log("usage: noop guest join <url> [code]   (code from stdin when omitted)"); }
      const base = url.replace(/\/$/, "");
      const r = await fetch(`${base}/api/guest/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
      const b = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) { process.exitCode = 1; return void console.log(`join failed: ${b.error ?? r.status}`); }
      mkdirSync(HOME(), { recursive: true });
      const f = join(HOME(), "guest.json");
      writeFileSync(f, JSON.stringify({ url: base, id: b.id, token: b.token }, null, 2));
      try { chmodSync(f, 0o600); } catch { /* Windows */ }
      return void console.log(`joined as guest ${b.id}; run \`noop guest run\` to start taking tasks`);
    }
    case "run": {
      const c = readGuestCfg();
      if (!c) return void console.log("not joined: noop guest join <url> <code>");
      const cli = flag("--cli") ?? defaultCli(), once = a.includes("--once");
      if (!GUEST_CLIS.includes(cli)) { process.exitCode = 1; return void console.log(`a guest runs tasks with ${GUEST_CLIS.join(", ")}; not ${cli}`); }
      console.log(`guest ${c.id} on ${c.url}, running tasks with ${cli}`);
      for (;;) {
        let did = false;
        try { did = await runOne(c, cli); } catch (e) {
          if (e instanceof Revoked) {
            // Park the token so a service restarting this command does not keep asking the Worker.
            renameSync(join(HOME(), "guest.json"), join(HOME(), "guest.revoked.json"));
            return void console.log(e.message);
          }
          console.log(`guest: ${(e as Error).message ?? e}`);
        }
        if (once) return;
        if (!did) await Bun.sleep(GUEST_IDLE_MS);
      }
    }
    case "install": return installGuestService(flag("--cli"));
    case "uninstall": return uninstallGuestService();
    case "invite": {
      const label = a.join(" ").trim();
      if (!label) return void console.log("usage: noop guest invite <label>");
      const cfg = loadCfg(), { code } = await admin(cfg, "/api/guests/code", { method: "POST", body: JSON.stringify({ label }) });
      return void console.log(guestInvite(String(cfg.cloud.url).replace(/\/$/, ""), code));
    }
    case "list": {
      const { guests } = await admin(loadCfg(), "/api/guests");
      for (const g of guests) console.log(`${g.id}  ${g.label}  ${g.revoked ? "revoked" : `last seen ${new Date(g.last_seen).toISOString()}`}`);
      return;
    }
    case "assign": {
      const body = flag("-b") ?? "", repo = flag("--repo");
      const [guest, id, ...title] = a;
      if (!guest || !id) return void console.log("usage: noop guest assign <G-id> <T-id> [title] [-b body] [--repo url]");
      await admin(loadCfg(), "/api/guests/assign", { method: "POST", body: JSON.stringify({ guest, task: { id, title: title.join(" ") || id, body, ...(repo ? { repo } : {}) } }) });
      return void console.log(`queued ${id} for ${guest}`);
    }
    case "results": {
      const cfg = loadCfg(), { results } = await admin(cfg, "/api/guests/results");
      for (const r of results) console.log(`--- ${safe(r.id)} from guest ${safe(r.label)} (${safe(r.guest)}) · ${r.ok ? "ok" : "failed"} · UNTRUSTED\n${safe(r.text)}${r.patch ? `\n--- patch\n${safe(r.patch)}` : ""}`);
      if (results.length && a.includes("--ack")) await admin(cfg, "/api/guests/ack", { method: "POST", body: JSON.stringify({ ids: results.map((r: any) => r.id) }) });
      return;
    }
    case "revoke": {
      if (!a[0]) return void console.log("usage: noop guest revoke <G-id>");
      await admin(loadCfg(), "/api/guests/revoke", { method: "POST", body: JSON.stringify({ id: a[0] }) });
      return void console.log(`revoked ${a[0]}`);
    }
    default: console.log("usage: noop guest join|run|install|uninstall|invite|list|assign|results|revoke");
  }
}

/** The guest runs tasks with this machine's own model login: the first of GUEST_CLIS installed, else claude. */
function defaultCli() {
  return GUEST_CLIS.find((c) => Bun.which(c)) ?? "claude";
}

// ------------------------------------------------------------------ guest service
// Per OS account, like the guest home: each person's guest starts at their own login and never needs admin rights.
const GUEST_LABEL = "dev.noop.guest";

/** Run `noop guest run` in the background from now on and at every login of this account. */
export async function installGuestService(cliFlag?: string) {
  if (!readGuestCfg()) { process.exitCode = 1; return void console.log("not joined: noop guest join <url> <code>"); }
  const cli = cliFlag ?? defaultCli();
  if (!GUEST_CLIS.includes(cli)) { process.exitCode = 1; return void console.log(`a guest runs tasks with ${GUEST_CLIS.join(", ")}; not ${cli}`); }
  if (!Bun.which(cli)) console.log(`! ${cli} is not installed: install it and log in, or the guest cannot run tasks`);
  const args = selfCommand("guest", "run", "--cli", cli);
  const exe = args[0]!, home = HOME(), log = join(home, "guest.log");
  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const path = [join(homedir(), ".bun/bin"), join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  mkdirSync(home, { recursive: true });
  if (process.platform === "linux") {
    const unit = join(homedir(), ".config/systemd/user/noop-guest.service");
    mkdirSync(join(unit, ".."), { recursive: true });
    // on-failure: a revoked guest exits 0 and stays stopped instead of asking the Worker again every few seconds
    writeFileSync(unit, `[Unit]\nDescription=Noop guest worker\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart=${args.map(quote).join(" ")}\nRestart=on-failure\nRestartSec=60\nEnvironment=PATH=${path}\nEnvironment=NOOP_GUEST_HOME=${home}\nNice=5\n\n[Install]\nWantedBy=default.target\n`);
    await $`systemctl --user daemon-reload`.nothrow();
    await $`systemctl --user enable --now noop-guest.service`.nothrow();
    await $`systemctl --user restart noop-guest.service`.nothrow();
    console.log(`✔ guest service installed: ${unit}\n  logs: journalctl --user -u noop-guest -f`);
  } else if (process.platform === "darwin") {
    const plist = join(homedir(), `Library/LaunchAgents/${GUEST_LABEL}.plist`);
    const x = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${GUEST_LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((v) => `<string>${x(v)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string><key>NOOP_GUEST_HOME</key><string>${x(home)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict></plist>
`);
    await $`launchctl bootout gui/${process.getuid!()} ${plist}`.quiet().nothrow();
    await $`launchctl bootstrap gui/${process.getuid!()} ${plist}`.nothrow();
    console.log(`✔ guest service installed: ${plist}\n  logs: ${log}`);
  } else if (process.platform === "win32") {
    // A hidden window started from the account's Run key: no admin rights, no task name shared with other accounts.
    const vbs = join(home, "guest.vbs"), vb = (v: string) => `"${v.replace(/"/g, '""')}"`;
    // cmd /c strips one outer pair of quotes, so the whole command line gets its own pair
    const cmd = `cmd /c ""${exe.replace(/"/g, '""')}" ${args.slice(1).map(vb).join(" ")} >> "${log.replace(/"/g, '""')}" 2>&1"`;
    writeFileSync(vbs, `Set sh = CreateObject("WScript.Shell")\r\nsh.Environment("Process")("NOOP_GUEST_HOME") = ${vb(home)}\r\nsh.Run ${vb(cmd)}, 0, False\r\n`);
    await $`reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v NoopGuest /t REG_SZ /d ${`wscript.exe "${vbs}"`} /f`.quiet().nothrow();
    await stopWindowsGuest();
    await $`wscript.exe ${vbs}`.nothrow();
    console.log(`✔ guest service installed: starts at every login of ${userInfo().username}\n  logs: ${log}`);
  }
}

export async function uninstallGuestService() {
  if (process.platform === "linux") {
    await $`systemctl --user disable --now noop-guest.service`.nothrow();
    rmSync(join(homedir(), ".config/systemd/user/noop-guest.service"), { force: true });
  } else if (process.platform === "darwin") {
    const plist = join(homedir(), `Library/LaunchAgents/${GUEST_LABEL}.plist`);
    await $`launchctl bootout gui/${process.getuid!()} ${plist}`.quiet().nothrow();
    rmSync(plist, { force: true });
  } else if (process.platform === "win32") {
    await $`reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v NoopGuest /f`.quiet().nothrow();
    await stopWindowsGuest();
  }
  console.log("✔ guest service removed");
}

/** This account's running `guest run` processes (other accounts' guests are left alone). */
async function stopWindowsGuest() {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -like '*guest run*' -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $env:USERNAME } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
  await $`powershell -NoProfile -Command ${ps}`.quiet().nothrow();
}
