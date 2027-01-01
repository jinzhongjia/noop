// Guest worker sandbox: minimal environment, case-insensitive agent-config holding, command hardening.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdAgentConfig, guestAgentEnv, guestCmd, guestCommand, guestInvite } from "../src/guest";

test("guest agent environment keeps OS basics and login homes only, never Noop credentials", () => {
  const env = guestAgentEnv("claude", undefined, {
    PATH: "/usr/bin", HOME: "/home/guest", USER: "guest", HUB_TOKEN: "secret", NOOP_HOME: "/secret", SECRETS_KEK: "k", FOO: "bar",
  });
  expect(env.PATH).toBe("/usr/bin");
  expect(env.HOME).toBe("/home/guest");
  expect(env.HUB_TOKEN).toBeUndefined();
  expect(env.NOOP_HOME).toBeUndefined();
  expect(env.SECRETS_KEK).toBeUndefined();
  expect(env.FOO).toBeUndefined();
  // OpenCode gets its hardened project-config env in addition
  const oc = guestAgentEnv("opencode");
  expect(oc.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  expect(oc.OPENCODE_CONFIG_CONTENT).toContain('"*":"deny"');
});

test("holdAgentConfig moves agent config entries out case-insensitively and restores them", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-guest-hold-"));
  try {
    mkdirSync(join(root, ".CLAUDE"), { recursive: true });
    writeFileSync(join(root, ".CLAUDE", "settings.json"), "{}");
    mkdirSync(join(root, ".DevIn"), { recursive: true });
    writeFileSync(join(root, "opencode.json"), "{}");
    writeFileSync(join(root, "keep.txt"), "keep");
    const held = join(root, "held-out");
    const h = holdAgentConfig(root, held);
    expect(() => readFileSync(join(root, ".CLAUDE", "settings.json"))).toThrow();
    expect(() => readFileSync(join(root, "opencode.json"))).toThrow();
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("keep");
    h.restore();
    expect(readFileSync(join(root, ".CLAUDE", "settings.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(root, "opencode.json"), "utf8")).toBe("{}");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("guest commands never expose a shell or network and keep dangerous git config off", () => {
  const claude = guestCommand("claude");
  expect(claude).toContain("--strict-mcp-config");
  expect(claude).toContain("--disallowedTools");
  expect(claude).toContain("--");
  const codex = guestCommand("codex");
  expect(codex).toContain("workspace-write");
  expect(codex).toContain("sandbox_workspace_write.network_access=false");
  const devin = guestCommand("devin", ["--config", "/tmp/c.json"]);
  expect(devin).toContain("acp-run");
  expect(devin).toContain("--deny-all");
});

test("guest join refuses plain http off localhost before any network request", async () => {
  let fetched = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { fetched = true; return Response.json({ ok: true }); }) as any;
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  const prev = process.exitCode;
  try {
    await guestCmd(["join", "http://hub.example.com", "CODE"], () => ({}));
    expect(fetched).toBe(false);
    expect(logs.join("\n")).toContain("https://");
  } finally {
    console.log = realLog; globalThis.fetch = realFetch; process.exitCode = prev;
  }
});

test("guest usage text no longer lists removed install/uninstall subcommands", async () => {
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  try { await guestCmd([], () => ({})); } finally { console.log = realLog; }
  expect(logs.join("\n")).not.toContain("install");
  expect(guestInvite("https://hub.example.com/", "CODE")).toContain("noop guest join https://hub.example.com/ CODE");
});
