// Devin-backed chat model: a warm `devin acp` process the brain talks to directly over JSON-RPC.
// The brain's tools are textual JSON in the prompt, so the session itself is a no-tools one: Devin's private
// run config refuses every tool even if the model tries one. Devin 3000.17 does not advertise ACP systemPrompt
// support, so the system instructions lead the first user turn instead.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Account, accountEnv, accounts, classify, reportFailure, usable } from "./accounts";
import { acpUpdate } from "./acp-run";
import { FallbackModel, type Model } from "./brain";
import { HOME_DIR, loadConfig } from "./core";
import { devinRunConfig } from "./devin-config";
import { accountArgv } from "./runner";

const BRAIN_DIR = join(HOME_DIR, "brain");
export const DEVIN_CHAT_MODEL = "swe-2-flash-medium";
export const DEVIN_CHAT_FALLBACKS = ["swe-2-flash-high"];
export const CLAUDE_CHAT_MODEL = "claude-haiku-5-5";
export const CLAUDE_CHAT_FALLBACKS = ["claude-sonnet-5-5"];

/** The chat brain's default model and same-CLI fallback models for the configured CLI. */
export function chatModelDefaults(cli: string): { model: string; fallbacks: string[] } {
  return cli === "devin" ? { model: DEVIN_CHAT_MODEL, fallbacks: DEVIN_CHAT_FALLBACKS } : { model: CLAUDE_CHAT_MODEL, fallbacks: CLAUDE_CHAT_FALLBACKS };
}

/** One `router.fallback` entry. Bare model names keep the original same-CLI meaning; `claude:<model>` or
 * `devin:<model>` crosses CLIs, so a Devin brain can still use Claude as its last backup (or the reverse). */
export function parseChatModel(defaultCli: string, entry: string): { cli: string; model: string } {
  const m = /^(claude|devin):(.+)$/.exec(entry);
  return m ? { cli: m[1]!, model: m[2]! } : { cli: defaultCli, model: entry };
}

type Child = ReturnType<typeof Bun.spawn>;
type Spawned = { proc: Child; system: string; dir: string; exited: () => boolean; stderr: () => string; close: () => void };

/** One Devin ACP process, spawned ahead of time like the Claude chat process. A conversation uses one process;
 * the next is spawned as this one is taken, so an owner message does not pay for the CLI's startup. */
export class DevinProcessModel implements Model {
  private next: Spawned | null = null;
  constructor(private model = DEVIN_CHAT_MODEL, private timeoutMs = 45_000, private account?: Account, private command?: string[]) {}

