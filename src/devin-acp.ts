// Runs one Devin CLI task over ACP (`devin acp`, JSON-RPC 2.0 over stdio) and prints it as JSON lines, so Noop can
// follow it like the other agent CLIs: `devin -p` prints nothing until the end (the stall watch would kill a long task)
// and plain text only. Usage: bun src/devin-acp.ts <devin argv…> < prompt
// Output, one object per line: {type:"text",text} {type:"tool",name,input} {type:"plan",entries} {type:"thought"}
// {type:"result",stopReason} {type:"error",message}. No hub imports.

export type DevinEvent =
  | { type: "text"; text: string } | { type: "tool"; name: string; input?: unknown } | { type: "plan"; entries: unknown[] }
  | { type: "thought" } | { type: "result"; stopReason?: string } | { type: "error"; message: string };

/** One ACP `session/update` as the event Noop reads, or null for one it ignores (usage, mode and title updates). */
export function devinUpdate(u: any): DevinEvent | null {
  switch (u?.sessionUpdate) {
    case "agent_message_chunk": return u.content?.type === "text" && typeof u.content.text === "string" ? { type: "text", text: u.content.text } : null;
    case "agent_thought_chunk": return { type: "thought" };
    case "tool_call": return { type: "tool", name: String(u.title || u.kind || "tool"), input: u.rawInput };
    case "plan": return Array.isArray(u.entries) ? { type: "plan", entries: u.entries } : null;
    default: return null;
  }
}

/** The Devin events of a finished run's output: its assistant text, for one-shot callers. */
export function devinMessages(raw: string): string {
  let text = "";
  for (const line of raw.split("\n")) {
    try { const e = JSON.parse(line); if (e?.type === "text") text += e.text; } catch {}
  }
  return text.trim();
}

async function main(argv: string[]) {
  // any line is a sign of life to Noop's stall watch; a thought is only that, so at most one every 15 s
  let last = 0;
  const emit = (e: DevinEvent) => {
    if (e.type === "thought" && Date.now() - last < 15_000) return;
    last = Date.now();
    process.stdout.write(JSON.stringify(e) + "\n");
  };
  const prompt = await new Response(Bun.stdin.stream()).text();
  const child = Bun.spawn(argv, { cwd: process.cwd(), stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const stop = () => { try { child.kill(); } catch {} process.exit(143); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let id = 0;
  const waiting = new Map<number, { ok: (r: any) => void; fail: (e: Error) => void }>();
  const send = (o: unknown) => { child.stdin.write(JSON.stringify(o) + "\n"); child.stdin.flush(); };
  const call = (method: string, params: unknown) => new Promise<any>((ok, fail) => {
    const i = ++id; waiting.set(i, { ok, fail }); send({ jsonrpc: "2.0", id: i, method, params });
  });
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
        } else if (m.method === "session/request_permission") {
          // the gates are Devin's own deny rules and hook (src/runner.ts devinLaunch), which hold in bypass mode;
          // whatever still asks is allowed, as --dangerously-skip-permissions does for the other CLIs
          const opts: any[] = m.params?.options ?? [];
          const opt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind === "allow_always") ?? opts[0];
          send({ jsonrpc: "2.0", id: m.id, result: { outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
        } else if (m.method === "session/update") {
          const e = devinUpdate(m.params?.update);
          if (e) emit(e);
        } else if (m.id !== undefined) {
          // a client method this adapter does not offer (it declares no fs or terminal capability)
          send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
        }
      }
    }
    for (const w of waiting.values()) w.fail(new Error("devin acp exited"));
    waiting.clear();
  })();
  try {
    await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const s = await call("session/new", { cwd: process.cwd(), mcpServers: [] });
    await call("session/set_mode", { sessionId: s.sessionId, modeId: "bypass" });
    const r = await call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] });
    emit({ type: "result", stopReason: r?.stopReason });
    child.kill();
    await Promise.race([pump, Bun.sleep(2000)]);
    process.exit(r?.stopReason === "refusal" ? 1 : 0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ type: "error", message });
    console.error(`devin: ${message}`);
    child.kill();
    process.exit(1);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
