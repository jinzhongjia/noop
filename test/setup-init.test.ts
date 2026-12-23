import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineName } from "../src/machine";

test("primary initialization works on the current OS and survives reinitialization", () => {
  const root = mkdtempSync(join(tmpdir(), "noop-primary-"));
  try {
    const data = join(root, "data");
    const env = { ...process.env, NOOP_HOME: root, HUB_DATA: data, HUB_SYNC: "local", HUB_SYNC_FAKE: "" };
    for (const args of [["--primary"], []]) {
      const result = Bun.spawnSync([process.execPath, "src/cli.ts", "init", ...args], { env, cwd: join(import.meta.dir, "..") });
      expect(result.exitCode).toBe(0);
      // init names the primary with machineName() (LocalHostName on macOS); os.hostname() follows the network and can differ
      expect(readFileSync(join(data, "config.toml"), "utf8")).toContain(`primary = "${machineName()}"`);
      expect(existsSync(join(data, "tasks/inbox"))).toBe(true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
