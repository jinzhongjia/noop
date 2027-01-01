// Daemon-side security hardening: path containment, argv scrubbing, env stripping, validation.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripHubEnv, validOwnerRepo } from "../src/core";
import { sharedSecrets } from "../src/security";
import { listDataFiles, readDataFile } from "../src/server";
import { taskTmpEnv, validTaskTmpId } from "../src/tasktmp";
import { scrubArgv } from "../src/cli";

test("owner/repo validation rejects traversal, leading dashes and oversized components", () => {
  expect(validOwnerRepo("acme/widget")).toBe(true);
  expect(validOwnerRepo("acme/widget.js")).toBe(true);
  expect(validOwnerRepo("-acme/widget")).toBe(false);
  expect(validOwnerRepo("acme/-widget")).toBe(false);
  expect(validOwnerRepo("acme/..")).toBe(false);
  expect(validOwnerRepo("acme/.")).toBe(false);
  expect(validOwnerRepo("acme/a/b")).toBe(false);
  expect(validOwnerRepo("acme/" + "a".repeat(101))).toBe(false);
  expect(validOwnerRepo("a".repeat(40) + "/x")).toBe(false);
});

test("stripHubEnv removes Noop credentials and secret material", () => {
  const out = stripHubEnv({ PATH: "/bin", HUB_TOKEN: "x", NOOP_HOME: "/h", SECRETS_KEK: "k", KEEP: "yes" });
  expect(out).toEqual({ PATH: "/bin", KEEP: "yes" });
});

test("task temp folders reject traversal task ids", () => {
  expect(validTaskTmpId("T-0001")).toBe(true);
  expect(validTaskTmpId("../escape")).toBe(false);
  expect(validTaskTmpId("a/b")).toBe(false);
  expect(taskTmpEnv("../../x", "linux", tmpdir())).toEqual({});
  expect(taskTmpEnv("T-0001", "linux", join(tmpdir(), "noop-tasktmp-test"))).toMatchObject({ TMPDIR: join(tmpdir(), "noop-tasktmp-test", "T-0001") });
});

test("crash argv scrubbing hides token, totp and guest join codes", () => {
  expect(scrubArgv(["--token", "secret", "status"])).toEqual(["--token", "[REDACTED]", "status"]);
  expect(scrubArgv(["--totp=123456", "2fa", "confirm"])).toEqual(["--totp=[REDACTED]", "2fa", "confirm"]);
  expect(scrubArgv(["guest", "join", "https://hub.example", "CODE1234"])).toEqual(["guest", "join", "[REDACTED]", "[REDACTED]"]);
  expect(scrubArgv(["notify", "hello"])).toEqual(["notify", "hello"]);
});

test("local data listing and reading refuse symlinks that escape the data root", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-data-root-"));
  const outside = mkdtempSync(join(tmpdir(), "noop-outside-"));
  try {
    mkdirSync(join(root, "memory"), { recursive: true });
    writeFileSync(join(root, "memory", "ok.md"), "ok");
    writeFileSync(join(outside, "secret.md"), "secret");
    symlinkSync(join(outside, "secret.md"), join(root, "memory", "escape.md"));
    const listed = listDataFiles("memory", root)!.map((f) => f.path);
    expect(listed).toContain("memory/ok.md");
    expect(listed).not.toContain("memory/escape.md");
    expect(readDataFile("memory/ok.md", root)?.content).toBe("ok");
    expect(readDataFile("memory/escape.md", root)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("shared config secret audit covers additional Slack, Discord and notify keys", () => {
  expect(sharedSecrets({
    slack: { app_token: "xapp-1", user_token: "xoxp-1" },
    discord: { bot_token: "bot" },
    notify: { ntfy_token: "n", slack_webhook: "https://w", discord_webhook: "https://d" },
  })).toEqual([
    "[notify] slack_webhook", "[notify] discord_webhook", "[notify] ntfy_token",
    "[slack] app_token", "[slack] user_token", "[discord] bot_token",
  ]);
});