  private spawn(system: string): Spawned {
    mkdirSync(BRAIN_DIR, { recursive: true });
    const authEnv = this.account ? accountEnv(this.account) : {};
    let dir = "";
    let cmd = this.command ?? [];
    if (!cmd.length) {
      dir = join(HOME_DIR, "run", `devin-chat-${crypto.randomUUID()}`);
      cmd = ["devin", ...devinRunConfig({ kind: "none" }, dir), "acp", ...(this.model ? ["--model", this.model] : [])];
    }
    cmd = accountArgv(cmd, authEnv);
    const group = process.platform !== "win32";
    const proc = Bun.spawn(cmd, {
      cwd: BRAIN_DIR, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: group,
      env: { ...process.env, ...authEnv },
    });
    let stderr = "";
    const dec = new TextDecoder();
    void (async () => {
      try {
        for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) stderr = (stderr + dec.decode(chunk, { stream: true })).slice(-8000);
      } catch {}
    })();
    let exited = false;
    const signal = (sig: NodeJS.Signals) => {
      if (exited) return;
      try { if (group && proc.pid) process.kill(-proc.pid, sig); else proc.kill(sig); } catch { try { proc.kill(sig); } catch {} }
    };
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      try { (proc.stdin as import("bun").FileSink).end(); } catch {}
      signal("SIGTERM");
      const kill = setTimeout(() => signal("SIGKILL"), 2000); // a wedged ACP server must not survive its turn timeout
      kill.unref();
    };
    // the config and hook files belong to the process until it is really gone: shutdown can still read them
    void proc.exited.then(() => { exited = true; if (dir) rmSync(dir, { recursive: true, force: true }); });
    return { proc, system, dir, exited: () => exited, stderr: () => stderr, close };
  }

  /** Spawn the next process now (the daemon calls this at start), so the first message is fast too. */
  warm(system: string) {
    if (!this.next || this.next.system !== system || this.next.exited()) {
      this.next?.close();
      this.next = this.spawn(system);
    }
  }

  /** Stop the warm spare (tests and daemon shutdown); an open conversation owns its own process. */
  shutdown() {
    this.next?.close();
    this.next = null;
  }

  async open(system: string) {
    this.warm(system);
    const spawned = this.next!;
    this.next = null;
    try {
      const session = await this.openAcp(spawned, system);
      setTimeout(() => this.warm(system), 0); // the one after, once this one proved usable
      return session;
    } catch (err) { spawned.close(); throw err; }
  }

  private async openAcp(spawned: Spawned, system: string) {
    const { proc } = spawned;
    let id = 0;
    let agentText = "";
    const waiting = new Map<number, { ok: (r: any) => void; fail: (e: Error) => void }>();
    const write = (o: unknown) => {
      const stdin = proc.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify(o) + "\n");
      stdin.flush();
    };
    const failAll = (err: Error) => {
      for (const w of waiting.values()) w.fail(err);
      waiting.clear();
    };
    const pump = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop()!;
          for (const line of lines) {
            let m: any;
            try { m = JSON.parse(line); } catch { continue; }
            if (m.id !== undefined && !m.method) {
              const w = waiting.get(m.id);
              waiting.delete(m.id);
              if (m.error) w?.fail(new Error(String(m.error.message ?? JSON.stringify(m.error))));
              else w?.ok(m.result);
            } else if (m.method === "session/update") {
              const e = acpUpdate(m.params?.update);
              if (e?.type === "text") agentText += e.text;
            } else if (m.method === "session/request_permission") {
              write({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } });
            } else if (m.id !== undefined) {
              write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
            }
          }
        }
      } catch {}
      const tail = spawned.stderr().trim().split("\n").filter(Boolean).at(-1);
      failAll(new Error(`the agent's ACP server exited${tail ? `: ${tail.slice(-300)}` : ""}`));
    })();
    const call = (method: string, params: unknown) => new Promise<any>((ok, fail) => {
      const i = ++id;
      waiting.set(i, { ok, fail });
      try { write({ jsonrpc: "2.0", id: i, method, params }); }
      catch (err) { waiting.delete(i); fail(err instanceof Error ? err : new Error(String(err))); }
    });
    const limited = async <T>(p: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error("model timeout")), this.timeoutMs); })]);
      } finally { clearTimeout(timer); }
    };
    const request = async (method: string, params: unknown) => {
      try { return await limited(call(method, params)); }
      catch (err) { spawned.close(); throw err; }
    };

    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const s = await request("session/new", { cwd: BRAIN_DIR, mcpServers: [] });
    await request("session/set_mode", { sessionId: s.sessionId, modeId: "bypass" });
    let first = true;
    return {
      send: async (text: string) => {
        const prompt = first ? `${system}\n\n${text}` : text;
        first = false;
        agentText = "";
        const r = await request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] });
        if (r?.stopReason === "refusal") throw new Error("Devin refused the prompt");
        return agentText;
      },
      close: () => {
        try { (proc.stdin as import("bun").FileSink).end(); } catch {}
        spawned.close();
        void pump.catch(() => {});
      },
    };
  }
}

/** Chat shares the task runner's Devin account priority, cooldowns, and assisted login. */
export class DevinModel implements Model {
  private processes = new Map<string, DevinProcessModel>();
  constructor(private model = DEVIN_CHAT_MODEL, private timeoutMs = 45_000) {}
  private candidates() {
    const list = accounts(loadConfig(), "devin").filter(usable);
    const live = new Set(list.map((a) => `${a.name}:${a.auth ?? "default"}`));
    for (const [key, model] of this.processes) if (!live.has(key)) {
      model.shutdown();
      this.processes.delete(key);
    }
    return list;
  }
  private process(a: Account) {
    const key = `${a.name}:${a.auth ?? "default"}`;
    let model = this.processes.get(key);
    if (!model) {
      model = new DevinProcessModel(this.model, this.timeoutMs, a);
      this.processes.set(key, model);
    }
    return model;
  }
  warm(system: string) {
    const a = this.candidates()[0];
    if (a) this.process(a).warm(system);
  }
  async open(system: string) {
    const cfg = loadConfig();
    const models: Model[] = this.candidates().map((a) => ({ open: async (prompt: string) => {
      const session = await this.process(a).open(prompt);
      return {
        close: () => session.close(),
        send: async (text: string) => {
          try { return await session.send(text); }
          catch (error) {
            const kind = classify(String(error));
            if (kind) await reportFailure(a, kind, String(error), cfg);
            throw error;
          }
        },
      };
    } }));
    if (!models.length) throw new Error("No Devin account available");
    return new FallbackModel(models, undefined, (err) => classify(String(err)) !== null).open(system);
  }
}
