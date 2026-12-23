import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usable } from "../src/accounts";
import { ChatBrainModel } from "../src/brain";
import { DEVIN_CHAT_MODEL, DevinProcessModel } from "../src/chat-devin";
import { HOME_DIR, P } from "../src/core";

const STATE = join(HOME_DIR, "accounts", "state.json");

function withState(data: unknown, fn: () => Promise<void> | void) {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify(data));
  const restore = () => {
    if (prev === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prev);
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
  } catch (e) {
    restore();
    throw e;
  }
}

const server = (log: string, mode: "ok" | "stall" | "quota" = "ok") => `
import { appendFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "", n = 0;
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
    else if (m.method === "session/set_mode") out({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/prompt") {
      n++;
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(m.params.prompt[0].text) + "\\n");
      if (${JSON.stringify(mode)} === "ok") {
        const text = JSON.stringify({ calls: [], reply: "answer " + n });
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(0, 9) } } } });
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(9) } } } });
        out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      } else if (${JSON.stringify(mode)} === "quota") {
        out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "out of ACUs for this cycle" } });
      }
    }
  }
});
`;

function fixture(mode: "ok" | "stall" | "quota" = "ok") {
  const dir = mkdtempSync(join(tmpdir(), "noop-chat-devin-"));
  const log = join(dir, "prompts.jsonl");
  const script = join(dir, "fake-acp.ts");
  writeFileSync(script, server(log, mode));
  return { dir, log, cmd: [process.execPath, script] };
}

test("the Devin chat model keeps one ACP conversation and leads only the first turn with the system prompt", async () => {
  const f = fixture("ok");
  const model = new DevinProcessModel(DEVIN_CHAT_MODEL, 5000, undefined, f.cmd);
  try {
    const conv = await model.open("SYSTEM RULES");
    expect(await conv.send("first turn")).toBe('{"calls":[],"reply":"answer 1"}');
    expect(await conv.send("second turn")).toBe('{"calls":[],"reply":"answer 2"}');
    conv.close();
    const prompts = readFileSync(f.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(prompts).toEqual(["SYSTEM RULES\n\nfirst turn", "second turn"]);
  } finally {
    model.shutdown();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("shutdown terminates the warm spare", async () => {
  const f = fixture("ok");
  const model = new DevinProcessModel("test-model", 1000, undefined, f.cmd);
  try {
    model.warm("SYSTEM RULES");
    const spare = (model as any).next;
    expect(spare?.proc.exitCode).toBe(null);
    model.shutdown();
    const exit = await Promise.race([spare.proc.exited, Bun.sleep(1500).then(() => { throw new Error("warm spare did not exit"); })]);
    expect(typeof exit).toBe("number");
  } finally {
    model.shutdown();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a stalled Devin prompt fails as a model timeout", async () => {
  const f = fixture("stall");
  const model = new DevinProcessModel("test-model", 1000, undefined, f.cmd);
  try {
    const conv = await model.open("SYSTEM RULES");
    (model as any).timeoutMs = 80;
    await expect(conv.send("first turn")).rejects.toThrow("model timeout");
    conv.close();
  } finally {
    model.shutdown();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("ChatBrainModel routes devin steps to DevinProcessModel, warms them, and cools down on quota errors", async () => {
  const okFix = fixture("ok");
  const quotaFix = fixture("quota");
  const acct = { cli: "devin", name: "dv-chat", dir: "/tmp/dv-chat" };
  try {
    await withState({ seq: 0, accounts: {} }, async () => {
      const chat = new ChatBrainModel({
        load: () => ({
          accounts: [acct],
          fallbacks: { chat: [{ cli: "devin", model: DEVIN_CHAT_MODEL }] },
        }),
        which: (c) => c === "devin",
        devin: (m, t, a) => new DevinProcessModel(m, t, a, okFix.cmd),
      });
      chat.warm("SYS");
      await Bun.sleep(50);
      const conv = await chat.open("SYS");
      expect(await conv.send("hello")).toBe('{"calls":[],"reply":"answer 1"}');
      conv.close();
      chat.shutdown();

      const failing = new ChatBrainModel({
        load: () => ({
          accounts: [acct],
          fallbacks: { chat: [{ cli: "devin", model: DEVIN_CHAT_MODEL }] },
        }),
        which: (c) => c === "devin",
        devin: (m, t, a) => new DevinProcessModel(m, t, a, quotaFix.cmd),
      });
      const conv2 = await failing.open("SYS");
      await expect(conv2.send("hello")).rejects.toThrow(/out of ACUs/);
      conv2.close();
      failing.shutdown();
      expect(usable(acct, DEVIN_CHAT_MODEL)).toBe(false);
    });
  } finally {
    rmSync(okFix.dir, { recursive: true, force: true });
    rmSync(quotaFix.dir, { recursive: true, force: true });
  }
});
