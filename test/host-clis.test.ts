import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pickAccount } from "../src/accounts";
import { HOME_DIR, hostAllowsCli, hostCaps, P } from "../src/core";
import { saveSettings } from "../src/server";

test("hostCaps hides a CLI switched off on this machine, and accounts never pick it", () => {
  const which = spyOn(Bun, "which").mockImplementation((c) => (c === "claude" || c === "codex" ? `/bin/${c}` : null));
  const oldHost = process.env.HUB_HOST;
  delete process.env.HUB_HOST;
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  writeFileSync(join(HOME_DIR, "accounts", "state.json"), JSON.stringify({ seq: 0, accounts: {} }));
  try {
    const cfg = { host: { name: "box" }, fleet: { host_clis: { box: ["claude"] } } } as any;
    expect(hostAllowsCli(cfg, "claude")).toBe(true);
    expect(hostAllowsCli(cfg, "codex")).toBe(false);
    const caps = hostCaps(cfg);
    expect(caps).toContain("cli:claude");
    expect(caps).not.toContain("cli:codex");
    expect(pickAccount(cfg, ["codex"])).toBeNull();
    expect(pickAccount(cfg, ["codex", "claude"])?.cli).toBe("claude");
    // absent = all installed
    expect(hostCaps({ host: { name: "box" } } as any)).toContain("cli:codex");
    // an explicit empty list disables every agent CLI on that machine
    expect(hostCaps({ host: { name: "box" }, fleet: { host_clis: { box: [] } } } as any)).not.toContain("cli:claude");
  } finally {
    which.mockRestore();
    if (oldHost === undefined) delete process.env.HUB_HOST; else process.env.HUB_HOST = oldHost;
  }
});

test("saveSettings accepts fleet.host_clis, validates host names and filters CLI values", async () => {
  mkdirSync(P("agents"), { recursive: true });
  const file = P("settings.json");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
  try {
    writeFileSync(file, "{}\n");
    await saveSettings({ fleet: { host_clis: { box: ["claude", "bogus", "codex", "claude"], "bad host": ["claude"], "": ["codex"], empty: [] } } });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.fleet).toEqual({ host_clis: { box: ["claude", "codex"], empty: [] } });
    await saveSettings({ fleet: { host_clis: { second: ["opencode"] } } });
    const merged = JSON.parse(readFileSync(file, "utf8"));
    expect(merged.fleet.host_clis).toEqual({ box: ["claude", "codex"], empty: [], second: ["opencode"] });
  } finally {
    if (prev !== null) writeFileSync(file, prev);
    else if (existsSync(file)) writeFileSync(file, "{}\n");
  }
});
