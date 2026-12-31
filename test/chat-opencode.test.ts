import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ChatBrainModel } from "../src/brain";
import { OpenCodeWarmServer } from "../src/chat-opencode";
import { HOME_DIR } from "../src/core";
import { opencodeOneShotArgs, runOneShot } from "../src/runner";

const STATE = join(HOME_DIR, "accounts", "state.json");

async function withState<T>(data: unknown, fn: () => Promise<T> | T): Promise<T> {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  const prev = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify(data));
  const restore = () => {
    if (prev === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prev);
  };
  try {
    const out = await fn();
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

const coolingClaude = () => ({
  seq: 0,
  accounts: { "claude-default": { cooldown_until: new Date(Date.now() + 3600_000).toISOString(), last_error: "usage limit reached" } },
});

function fakeOpenCodeServer() {
  const dir = mkdtempSync(join(tmpdir(), "noop-opencode-server-"));
  const log = join(dir, "requests.jsonl");
  const script = join(dir, "server.ts");
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(log)};
const s = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    appendFileSync(log, JSON.stringify({ path: new URL(req.url).pathname, authorization: req.headers.get("authorization") }) + "\\n");
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  },
});
console.log(\`server listening on http://127.0.0.1:\${s.port}\`);
process.on("SIGTERM", () => { s.stop(true); process.exit(0); });
`);
  return { dir, log, script };
}

