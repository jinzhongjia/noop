
import { guestCmd } from "./guest";
import { $ } from "bun";import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";import { type Cfg, type HostBeat, HOME_DIR, P, commitPush, hostCaps, hostName, journal, list, loadConfig, newTask, now, onlineHosts, pull, readDoc, which } from "./core";import { applyApprovedConfig } from "./model-proposal";import { closeDecision, commitWithdrawal, overrideJudge, tellWithdrawn, withdrawDecision } from "./decisions";import { notify } from "./notify";import { benchCmd } from "./bench";import { allowedParallel, sample } from "./resources";import { basename, join } from "node:path";
import { init } from "./setup";import { computeMetrics } from "./metrics";
import { writeUsageReport } from "./usage-report";
import { collect, LEARN_PROMPT } from "./sessions";
import { prMergeCmd, pushCmd } from "./merge";
import { prCarryCmd, prReviewCmd } from "./review";
import { doctor, visual } from "./visual";import { appendEvent, forwardEvent } from "./server";import { type HubOpts, dpopRefusal, hubFetch, rootAuth, stepUpSource, takeTotpFlag } from "./hub";import { readHubToml } from "./sync";import { judgeAccuracy, level, needsApproval, resolveProposals, routinesAwaitingApproval } from "./autonomy";import { L, idTagFor, isPrimary, pausedTags, runningRev, runningRelease, setApprovalGate, setIdTag } from "./core";
import { acpRun } from "./acp-run";import { uiCmd } from "./genui";
import { devinGate } from "./devin-gate";
import { termHolderMain } from "./term-holder";
import { versionLine } from "./version";import { accountsStatus } from "./accounts";
import { refreshModelCatalogs } from "./models";import { checkSlack, postCmd, replyCmd, sendCmd, threadCmd } from "./slack";
import * as discord from "./discord";
import { rollbackTask } from "./snapshot";import { strayWorkspaces, workspaceRoot } from "./workspaces";

