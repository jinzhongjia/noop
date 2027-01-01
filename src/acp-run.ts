// Runs one task on an agent CLI's ACP server (`devin acp`, `agy acp`: JSON-RPC 2.0 over stdio) and prints it as JSON
// lines, so Noop follows it like the other agent CLIs. `devin -p` prints nothing until it ends (the stall watch would
// kill a long task), and ACP is where both CLIs take MCP servers for one session.
// Usage: bun src/acp-run.ts [--mode <id>] [--auth <method> [--auth-state <file>]] [--mcp <servers.json>]
//                            [--gates <rules.json> | --deny-all] -- <cli argv…> < prompt
//   --mode      the session mode to set (Devin "bypass", Antigravity "accept-edits")
//   --auth      the ACP auth method to pick before the session (Antigravity "oauth-personal" / "gemini-api-key")
//   --auth-state  where the agent saves the picked method for its next start (Antigravity's acp-auth-state.json): put
//               back as it was when the last overlapping run exits, unless something other than these runs changed it,
//               so the owner's editor keeps theirs
//   --mcp       a JSON array of ACP `McpServer`s for session/new (a 0600 file the caller removes)
//   --gates     Claude-style gate rules: a permission request that breaks one is rejected, any other is allowed
//   --deny-all  every permission request is rejected (one-shot answers that need no tools)
// Output, one object per line: {type:"text",text} {type:"tool",name,input} {type:"plan",entries} {type:"thought"}
// {type:"session",sessionId} {type:"result",stopReason} {type:"error",message}. No hub imports.
import { mkdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { blockedBy } from "./gate-match";

export type AcpEvent =
  | { type: "text"; text: string } | { type: "tool"; name: string; input?: unknown } | { type: "plan"; entries: unknown[] }
  | { type: "thought" } | { type: "session"; sessionId: string } | { type: "result"; stopReason?: string } | { type: "error"; message: string };

const RESULT_STATUSES = new Set(["done", "needs_decision", "failed", "delegated", "waiting"]);
const AGY_TURN_ERROR_PATTERNS = [
  /^⚠\s*(?:RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|UNAUTHENTICATED|PERMISSION_DENIED|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|[A-Z_]+\s*\(code\s*\d+\))[^\n]*/im,
  /^(?:⚠\s*)?(?:agent executor error|failed to construct executor|AGY_ERROR)\s*:[^\n]*/im,
  /^⚠[^\n]*(?:code\s*(?:401|402|403|429|500|502|503|529)|quota|rate[ -]?limit|capacity exhausted|not logged in|api key not valid)[^\n]*/im,
];

function hasFencedTaskResult(text: string): boolean {
  for (const m of text.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)) {
    try {
      const r = JSON.parse(m[1]!);
      if (typeof r?.status === "string" && RESULT_STATUSES.has(r.status)) return true;
    } catch {}
  }
  return false;
}

/** Detect fatal Antigravity errors embedded in assistant text when `agy acp` still ends with stopReason "end_turn". */
export function parseAgyTurnError(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || hasFencedTaskResult(trimmed)) return null;
  for (const re of AGY_TURN_ERROR_PATTERNS) {
    const m = trimmed.match(re);
    if (m) return m[0].trim().slice(0, 500);
  }
  return null;
}

/** One ACP `session/update` as the event Noop reads, or null for one it ignores (usage, mode and title updates).
 *  Devin names a tool call by `title` and `rawInput`, Antigravity by `name` and `args`. */
export function acpUpdate(u: any): AcpEvent | null {
  switch (u?.sessionUpdate) {
    case "agent_message_chunk": return u.content?.type === "text" && typeof u.content.text === "string" ? { type: "text", text: u.content.text } : null;
    case "agent_thought_chunk": return { type: "thought" };
    case "tool_call": return { type: "tool", name: String(u.name || u.title || u.kind || "tool"), input: u.rawInput ?? u.args };
    case "plan": return Array.isArray(u.entries) ? { type: "plan", entries: u.entries } : null;
    default: return null;
  }
}

