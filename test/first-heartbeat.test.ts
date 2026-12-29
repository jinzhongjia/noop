import { expect, test } from "bun:test";

test("the first push after the daemon starts carries the heartbeat, not just the journal line", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { existsSync, mkdirSync, readFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    mock.module("./src/core", () => ({ ...core, hostName: () => "worker", _pull: async () => true }));
    mkdirSync(core.P("journal"), { recursive: true });
    const { announceStart } = await import("./src/cli");
    let atPush = null;
    await announceStart({ fleet: { primary: "primary" } }, "awake: test", async () => {
      atPush = { beat: existsSync(core.P("fleet", "hosts", "worker.json")) };
    });
    assert.ok(atPush, "push ran");
    assert.equal(atPush.beat, true, "fleet/hosts/<host>.json exists when the first push happens");
    assert.equal(JSON.parse(readFileSync(core.P("fleet", "hosts", "worker.json"), "utf8")).host, "worker");
    console.log("ok");
    process.exit(0);
  `], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  expect(proc.stderr.toString() + proc.stdout.toString()).toContain("ok");
  expect(proc.exitCode).toBe(0);
});
