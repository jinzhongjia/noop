// Optional smoke test for a compiled daemon executable: runs only when NOOP_BINARY points at one.
// It copies the binary outside the repository and uses a throwaway NOOP_HOME, never the real ~/.noop.
import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binary = process.env.NOOP_BINARY;

function run(bin: string, env: Record<string, string>, args: string[], stdin?: string) {
  return Bun.spawnSync([bin, ...args], { cwd: env.TMP, env, stdin: stdin === undefined ? undefined : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
}

test.skipIf(!binary || !existsSync(binary))("a compiled daemon runs standalone: version, init --primary, help, hidden hooks", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-daemon-smoke-"));
  try {
    // outside the repository so it cannot fall back to the source tree
    const dir = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(join(root, "data"), { recursive: true });
    const exe = join(dir, process.platform === "win32" ? "noop.exe" : "noop");
    copyFileSync(binary!, exe);
    if (process.platform !== "win32") chmodSync(exe, 0o755);
    const env = { ...process.env, NOOP_HOME: join(root, "home"), HUB_DATA: join(root, "data"), HUB_SYNC: "local", HOME: join(root, "home"), TMP: root } as Record<string, string>;

    const version = run(exe, env, ["--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString()).toMatch(/^noop \S+ \(/);
    const versionCmd = run(exe, env, ["version"]);
    expect(versionCmd.exitCode).toBe(0);
    expect(versionCmd.stdout.toString()).toBe(version.stdout.toString());

    const init = run(exe, env, ["init", "--primary"]);
    expect(init.exitCode).toBe(0);
    expect(existsSync(join(root, "data", "config.toml"))).toBe(true);
    expect(existsSync(join(root, "data", "agents", "lead", "profile.md"))).toBe(true);
    expect(existsSync(join(root, "data", "policies", "review.md"))).toBe(true);
    expect(existsSync(join(root, "data", "memory", "principles.md"))).toBe(true);

    const help = run(exe, env, ["help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("Noop — your own AI team");

    // hidden hook subcommands dispatch to the embedded modules
    const gate = run(exe, env, ["devin-gate", "none"], "{}");
    expect(gate.exitCode).toBe(2);
    expect(gate.stderr.toString()).toContain("Blocked by Noop gate this run answers without tools");
    const agy = run(exe, env, ["devin-gate", "agy-guest", root], "not json");
    expect(agy.exitCode).toBe(0);
    expect(JSON.parse(agy.stdout.toString()).decision).toBe("deny");
    const acp = run(exe, env, ["acp-run", "--deny-all"], "hi");
    expect(acp.exitCode).toBe(1);
    expect(acp.stdout.toString()).toContain("no agent command given");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