test("OpenCodeWarmServer returns a ready endpoint, prewarms /provider with the password, and shuts down", async () => {
  const f = fakeOpenCodeServer();
  const ws = new OpenCodeWarmServer({ command: [process.execPath, f.script], cwd: f.dir, startupTimeoutMs: 5000 });
  try {
    ws.warm();
    const ep = await ws.endpoint(5000);
    expect(ep).not.toBeNull();
    expect(ep!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(ep!.password.length).toBeGreaterThan(10);
    const deadline = Date.now() + 3000;
    let lines: { path: string; authorization: string | null }[] = [];
    while (Date.now() < deadline) {
      try {
        lines = readFileSync(f.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      } catch {}
      if (lines.some((l) => l.path === "/provider")) break;
      await Bun.sleep(20);
    }
    const hit = lines.find((l) => l.path === "/provider");
    expect(hit).toBeTruthy();
    expect(hit!.authorization).toBe("Basic " + btoa(`opencode:${ep!.password}`));
    const proc = (ws as any).current.proc as ReturnType<typeof Bun.spawn>;
    ws.shutdown();
    const exit = await Promise.race([proc.exited, Bun.sleep(3000).then(() => "timeout")]);
    expect(exit).not.toBe("timeout");
    expect(await ws.endpoint(10)).toBeNull();
  } finally {
    ws.shutdown();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("ChatBrainModel.warm skips a cooling claude step and warms the next usable opencode or devin step", async () => {
  await withState(coolingClaude(), async () => {
    const warmCalls: string[] = [];
    const opencode = { warm: () => { warmCalls.push("opencode"); }, endpoint: async () => null, shutdown: () => {} };
    const chat = new ChatBrainModel({
      load: () => ({ fallbacks: { chat: [{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "opencode", model: "" }] } }),
      which: (c) => c === "claude" || c === "opencode",
      opencodeServer: opencode,
    });
    chat.warm("SYS");
    expect(warmCalls).toEqual(["opencode"]);
    expect((chat as any).processes.size).toBe(0);
    chat.shutdown();

    const devinCalls: string[] = [];
    const devin = {
      warm: () => { devinCalls.push("devin"); },
      shutdown: () => {},
      open: async () => ({ send: async () => "", close: () => {} }),
    };
    const chat2 = new ChatBrainModel({
      load: () => ({ fallbacks: { chat: [{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "devin", model: "swe-2-flash-medium" }] } }),
      which: (c) => c === "claude" || c === "devin",
      devin: () => devin as any,
    });
    chat2.warm("SYS");
    expect(devinCalls).toEqual(["devin"]);
    chat2.shutdown();
  });
});

test("ChatBrainModel.open uses opencode when claude is cooling and passes its endpoint to the run function", async () => {
  await withState(coolingClaude(), async () => {
    const ep = { url: "http://127.0.0.1:4321", password: "secret" };
    let warmCalls = 0, endpointCalls = 0;
    const handle = {
      warm: () => { warmCalls++; },
      endpoint: async () => { endpointCalls++; return ep; },
      shutdown: () => {},
    };
    const runs: any[] = [];
    const chat = new ChatBrainModel({
      load: () => ({ fallbacks: { chat: [{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "opencode", model: "test-model" }] } }),
      which: (c) => c === "claude" || c === "opencode",
      opencodeServer: handle,
      run: async (o) => {
        runs.push(o);
        return { out: '{"calls":[],"reply":"from opencode"}', err: "", exitCode: 0, timedOut: false };
      },
    });
    const conv = await chat.open("SYS");
    expect(await conv.send("hello")).toBe('{"calls":[],"reply":"from opencode"}');
    conv.close();
    expect(endpointCalls).toBe(1);
    expect(warmCalls).toBeGreaterThanOrEqual(1);
    expect(runs.length).toBe(1);
    expect(runs[0].cli).toBe("opencode");
    expect(runs[0].model).toBe("test-model");
    expect(runs[0].opencodeServer).toEqual(ep);
    chat.shutdown();
  });
});

test("opencodeOneShotArgs uses --server with a server and --standalone without one", () => {
  const server = { url: "http://127.0.0.1:4321", password: "pw" };
  expect(opencodeOneShotArgs("m", server)).toEqual([
    "opencode", "run", "--server", server.url, "--archived", "--format", "json", "--agent", "plan", "-m", "m",
  ]);
  expect(opencodeOneShotArgs("m")).toEqual([
    "opencode", "run", "--standalone", "--archived", "--format", "json", "--agent", "plan", "-m", "m",
  ]);
  expect(opencodeOneShotArgs("", null)).toEqual([
    "opencode", "run", "--standalone", "--archived", "--format", "json", "--agent", "plan",
  ]);
});

test("runOneShot retries once with --standalone when the warm opencode server refuses connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-opencode-fallback-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "opencode");
  writeFileSync(bin, `#!${process.execPath}
import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ args, password: process.env.OPENCODE_SERVER_PASSWORD ?? null }) + "\\n");
if (args.includes("--server")) {
  process.stderr.write("fetch failed: connect ECONNREFUSED 127.0.0.1:1\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "text", part: { text: "fallback ok" } }) + "\\n");
`);
  chmodSync(bin, 0o755);
  const oldPath = process.env.PATH;
  const oldPassword = process.env.OPENCODE_SERVER_PASSWORD;
  process.env.PATH = `${dir}${delimiter}${oldPath ?? ""}`;
  delete process.env.OPENCODE_SERVER_PASSWORD;
  try {
    const result = await runOneShot({
      cli: "opencode",
      model: "m",
      prompt: "hello",
      cfg: { host: { background: true } },
      account: { cli: "opencode", name: "default", dir: "", default: true },
      timeoutMs: 5000,
      cwd: dir,
      opencodeServer: { url: "http://127.0.0.1:1", password: "secret" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.out).toBe("fallback ok");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls.length).toBe(2);
    expect(calls[0].args).toContain("--server");
    expect(calls[0].args).toContain("http://127.0.0.1:1");
    expect(calls[0].password).toBe("secret");
    expect(calls[1].args).toContain("--standalone");
    expect(calls[1].args).not.toContain("--server");
    expect(calls[1].password).toBeNull();
  } finally {
    process.env.PATH = oldPath;
    if (oldPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD;
    else process.env.OPENCODE_SERVER_PASSWORD = oldPassword;
    rmSync(dir, { recursive: true, force: true });
  }
});
