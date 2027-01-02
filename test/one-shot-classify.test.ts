// A successful one-shot turn with a valid JSON answer is never reclassified because its text mentions quota/auth.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OneShotCliModel } from "../src/brain";
import { runOneShot } from "../src/runner";

test("OneShotCliModel accepts a valid turn even when its reply mentions rate limits", async () => {
  const model = new OneShotCliModel({
    cli: "codex",
    model: "gpt-6-luna",
    timeoutMs: 5000,
    account: { cli: "codex", name: "default", dir: "", default: true },
    cfg: {},
    run: async () => ({ out: '{"calls":[],"reply":"we hit a rate limit in the test"}', err: "", exitCode: 0, timedOut: false }),
  });
  const conv = await model.open("SYS");
  expect(await conv.send("hi")).toBe('{"calls":[],"reply":"we hit a rate limit in the test"}');
});

test("OneShotCliModel still reports a timeout as a timeout, not quota", async () => {
  const model = new OneShotCliModel({
    cli: "codex",
    model: "gpt-6-luna",
    timeoutMs: 5000,
    account: { cli: "codex", name: "default", dir: "", default: true },
    cfg: {},
    run: async () => ({ out: "", err: "usage limit", exitCode: -1, timedOut: true }),
  });
  const conv = await model.open("SYS");
  await expect(conv.send("hi")).rejects.toThrow("model timeout");
});

test("runOneShot passes --json to Codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-oneshot-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const argsFile = join(dir, "args.txt");
  const fake = join(bin, "codex");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\nprintf '%s' '{"calls":[],"reply":"ok"}'\n`);
  chmodSync(fake, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  try {
    const res = await runOneShot({
      cli: "codex", model: "gpt-6-luna", prompt: "hi", cfg: {}, account: { cli: "codex", name: "default", dir: "", default: true }, timeoutMs: 5000,
    });
    expect(res.out.trim()).toBe('{"calls":[],"reply":"ok"}');
    expect(readFileSync(argsFile, "utf8").split("\n")).toContain("--json");
  } finally {
    process.env.PATH = oldPath!;
    rmSync(dir, { recursive: true, force: true });
  }
});