// Modularized daemon/executor/routines/planner/waits modules; re-export every symbol for callers and tests.
import { foreground, tick, CLOCK_WARN_MS, skewText } from "./daemon";
export * from "./daemon";
export * from "./executor";
export * from "./routines";
export * from "./planner";
export * from "./waits-runner";
export { runFallbackChain, resolveFallbackSteps, hasUsableAccount } from "./fallback-runner";
/** Terminal colors for `noop status`/`noop tasks`: off when piped or with NO_COLOR (https://no-color.org). */
const colorOn = () => !!process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string | number) => (colorOn() ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const C = { bold: paint("1"), dim: paint("2"), red: paint("31"), green: paint("32"), yellow: paint("33"), cyan: paint("36") };

/** "12s ago", "5m ago", "3h ago", "2d ago" */
export function ago(iso: string | undefined, nowMs = Date.now()): string {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "never";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
}

/** `noop status`: is Noop itself healthy on this machine (service, sync, server, resources). Work lives in `noop tasks`. */
async function status(cfg: Cfg, brief = false) {
  if (brief) { // what a person wants to see right after installing
    const url = readHubToml().cloud?.url ?? cfg.cloud?.url;
    if (!url) return void console.log(`  ✗ ${hostName(cfg)} is not connected to your Noop yet. Run: noop init <noop-url>`);
    const hosts = onlineHosts(cfg).map((h) => h.host);
    console.log(`  ✓ ${hostName(cfg)} is part of your team${hosts.length > 1 ? ` (${hosts.length} machines online)` : ""}`);
    if (url) console.log(`\n  Open ${url}\n  and sign in with the code sent to your email.`);
    return;
  }
  const host = hostName(cfg);
  const row = (label: string, value: string) => console.log(`  ${C.dim(label.padEnd(11))}${value}`);
  const ok = (s: string) => `${C.green("●")} ${C.green(s)}`, bad = (s: string) => `${C.red("●")} ${C.red(s)}`, warn = (s: string) => `${C.yellow("●")} ${C.yellow(s)}`;
  console.log(`${C.bold("noop")} · ${C.bold(host)} ${C.dim(isPrimary(cfg, host) ? "(primary)" : "(worker)")}\n`);

  // the daemon's own pulse: its heartbeat, written every tick
  let beat: HostBeat | undefined;
  try { beat = JSON.parse(readFileSync(P("fleet", "hosts", `${host}.json`), "utf8")); } catch {}
  const stale = !beat || Date.now() - Date.parse(beat.seen) > 5 * 60_000;
  row("heartbeat", beat ? `${(stale ? C.yellow : C.green)(ago(beat.seen))}${beat.busy ? `  ${C.dim("·")} ${C.cyan(`${beat.busy} task${beat.busy === 1 ? "" : "s"} running`)}` : C.dim("  · idle")}` : C.yellow("none yet"));
  const rev = runningRev().rev;
  row("version", rev ? `${runningRelease() ? runningRelease() + " " : ""}${rev.slice(0, 7)}${beat?.rev && beat.rev !== rev ? C.yellow(`  (the running service reports ${beat.rev.slice(0, 7)})`) : ""}` : C.dim("unknown"));

  // the server this machine actually syncs with is noop.toml's; the shared config only proposes one (adopted next tick)
  const hub = String(readHubToml().cloud?.url ?? "").replace(/\/$/, ""), shared = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
  if (!hub) row("server", warn("local only") + C.dim("  not connected to a hub: noop init <url>"));
  else {
    // one request per `noop status`, run by a person: today's Cloudflare usage against the free plan (cloud/src/budget.ts)
    const r = await hubFetch(cfg, `${hub}/api/usage`, { signal: AbortSignal.timeout(5000) }).catch((e) => e as Error);
    const u = r instanceof Error || !r.ok ? null : await r.json().catch(() => null) as any;
    row("server", `${r instanceof Error ? bad("unreachable") : r.ok ? ok("connected") : warn(`HTTP ${r.status}`)}  ${hub}`);
    if (!(r instanceof Error)) {
      const skew = Date.parse(r.headers.get("date") ?? "") - Date.now();
      if (Math.abs(skew) >= CLOCK_WARN_MS) row("clock", warn(`${skewText(skew)} off the server`) + C.dim("  sync this machine's time, or other machines see it offline"));
    }
    if (shared && shared !== hub) row("", C.yellow(`shared config says ${shared}: switching on the next tick`));
    if (u?.free) {
      const pct = (k: string) => { const n = Math.round((100 * u[k]) / u.free[k]); return (n >= 80 ? C.red : n >= 50 ? C.yellow : C.green)(`${n}%`); };
      row("cloudflare", `${u.requests} requests ${pct("requests")} · ${u.rowsRead} rows read ${pct("rowsRead")} · ${u.rowsWritten} rows written ${pct("rowsWritten")} · db ${(u.dbBytes / 1e6).toFixed(0)} MB · ${u.level === "ok" ? C.green(u.level) : C.yellow(u.level)}`);
      const customBudget = u.dailyWriteBudget && u.dailyWriteBudget !== u.free.rowsWritten;
      row("", C.dim("of the free plan, today (UTC)" + (customBudget ? ` · deployment write budget: ${u.dailyWriteBudget} rows/day` : "")));
    }
  }

  // the fleet and this machine's headroom
  const online = onlineHosts(cfg);
  row("machines", `${C.bold(online.length)} online${online.length ? C.dim(": ") + online.map((h) => `${h.host === host ? C.cyan(h.host) : h.host}${C.dim(`(busy ${h.busy}, load ${h.stats?.loadRatio}, disk ${h.stats?.diskFreeGB}GB)`)}`).join(", ") : ""}`);
  const s = sample(cfg);
  const mem = (s.memFreePct < 10 ? C.red : s.memFreePct < 25 ? C.yellow : C.green)(`${s.memFreePct}%`);
  const disk = (s.diskFreeGB < 5 ? C.red : s.diskFreeGB < 20 ? C.yellow : C.green)(`${s.diskFreeGB}GB`);
  row("this host", `load ${s.load1}/${s.cores} · mem free ${mem} · disk free ${disk} → parallel ${allowedParallel(s, cfg, 0)}`);
  row("caps", C.dim(hostCaps(cfg).join(", ")));
  for (const [tag, why] of Object.entries(pausedTags() ?? {})) row("", C.yellow(`${tag} paused: ${why}`));
  row("autonomy", `${level(cfg)}  ${C.dim(`shadow judge ${JSON.stringify(judgeAccuracy())}`)}`);
  const accts = accountsStatus(cfg);
  row("accounts", accts.length ? "" : C.dim("none"));
  for (const a of accts) console.log(`    ${/✗|fail|exhaust|limit|expired/i.test(a) ? C.yellow(a) : a}`);
  console.log(C.dim("\n  Tasks and decisions: noop tasks"));
}

/** `noop tasks`: the work queue, routines waiting for approval and the decisions waiting on the owner. */
function tasks(cfg: Cfg) {
  const tint: Record<string, (s: string | number) => string> = { active: C.cyan, failed: C.red, blocked: C.yellow, done: C.green };
  for (const f of ["proposed", "inbox", "active", "blocked", "failed", "done"]) {
    const items = list(P("tasks", f), /^T-.*\.md$/);
    console.log(`${f === "proposed" ? "" : "\n"}${C.bold(f.padEnd(8))} ${(tint[f] ?? ((x) => String(x)))(items.length)}`);
    if (f !== "done") for (const p of items.slice(-12)) {
      const m = readDoc(p).meta;
      console.log(`  ${C.dim(m.id)} ${C.dim(`[${m.agent}]`)} ${m.title}${m.claimed_by ? C.cyan(` @${m.claimed_by}`) : ""}${m.requires ? C.dim(` (needs ${m.requires})`) : ""}`);
    }
  }
  const starved = routinesAwaitingApproval(cfg);
  if (starved.length) {
    console.log(`\n${C.bold("routines waiting for your approval")}`);
    for (const r of starved) console.log(`  ${C.yellow(r.name)}: ${r.copies.join(", ")} waiting since ${r.since.slice(0, 16).replace("T", " ")} — it fires on schedule but cannot start until you answer; set readonly = true or answer the batch`);
  }
  console.log(`\n${C.bold("open decisions")}`);
  for (const p of list(P("decisions", "open"))) {
    const m = readDoc(p).meta;
    const age = cardAge(m);
    // A proposals batch has no task/agent/recommendation: "(undefined, undefined) … rec=undefined" told the owner
    // nothing and hid the one word that clears it. Name the item count and the command instead.
    if (m.kind === "proposals") {
      const n = (m.items ?? "").split(",").filter(Boolean).length;
      console.log(`  ${C.yellow(m.id)} proposals: ${n} item${n === 1 ? "" : "s"}${age}  ${m.question}  → noop decide ${m.id} "<1,3|all|none>"`);
      continue;
    }
    console.log(`  ${C.yellow(m.id)} ${C.dim(`(${m.task}, ${m.agent})`)} ${m.question}  rec=${m.recommendation}${m.held ? C.yellow(`  [waiting on you${age}]`) : age}`);
  }
}

/** How long a card has waited, as `noop tasks` shows it: "" under a day, " · 12d" after. Unparseable dates count as fresh. */
export function cardAge(meta: Record<string, string>, nowMs = Date.now()): string {
  const d = Date.parse(meta.created ?? meta.notified ?? "");
  if (Number.isNaN(d)) return "";
  const days = Math.floor((nowMs - d) / 86_400_000);
  return days >= 1 ? ` · ${days}d` : "";
}

const HELP = `Noop — your own AI team

  noop --version              print the version, commit and build time (also: noop version)
  noop init [<hub-url>] [--token <machine-token>]   join your hub (owner email login; --token is the older way and stores a secret on disk); asks for the URL if not given
  noop init --primary [<worker-url>]   the primary machine: seed ~/.noop/data, or log in to a Worker that is already deployed (no HUB_TOKEN on disk)
  noop run                    run the daemon in the foreground (Ctrl-C or SIGTERM stops once running tasks finish);
                              to keep it running, start it with your package's service (e.g. brew services start noop)
  noop status                 is noop healthy here: heartbeat, server, Cloudflare usage, machines, accounts
  noop doctor                 check dependencies (agents, gh, headless GUI tools)
  noop visual …               headless display for GUI testing: start/run/shot/record/input/stop

  noop rollback <task> [--run <n>] [--dry-run]   restore the task's work tree to before its run (snapshots kept in ~/.noop/snapshots)
  noop tasks                  the work queue, routines waiting for approval and open decisions
  noop tick                   one cycle: pull → routines → replies → judge → run tasks → push
  noop add "title" [-b body] [-a agent] [-r os:linux (hard)] [--prefer os:macos (soft)] [-w heavy|exclusive] [--host name] [--repo ~/work/x] [-p high] [--cli claude|codex|agy|opencode|devin]
  (-w exclusive: starts only on an idle host and nothing else starts there while it runs; -r bench: one per host (more with [host] bench_tasks), beside other tasks)
  noop bench [--max 20] -- <cmd>  run one measurement with the other agents on this host paused (resumed after)
  noop decide D-0001 "A"      answer a decision from the terminal (the owner only)
  noop withdraw D-0001 "why"  take back an open card nobody needs to answer any more; approves nothing, wakes the task that asked
  noop learn [--full] [--dry]  learn the CEO from local Claude/Codex/OpenCode/Devin/Antigravity sessions (digest stays local; principles go to memory)
  noop metrics [days]         per-agent success, judge vs owner decisions (feeds self-evolution)
  noop usage                  weekly usage report (also posted every Monday by the built-in routine)
  noop quota [--json]         refresh and print remaining quota for installed AI accounts (on-demand only)
  noop models [--refresh] [--json]  list models discovered from installed CLIs (--refresh re-discovers now)
  noop agents                 list fleet members
  noop workspaces             where task worktrees live (~/.noop/work) and any left outside it, e.g. next to your repos (lists only)
  noop pr merge <PR url> [--dry-run]  merge a green PR in a repo listed in [gates] agent_merge (gh pr merge stays denied to agents)
  noop pr review <PR url> <form.json> --task <T-id> [--dry-run]  post a review, its ledger entry and label from one form; names what an approval lacks (recorded only)
  noop pr carry <PR url>... [--dry-run]  keep the ✅ of a PR that only had the default branch merged in since, in repos listed in [review] carry; exits 1 when one needs a review
  noop push [--dry-run]               push this checkout's HEAD to the default branch of a repo listed in [gates] direct_push
  noop notify "text"          test Slack/Discord
  noop security [--json]      check this Noop deployment (2FA, sessions, OAuth clients, allow-lists) and this machine's Noop setup
  noop 2fa setup              bind (or re-bind) the authenticator app every sign-in requires; noop 2fa confirm <code> · noop 2fa status
  noop guest join <url> <code> · run   low-trust guest worker for shared machines (no memory, no machine key)
  noop guest invite <label> · list · assign <G-id> <T-id> · results [--ack] · revoke <G-id>   (primary side)
  noop ui guide [Component…]  the interactive card components agents can add to a result or reply (docs/genui.md);
                              noop ui check <file|-> validates a card, noop ui preview <file|-> prints its Markdown fallback
  noop revoke-sessions        security valve: sign out every phone, browser, MCP connector and joined machine token at once (root key only; the root key keeps working)
`;

async function main() {
  const [cmd, ...rest] = Bun.argv.slice(2);
  if (cmd === "acp-run") return acpRun(rest); // hidden: internal ACP adapter, same as src/acp-run.ts
  if (cmd === "term-holder") return termHolderMain(rest); // hidden: holds the remote terminal's shells across daemon restarts, same as src/term-holder.ts
  if (cmd === "devin-gate") return devinGate(rest); // hidden: internal Devin/Antigravity hook, same as src/devin-gate.ts
  if (cmd === "--version" || cmd === "version") return void console.log(versionLine());
  if (cmd === "guest") return guestCmd(rest, loadConfig); // a guest machine has no hub config at all
  if (cmd === "ui") return uiCmd(rest); // agents' card guide and checker: no hub config needed
  const cfg = loadConfig();
  setApprovalGate((src) => needsApproval(loadConfig(), src));
  setIdTag(idTagFor(cfg, hostName(cfg))); // every id minted on a non-primary host carries its tag (T-M0001)
  const host = hostName(cfg);
  switch (cmd) {
    case "init": {
      // a bare `--worker` (older install lines) means the default: join an existing noop
      const args = rest.flatMap((a, i) => (a === "--worker" && (!rest[i + 1] || rest[i + 1].startsWith("-")) ? [] : [a]));
      const { values, positionals } = parseArgs({ args, allowPositionals: true,
        options: { worker: { type: "string" }, token: { type: "string" }, primary: { type: "boolean" } } });
      return init({ ...values, worker: values.worker ?? positionals[0] });
    }
    case "visual": return visual(rest);
    case "doctor": return doctor();
    case "run": return foreground(cfg);
    case "tasks": return tasks(cfg);
    case "tick": return tick(cfg);
    case "bench": { process.exitCode = await benchCmd(rest); return; } // noop bench [--max <min>] -- <cmd…>: one isolated measurement
    case "add": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: {
          body: { type: "string", short: "b" }, agent: { type: "string", short: "a" }, requires: { type: "string", short: "r" }, prefer: { type: "string" }, weight: { type: "string", short: "w" },
          host: { type: "string" }, repo: { type: "string" }, priority: { type: "string", short: "p" }, cli: { type: "string" },
        },
      });
      await pull();
      const id = newTask(positionals.join(" "), values.body ?? "", { ...values, source: `owner@${host}` });
      journal(host, `＋ ${id} by owner: ${positionals.join(" ")}`);
      await commitPush(`[${host}] add ${id}`);
      return console.log(id);
    }
    case "decide": {
      const [id, ...ans] = rest;
      // an answer from here counts as the owner's and opens the merge gate, so a running agent may not give one
      if (process.env.NOOP_AGENT) { console.error('only the owner answers a card; if nobody needs to answer it any more: noop withdraw D-0001 "<reason>"'); process.exitCode = 1; return; }
      // the apps mark a card answered from the owner's messages (app/hub.ts answeredIds): post the answer as a tap would
      const echo = async () => {
        const ev = { from: "owner", kind: "owner", text: `${id} ${ans.join(" ")}` } as const;
        if (!(await forwardEvent(ev, cfg))) appendEvent(ev); // no hub URL: the primary's own feed is the timeline
      };
      await pull();
      if (id.startsWith("P-")) { if (!resolveProposals(id, ans.join(" "), `owner(cli@${host})`)) process.exit(1); journal(host, `${id} owner approved via cli: ${ans.join(" ")}`); await commitPush(`[${host}] approve ${id}`); return void (await echo()); }
      if (!closeDecision(id, ans.join(" "), `owner(cli@${host})`)) {
        if (!overrideJudge(id, ans.join(" "), `cli@${host}`, host)) { console.error("no such open decision"); process.exit(1); }
      } else { journal(host, `✔ ${id} owner answered via cli: ${ans.join(" ")}`); const applied = await applyApprovedConfig(id, host); if (applied) console.log(`${id}: ${applied}`); }
      await commitPush(`[${host}] decide ${id}`);
      return void (await echo());
    }
    case "withdraw": { // an agent takes back a card nobody needs to answer any more; it can never answer one
      const [id = "", ...words] = rest;
      const reason = words.join(" ").replace(/\s+/g, " ").trim(), by = process.env.NOOP_AGENT || `owner(cli@${host})`;
      const fail = (why: string) => { console.error(`not withdrawn: ${why}`); process.exitCode = 1; };
      if (!id || !reason) { console.error('usage: noop withdraw D-0001 "<one-line reason>"'); process.exitCode = 2; return; }
      if (!(await pull())) return fail("could not sync with the hub, so the owner may have answered already; try again");
      const no = withdrawDecision(id, reason, by);
      if (no) return fail(no);
      const lost = await commitWithdrawal(id, reason, by, () => commitPush(`[${host}] withdraw ${id}`));
      if (lost) return fail(lost);
      journal(host, L(`↩️ ${id} withdrawn by ${by}: ${reason}`, `↩️ ${id} 已由 ${by} 撤回：${reason}`));
      await tellWithdrawn(id, reason, cfg);
      return void console.log(`withdrew ${id}; the task that asked wakes up with the reason`);
    }
    case "status": return void (await status(cfg, rest.includes("--brief")));
    case "learn": {
      const d = collect(cfg, { full: rest.includes("--full") });
      if (!d.file) return void console.log(`no new sessions (${d.sessions})`);
      console.log(`${d.turns} owner turns from ${d.sessions} sessions → ${d.file}`);
      if (rest.includes("--dry")) return;
      await pull();
      const id = newTask(`learn the CEO · ${host} · ${d.sessions} sessions`, LEARN_PROMPT(d.file), { agent: "apprentice", host, source: `owner@${host}`, priority: "high" });
      journal(host, `📚 ${id} learn from ${d.sessions} local sessions (owner-triggered)`);
      await commitPush(`[${host}] learn ${id}`);
      return console.log(id);
    }
    case "usage": return void console.log(writeUsageReport().markdown);
    case "metrics": return void console.log(JSON.stringify(computeMetrics(Number(rest[0] ?? 7)), null, 2));
    case "quota": {
      const { refreshAllQuotas, formatQuotaReport } = await import("./quota");
      const results = await refreshAllQuotas(cfg);
      console.log(rest.includes("--json") ? JSON.stringify(results, null, 2) : formatQuotaReport(results));
      return;
    }
    case "models": {
      const { loadModelCatalog, refreshModelCatalogs: refreshModels } = await import("./models");
      const file = join(HOME_DIR, "run", "models.json");
      const refreshed = rest.includes("--refresh") ? await refreshModels(file, { force: true }) : [];
      const catalog = loadModelCatalog(file);
      if (rest.includes("--json")) return void console.log(JSON.stringify(catalog, null, 2));
      const entries = Object.entries(catalog);
      if (!entries.length) console.log(L("No model lists yet. Run: noop models --refresh", "还没有模型列表。运行：noop models --refresh"));
      for (const [cli, models] of entries) {
        const preview = models.slice(0, 4).map((m) => m.id).join(", ") + (models.length > 4 ? ", …" : "");
        console.log(`${cli.padEnd(9)} ${String(models.length).padStart(2)} models${preview ? `  (${preview})` : ""}`);
      }
      for (const r of refreshed) if (r.error) console.error(`${r.cli}: ${r.error}`);
      return;
    }
    case "agents":
      for (const p of list(P("agents"), /.*/)) {
        const name = basename(p);
        const prof = P("agents", name, "profile.md");
        if (existsSync(prof)) console.log(`${name.padEnd(16)} ${readFileSync(prof, "utf8").split("\n")[0].replace(/^# /, "")}`);
      }
      return;
    case "login": { // show the pending sign-in code (used when email isn't configured)
      const url = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
      const r = url ? await hubFetch(cfg, `${url}/api/host/login-code`).catch(() => null) : null;
      if (!r?.ok) return void console.log(L("No pending code: enter your email in the app, press Send code, then run noop login", "没有待使用的验证码：先在 app 里输入邮箱，点「发送验证码」，再运行 noop login"));
      const c = (await r.json()) as { email: string; code: string; expires: number };
      return void console.log(L(`\n  Code for ${c.email}: ${c.code}  (valid for ${Math.max(1, Math.round((c.expires - Date.now()) / 60000))} minutes)\n`, `\n  ${c.email} 的验证码：${c.code}  （${Math.max(1, Math.round((c.expires - Date.now()) / 60000))} 分钟内有效）\n`));
    }
    case "security": {
      const { securityReport, formatReport } = await import("./security");
      const items = await securityReport(cfg, host, isPrimary(cfg, host));
      console.log(rest.includes("--json") ? JSON.stringify({ host, items }, null, 2) : formatReport(host, items));
      if (items.some((i) => i.level === "bad")) process.exitCode = 1;
      return;
    }
    case "2fa": { // the mandatory second factor. First binding needs the root key (HUB_TOKEN, via the environment); changing it later can use this machine's login + the current authenticator code
      const url = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
      if (!url) return void console.log(L("[cloud] url is not configured", "没有配置 [cloud] url"));
      const { totp: flagTotp, args: rest2 } = takeTotpFlag(rest);
      const nextAuth = stepUpSource(cfg, flagTotp, async () => ((await (await hubFetch(cfg, `${url}/api/host/2fa`)).json().catch(() => ({}))) as { bound?: boolean }).bound === true); // a fresh code per request
      const call = async (path: string, body?: unknown, stepUp = false) => {
        let auth: HubOpts | null = null;
        if (stepUp) {
          // matches the Worker's isRootOrStepUp: the root key, or once 2FA is bound a bound machine token plus --totp
          auth = await nextAuth();
          if (!auth) throw new Error("no-root");
        }
        return hubFetch(cfg, `${url}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "x-noop-host": host, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, auth ?? {});
      };
      try {
      if (rest2[0] === "status" || !rest2[0]) {
        const r = await call("/api/host/2fa");
        if (!r.ok) { process.exitCode = 1; const body = await r.text(); return void console.log(L(`Query failed: HTTP ${r.status} ${body}`, `查询失败：HTTP ${r.status} ${body}`)); }
        const d = (await r.json()) as { bound: boolean; since: number | null };
        return void console.log(d.bound ? L(`✓ 2FA is bound (${new Date(d.since ?? 0).toLocaleString()})`, `✓ 两步验证已绑定（${new Date(d.since ?? 0).toLocaleString()}）`) : L("✗ 2FA is not bound: nobody can log in. Run noop 2fa setup", "✗ 还没有绑定两步验证：任何人都无法登录。运行 noop 2fa setup"));
      }
      if (rest2[0] === "confirm") { // the second half of setup when it can't prompt (no terminal)
        const c = await call("/api/host/2fa/confirm", { totp: String(rest2[1] ?? "").trim() }, true);
        const d = (await c.json().catch(() => ({}))) as { error?: string; replaced?: boolean };
        if (!c.ok) { process.exitCode = 1; return void console.log(`✗ ${d.error ?? `HTTP ${c.status}`}`); }
        return void console.log(d.replaced ? L("✓ Re-bound, the old authenticator no longer works.", "✓ 已换绑，旧的验证器已失效。") : L("✓ 2FA is on: logging in now needs the email code and the authenticator number.", "✓ 两步验证已开启：以后登录需要邮箱验证码 + 验证器上的数字。"));
      }
      if (rest2[0] !== "setup") return void console.log(L("usage: noop 2fa setup [--totp <code>] | noop 2fa confirm <6 digits> [--totp <code>] | noop 2fa status   (first binding needs HUB_TOKEN=<root key>)", "usage: noop 2fa setup [--totp <code>] | noop 2fa confirm <6 位数字> [--totp <code>] | noop 2fa status   （首次绑定需要 HUB_TOKEN=<根密钥>）"));
      const st = (await (await call("/api/host/2fa")).json().catch(() => ({}))) as { bound?: boolean };
      if (st.bound) console.log(L("⚠ Already bound: confirming makes the old authenticator stop working at once.", "⚠ 已经绑定过：确认后旧的验证器立即失效。"));
      const r = await call("/api/host/2fa/setup", {}, true);
      if (!r.ok) { process.exitCode = 1; const body = await r.text(); return void console.log(L(`Failed: HTTP ${r.status} ${body}`, `失败：HTTP ${r.status} ${body}`)); }
      const { secret, uri } = (await r.json()) as { secret: string; uri: string };
      console.log(L("\nScan the QR code with an authenticator app (Google Authenticator / 1Password / Authy …):\n", "\n用验证器 App（Google Authenticator / 1Password / Authy …）扫描二维码：\n"));
      const qr = Bun.which("qrencode") ? await $`qrencode -t ansiutf8 -m 2 ${uri}`.quiet().nothrow() : null;
      if (qr?.exitCode === 0) console.log(qr.stdout.toString());
      else console.log(L("(install qrencode to show the QR code here)", "（装了 qrencode 就能在这里显示二维码）"));
      console.log(L(`Or enter the key by hand: ${secret.match(/.{1,4}/g)!.join(" ")}\n`, `扫不了就手动输入密钥：${secret.match(/.{1,4}/g)!.join(" ")}\n`));
      if (!process.stdin.isTTY) return void console.log(L("Within 10 minutes of scanning, run: noop 2fa confirm <6 digits from the authenticator>", "扫码后 10 分钟内运行：noop 2fa confirm <验证器上的 6 位数字>"));
      for (let i = 0; i < 3; i++) {
        const code = (prompt(L("Enter the 6 digits from the authenticator app to confirm:", "输入验证器 App 上的 6 位数字确认：")) ?? "").trim();
        if (!code) break;
        const c = await call("/api/host/2fa/confirm", { totp: code }, true);
        const d = (await c.json().catch(() => ({}))) as { ok?: boolean; error?: string; replaced?: boolean };
        if (c.ok) return void console.log(d.replaced ? L("✓ Re-bound, the old authenticator no longer works.", "✓ 已换绑，旧的验证器已失效。") : L("✓ 2FA is on: logging in now needs the email code and the authenticator number.", "✓ 两步验证已开启：以后登录需要邮箱验证码 + 验证器上的数字。"));
        console.log(`✗ ${d.error ?? `HTTP ${c.status}`}`);
      }
      process.exitCode = 1;
      return void console.log(L("Not confirmed, the binding did not take effect.", "没有确认，绑定未生效。"));
      } catch (e) { if ((e as Error).message === "no-root") { process.exitCode = 1; return; } throw e; }
    }
    case "revoke-sessions": { // a sign-in alert you didn't expect: everyone but the root key is out. Root key (HUB_TOKEN in the environment) or this machine's login + an authenticator code
      const url = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
      if (!url) return void console.log(L("[cloud] url is not configured", "没有配置 [cloud] url"));
      const { totp: flagTotp } = takeTotpFlag(rest);
      const auth = await rootAuth(cfg, flagTotp, async () => true);
      if (!auth) { process.exitCode = 1; return; }
      const r = await hubFetch(cfg, `${url}/api/host/revoke-sessions`, { method: "POST", headers: { "x-noop-host": host } }, auth).catch((e) => e as Error);
      if (r instanceof Error || !r.ok) { process.exitCode = 1; const why = r instanceof Error ? r.message : (await dpopRefusal(r)) ?? `HTTP ${r.status} ${await r.text()}`; return void console.log(L(`Revoke failed: ${why}`, `撤销失败：${why}`)); }
      const { revoked } = (await r.json()) as { revoked: number };
      return void console.log(L(`✓ Revoked ${revoked} login(s) (phones, browsers, MCP connectors). Log in again with an email code.\n  If you suspect the mailbox is compromised, change its password first, then consider rotating the machine key.`, `✓ 已撤销 ${revoked} 个登录（手机、浏览器、MCP 连接器）。需要重新用邮箱验证码登录。\n  如果怀疑邮箱被盗，先改邮箱密码，再考虑轮换机器密钥。`));
    }
    case "slack": { // noop slack thread --channel C --thread T | noop slack reply --channel C --thread T --text … (--kind fact|precedent --evidence … | --decision D-…)
      const { values: v, positionals: words } = parseArgs({ args: rest.slice(1), allowPositionals: true, options: { channel: { type: "string" }, thread: { type: "string" }, text: { type: "string" }, kind: { type: "string" }, evidence: { type: "string" }, decision: { type: "string" }, to: { type: "string" }, image: { type: "string" } } });
      const text = rest[0] === "send" && !v.text ? words.join(" ") : v.text;
      // words outside --text only make up a send's message; anywhere else they are a quoting mistake, not text to drop
      if (words.length && (rest[0] !== "send" || v.text)) { console.error(`unexpected words: ${words.join(" ")} (quote the message as one --text)`); process.exitCode = 2; return; }
      if (rest[0] === "check") { // the permission check of Settings → Slack, one "<item> <status>" per line
        const { items } = await checkSlack(cfg);
        for (const i of items) console.log(`${i.id} ${i.status}${i.code ? ` ${i.code}` : ""}`);
        if (items.some((i) => i.status !== "ok")) process.exitCode = 1;
        return;
      }
      if (rest[0] === "send" && v.channel && !v.to && text) { // a new message in a channel, as an owner's card showed it
        try { console.log((await postCmd(cfg, { channel: v.channel, text, image: v.image, decision: v.decision }, hostName(cfg))) || "sent, but Slack does not list it yet: look in the channel; answers under it may not reach Noop"); } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
        return;
      }
      if (rest[0] === "send" && v.to && text && !v.channel && !v.image) { // noop slack send --to <contact> --text …: only to [slack] contacts
        try { console.log(await sendCmd(cfg, { to: v.to, text }, hostName(cfg))); } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
        return;
      }
      if (rest[0] === "thread" && v.channel && v.thread) {
        try { console.log(await threadCmd(cfg, v.channel, v.thread)); } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
        return;
      }
      if (rest[0] !== "reply" || !v.channel || !v.thread || !v.text) { console.error("usage: noop slack thread --channel <c> --thread <ts>\n       noop slack reply --channel <c> --thread <ts> --text <reply> (--kind fact|precedent --evidence <link> | --decision <D-id>)\n       noop slack send --to <contact name or user ID> --text <message>\n       noop slack send --channel <c> --text <message> [--image <path>] --decision <D-id>\n       noop slack check"); process.exitCode = 2; return; }
      try { console.log(await replyCmd(cfg, v as any, hostName(cfg))); } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
      return;
    }
    case "discord": { // noop discord digest [--mark] | size | thread <channel> | reply <channel> <message-id> (--evidence <src> | --decision D-…) --text …
      const { values: v, positionals: words } = parseArgs({ args: rest.slice(1), allowPositionals: true, options: { text: { type: "string" }, evidence: { type: "string" }, decision: { type: "string" }, mark: { type: "boolean" } } });
      const usage = "usage: noop discord digest [--mark]\n       noop discord thread <channel>\n       noop discord reply <channel> <message-id> (--evidence <link> | --decision <D-id>) --text <reply>";
      try {
        if (rest[0] === "size") return void console.log(cfg.discord?.enabled === true ? String(discord.spoolLines().length) : "off");
        if (rest[0] === "digest") return void console.log(discord.digest(!!v.mark));
        if (rest[0] === "thread" && words[0]) return void console.log(await discord.threadCmd(cfg, words[0]));
        if (rest[0] === "reply" && words.length === 2 && v.text) return void console.log(await discord.replyCmd(cfg, { channel: words[0]!, message: words[1]!, text: v.text, evidence: v.evidence, decision: v.decision }, hostName(cfg)));
      } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; return; }
      console.error(usage); process.exitCode = 2; return;
    }
    case "pr": { // noop pr merge <url | owner/repo#N | N -R owner/repo> [--method squash|merge|rebase] [--dry-run] · noop pr review <url | …> <form.json> --task T-1 · noop pr carry <url | …>...
      const { values: v, positionals } = parseArgs({ args: rest.slice(1), allowPositionals: true, options: { repo: { type: "string", short: "R" }, method: { type: "string" }, task: { type: "string" }, "dry-run": { type: "boolean" } } });
      const merges = rest[0] === "merge" && !!positionals[0], reviews = rest[0] === "review" && positionals.length === 2, carries = rest[0] === "carry" && !!positionals[0];
      if (!merges && !reviews && !carries) { console.error("usage: noop pr merge <PR url | owner/repo#N | N -R owner/repo> [--method squash|merge|rebase] [--dry-run]\n       noop pr review <PR url | owner/repo#N | N -R owner/repo> <form.json> --task <T-id> [--dry-run]\n       noop pr carry <PR url | owner/repo#N>... [--dry-run]"); process.exitCode = 2; return; }
      try {
        if (carries) {
          // one after another: they fetch into the same checkout
          for (const ref of positionals) {
            const r = await prCarryCmd(cfg, ref, { repo: v.repo, dryRun: v["dry-run"] }).catch((e) => ({ ok: false, text: `${ref}: ${(e as Error).message}` }));
            console.log(r.text);
            if (!r.ok) process.exitCode = 1;
          }
          return;
        }
        console.log(reviews
          ? await prReviewCmd(cfg, positionals[0], positionals[1], { repo: v.repo, task: v.task, dryRun: v["dry-run"] })
          : await prMergeCmd(cfg, positionals[0], { repo: v.repo, method: v.method, dryRun: v["dry-run"] }));
      } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
      return;
    }
    case "push": { // noop push [--dry-run]: HEAD → default branch, [gates] direct_push repos only
      const { values: v } = parseArgs({ args: rest, options: { "dry-run": { type: "boolean" } } });
      try { console.log(await pushCmd(cfg, process.cwd(), { dryRun: v["dry-run"] })); } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
      return;
    }
    case "notify": return void console.log(await notify(rest.join(" "), cfg));
    case "rollback": { // noop rollback <task> [--run <n>] [--dry-run]: put the task's work tree back as it was before a run
      const { values: v, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: "string" }, "dry-run": { type: "boolean" } } });
      if (!positionals[0]) { console.error("usage: noop rollback <task id> [--run <n>] [--dry-run]"); process.exitCode = 2; return; }
      try {
        const r = await rollbackTask(positionals[0], { run: v.run ? Number(v.run) : undefined, dryRun: v["dry-run"] });
        console.log(`${v["dry-run"] ? "Would restore" : "Restored"} ${r.run.cwd} to before the run of ${r.run.at}: ${r.restored.length} files written back, ${r.removed.length} removed.`);
        for (const f of r.restored) console.log(`  restore ${f}`);
        for (const f of r.removed) console.log(`  remove  ${f}`);
        if (r.undoTree) console.log("The tree as it was is saved as the newest run: `noop rollback " + positionals[0] + "` again undoes this.");
      } catch (e) { console.error(String((e as Error).message ?? e)); process.exitCode = 1; }
      return;
    }
    case "workspaces": {
      const stray = await strayWorkspaces(cfg);
      console.log(`Noop workspaces: ${workspaceRoot(cfg)}`);
      if (!stray.length) return void console.log("Nothing left outside it.");
      console.log(`Left outside it (${stray.length}; nothing was removed):`);
      for (const s of stray) console.log(`  ${s.kind.padEnd(15)} ${s.path}${s.repo ? `  (of ${s.repo})` : ""}`);
      return;
    }
    default: console.log(HELP);
  }
}

/** Remove secret flag/code values from the command line before a crash report writes it to the journal or a notice. */
export function scrubArgv(argv: string[]): string[] {
  const out = [...argv];
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!;
    if (a === "--token" || a === "--totp") { if (i + 1 < out.length) out[i + 1] = "[REDACTED]"; i++; continue; }
    if (a.startsWith("--token=")) { out[i] = "--token=[REDACTED]"; continue; }
    if (a.startsWith("--totp=")) { out[i] = "--totp=[REDACTED]"; continue; }
    if (a === "guest" && out[i + 1] === "join") {
      if (out[i + 3] !== undefined) out[i + 3] = "[REDACTED]";
      if (out[i + 2] !== undefined) out[i + 2] = "[REDACTED]";
      i += 3;
    }
  }
  return out;
}

if (import.meta.main) {
  try { await main(); } catch (e) {
    console.error(e);
    try {
      const cfg = loadConfig();
      const host = hostName(cfg);
      const args = scrubArgv(Bun.argv.slice(2)).join(" ");
      const detail = String((e as Error)?.stack ?? e).replace(/\s+/g, " ").slice(0, 1000);
      journal(host, L(`💥 noop ${args} failed: ${detail}`, `💥 noop ${args} 失败：${detail}`));
      await notify(L(`noop ${args} failed on ${host}: ${detail.slice(0, 300)}`, `noop ${args} 在 ${host} 上失败：${detail.slice(0, 300)}`),
        cfg, { kind: "notice", from: `hub@${host}` }).catch(() => {});
    } catch (err) { console.error("could not report failure", err); }
    process.exit(1);
  }
}