/** The assistant text of a finished run's output, for one-shot callers, with any error after it. */
export function acpMessages(raw: string): string {
  let text = "";
  const errors: string[] = [];
  for (const line of raw.split("\n")) {
    try {
      const e = JSON.parse(line);
      if (e?.type === "text") text += e.text;
      else if (e?.type === "error" && typeof e.message === "string") errors.push(`ERROR: ${e.message}`);
    } catch {}
  }
  return [text.trim(), ...errors].filter(Boolean).join("\n\n");
}

/** What a permission request asks to do, as a Claude-style rule subject: a shell command line or an MCP tool. */
export function permissionSubject(toolCall: any): { command?: string; mcp?: string } {
  const input = toolCall?.rawInput ?? toolCall?.args ?? {};
  const command = input.command ?? input.CommandLine ?? input.commandLine;
  if (typeof command === "string") return { command };
  const server = input.ServerName ?? input.server_name ?? input.server, tool = input.ToolName ?? input.tool_name ?? input.tool;
  if (typeof server === "string" && typeof tool === "string") return { mcp: `mcp__${server}__${tool}` };
  return {};
}

/** The gate rule that refuses a permission request, or null. */
export function permissionBlocked(toolCall: any, rules: string[]): string | null {
  const s = permissionSubject(toolCall);
  if (s.command !== undefined) return blockedBy(s.command, rules);
  if (s.mcp) {
    const server = s.mcp.split("__")[1];
    return rules.find((r) => r === s.mcp || r === `mcp__${server}` || r === `mcp__${server}__*`) ?? null;
  }
  return null;
}

export type AcpArgs = { mode?: string; mcp?: string; gates?: string; auth?: string; authState?: string; denyAll: boolean; cmd: string[] };
export function parseArgs(argv: string[]): AcpArgs {
  const out: AcpArgs = { denyAll: false, cmd: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { out.cmd = argv.slice(i + 1); break; }
    if (a === "--deny-all") out.denyAll = true;
    else if (a === "--mode" || a === "--mcp" || a === "--gates" || a === "--auth") out[a.slice(2) as "mode" | "mcp" | "gates" | "auth"] = argv[++i];
    else if (a === "--auth-state") out.authState = argv[++i];
    else { out.cmd = argv.slice(i); break; } // no flags: the CLI argv right away
  }
  return out;
}

/** Put an agent's saved auth method back after runs that picked their own: only while the file still holds what one
 *  of them wrote (anything else is the owner's own choice since, and stays). */
export function restoreAuthState(file: string, before: string | null, picked: string | string[]): void {
  let now: string | null = null;
  try { now = readFileSync(file, "utf8"); } catch {}
  if (now === before) return;
  const ours = Array.isArray(picked) ? picked : [picked];
  try { if (!ours.includes(JSON.parse(now ?? "")?.methodId)) return; } catch { return; }
  try { if (before === null) unlinkSync(file); else writeFileSync(file, before); } catch {}
}

/** Runs share one saved-method file, so the first of overlapping runs keeps what it held, in a `.noop-runs` file
 *  beside it under a lock, and only the last to exit puts it back: run A's exit must not leave run B's pick behind,
 *  nor B's put back A's. A run that died without exiting cleanly drops out when its process is gone. */
