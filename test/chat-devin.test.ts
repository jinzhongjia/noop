import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevinProcessModel } from "../src/chat-devin";
import { DEVIN_CHAT_FALLBACKS, DEVIN_CHAT_MODEL, chatModelDefaults, parseChatModel } from "../src/core";

const server = (log: string, answer = true) => `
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
      if (${answer ? "true" : "false"}) {
        const text = JSON.stringify({ calls: [], reply: "answer " + n });
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(0, 9) } } } });
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(9) } } } });
        out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`;

function fixture(answer = true) {
  const dir = mkdtempSync(join(tmpdir(), "noop-chat-devin-"));
  const log = join(dir, "prompts.jsonl");
  const script = join(dir, "fake-acp.ts");
  writeFileSync(script, server(log, answer));
  return { dir, log, cmd: [process.execPath, script] };
}

test("chat defaults: Devin uses its free fast Flash models, Claude keeps Haiku/Sonnet", () => {
  expect(chatModelDefaults("devin")).toEqual({ model: DEVIN_CHAT_MODEL, fallbacks: DEVIN_CHAT_FALLBACKS });
  expect(chatModelDefaults("devin").model).toBe("swe-2-flash-medium");
  expect(chatModelDefaults("claude")).toEqual({ model: "claude-haiku-5-5", fallbacks: ["claude-sonnet-5-5"] });
  expect(parseChatModel("devin", "swe-2-flash-high")).toEqual({ cli: "devin", model: "swe-2-flash-high" });
  expect(parseChatModel("devin", "claude:claude-haiku-5-5")).toEqual({ cli: "claude", model: "claude-haiku-5-5" });
  expect(parseChatModel("devin", "codex:gpt-6-luna")).toEqual({ cli: "codex", model: "gpt-6-luna" });
});

test("the Devin chat model keeps one ACP conversation and leads only the first turn with the system prompt", async () => {
  const f = fixture();
  const model = new DevinProcessModel("test-model", 5000, undefined, f.cmd);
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
  const f = fixture();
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
  const f = fixture(false);
  const model = new DevinProcessModel("test-model", 1000, undefined, f.cmd);
  try {
    const conv = await model.open("SYSTEM RULES");
    (model as any).timeoutMs = 80; // only the prompt is on a tight budget; startup must not make the test flaky
    await expect(conv.send("first turn")).rejects.toThrow("model timeout");
    conv.close();
  } finally {
    model.shutdown();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