type AuthRuns = { before: string | null; picked: string[]; runs: Record<string, string> };
const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
function withAuthLock<T>(file: string, fn: (sidecar: string) => T): T {
  const lock = `${file}.noop-lock`, pidFile = `${lock}/pid`;
  const me = String(process.pid);
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      try { writeFileSync(pidFile, me); } catch {}
      break;
    } catch {
      // stale only when the recorded holder is gone (or the lock is ancient and has no pid)
      try {
        let holder = "";
        try { holder = readFileSync(pidFile, "utf8").trim(); } catch {}
        const old = Date.now() - statSync(lock).mtimeMs > 60_000;
        if ((holder && !alive(holder)) || (!holder && old) || i >= 400) {
          let now = ""; try { now = readFileSync(pidFile, "utf8").trim(); } catch {}
          if (now === holder) { rmSync(lock, { recursive: true, force: true }); continue; }
        }
      } catch {}
      Bun.sleepSync(50);
    }
  }
  try { return fn(`${file}.noop-runs`); }
  finally {
    try {
      let holder = "";
      try { holder = readFileSync(pidFile, "utf8").trim(); } catch {}
      if (!holder || holder === me) rmSync(lock, { recursive: true, force: true });
    } catch {}
  }
}
const readRuns = (sidecar: string): AuthRuns | null => {
  try {
    const r = JSON.parse(readFileSync(sidecar, "utf8")) as AuthRuns;
    for (const pid of Object.keys(r.runs)) if (!alive(pid)) delete r.runs[pid];
    return r;
  } catch { return null; }
};

export function claimAuthState(file: string, picked: string, owner = String(process.pid)): void {
  withAuthLock(file, (sidecar) => {
    let r = readRuns(sidecar);
    if (!r || !Object.keys(r.runs).length) {
      if (r) restoreAuthState(file, r.before, r.picked); // runs that died since: put theirs back first
      let before: string | null = null;
      try { before = readFileSync(file, "utf8"); } catch {}
      r = { before, picked: [], runs: {} };
    }
    r.runs[owner] = picked;
    if (!r.picked.includes(picked)) r.picked.push(picked);
    writeFileSync(sidecar, JSON.stringify(r), { mode: 0o600 });
  });
}

export function releaseAuthState(file: string, owner = String(process.pid)): void {
  withAuthLock(file, (sidecar) => {
    const r = readRuns(sidecar);
    if (!r) return;
    delete r.runs[owner];
    if (Object.keys(r.runs).length) { writeFileSync(sidecar, JSON.stringify(r), { mode: 0o600 }); return; }
    restoreAuthState(file, r.before, r.picked);
    try { unlinkSync(sidecar); } catch {}
  });
}

export async function acpRun(argv: string[]) {
  const opts = parseArgs(argv);
  if (opts.auth && opts.authState) {
    claimAuthState(opts.authState, opts.auth);
    process.on("exit", () => releaseAuthState(opts.authState!));
  }
  // any line is a sign of life to Noop's stall watch; a thought is only that, so at most one every 15 s
  let last = 0;
  const emit = (e: AcpEvent) => {
    if (e.type === "thought" && Date.now() - last < 15_000) return;
    last = Date.now();
    process.stdout.write(JSON.stringify(e) + "\n");
  };
  const fail = (message: string): never => { emit({ type: "error", message }); console.error(`acp: ${message}`); process.exit(1); };
  let rules: string[] | null = null, mcpServers: unknown[] = [];
  try { if (opts.gates) rules = JSON.parse(readFileSync(opts.gates, "utf8")); } catch (err) { fail(`cannot read the gate list: ${(err as Error).message}`); }
  try { if (opts.mcp) mcpServers = JSON.parse(readFileSync(opts.mcp, "utf8")); } catch (err) { fail(`cannot read the MCP servers: ${(err as Error).message}`); }
  if (!opts.cmd.length) fail("no agent command given");
  const prompt = await new Response(Bun.stdin.stream()).text();
  // its own process group, so stopping it also stops what it started (a tool's shell, a language server), which would
  // otherwise keep the inherited stderr open after the agent itself is gone
  const group = process.platform !== "win32";
  const child = Bun.spawn(opts.cmd, { cwd: process.cwd(), stdin: "pipe", stdout: "pipe", stderr: "inherit", detached: group });
  const kill = (sig: NodeJS.Signals = "SIGTERM") => {
    try { if (group && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch {} }
  };
  // stop the agent and what it started, by force after a grace: one left running holds Noop's stderr pipe open, and
  // Noop's timers only reach this adapter. The group can outlive the agent, so it is killed even after the agent exits.
  const shutdown = async (graceMs: number) => {
    kill();
    await Promise.race([child.exited, Bun.sleep(graceMs)]);
    kill("SIGKILL");
  };
  const stop = () => { void shutdown(3000).then(() => process.exit(143)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let id = 0;
  const waiting = new Map<number, { ok: (r: any) => void; fail: (e: Error) => void }>();
  const send = (o: unknown) => { child.stdin.write(JSON.stringify(o) + "\n"); child.stdin.flush(); };
  const call = (method: string, params: unknown) => new Promise<any>((ok, no) => {
    const i = ++id; waiting.set(i, { ok, fail: no }); send({ jsonrpc: "2.0", id: i, method, params });
  });
  // Antigravity ends its turn when a permission is refused; the refusals of a turn go back as the next prompt
  const refused: string[] = [];
  let turnText = "";
  const answer = (m: any) => {
    const options: any[] = m.params?.options ?? [];
    const blocked = opts.denyAll ? "(no tools in this run)" : rules ? permissionBlocked(m.params?.toolCall, rules) : null;
    const opt = blocked
      ? options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always")
      : options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
    if (blocked) {
      const subject = permissionSubject(m.params?.toolCall);
      emit({ type: "tool", name: `blocked by Noop gate ${blocked}`, input: subject });
      refused.push(`- ${subject.command ?? subject.mcp ?? "a tool call"} (gate ${blocked})`);
    }
    send({ jsonrpc: "2.0", id: m.id, result: { outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
  };
  const pump = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) {
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id !== undefined && !m.method) {
          const w = waiting.get(m.id); waiting.delete(m.id);
          if (m.error) w?.fail(new Error(String(m.error.message ?? JSON.stringify(m.error)))); else w?.ok(m.result);
        } else if (m.method === "session/request_permission") answer(m);
        else if (m.method === "session/update") {
          const e = acpUpdate(m.params?.update);
          if (e) {
            if (e.type === "text") turnText += e.text;
            emit(e);
          }
        } else if (m.id !== undefined) {
          // a client method this adapter does not offer (it declares no fs or terminal capability)
          send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
        }
      }
    }
    for (const w of waiting.values()) w.fail(new Error("the agent's ACP server exited"));
    waiting.clear();
  })();
  try {
    const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    if (opts.auth) {
      if (!(init?.authMethods ?? []).some((m: any) => m?.id === opts.auth)) throw new Error(`the agent offers no ${opts.auth} sign-in`);
      await call("authenticate", { methodId: opts.auth });
    }
    const s = await call("session/new", { cwd: process.cwd(), mcpServers });
    if (typeof s?.sessionId === "string" && s.sessionId) emit({ type: "session", sessionId: s.sessionId });
    if (opts.mode) await call("session/set_mode", { sessionId: s.sessionId, modeId: opts.mode });
    turnText = "";
    let r = await call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] });
    for (let n = 0; refused.length && n < 10 && r?.stopReason === "end_turn"; n++) {
      const note = `Noop refused these, so they did not run:\n${refused.splice(0).join("\n")}\n` +
        (opts.denyAll ? "This run has no tools: answer from what you know." : "They need the owner's approval. Do not try them another way. Carry on with the rest of the task; if it cannot be finished without them, say so in your result (status needs_decision).");
      emit({ type: "text", text: "\n\n" });
      turnText = "";
      r = await call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: note }] });
    }
    const embeddedErr = r?.stopReason === "end_turn" ? parseAgyTurnError(turnText) : null;
    if (embeddedErr) {
      await shutdown(2000);
      await Promise.race([pump, Bun.sleep(500)]);
      fail(embeddedErr);
    }
    emit({ type: "result", stopReason: r?.stopReason });
    await shutdown(2000);
    await Promise.race([pump, Bun.sleep(500)]);
    process.exit(r?.stopReason === "refusal" ? 1 : 0);
  } catch (err) {
    await shutdown(2000);
    fail(err instanceof Error ? err.message : String(err));
  }
}

if (import.meta.main) await acpRun(process.argv.slice(2));
