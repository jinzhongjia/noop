import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test.skipIf(process.platform === "win32")("quickAsk injects this machine's Noop setup-token login via accountEnv", () => {
  const bin = mkdtempSync(join(tmpdir(), "noop-bin-"));
  const claude = join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh
cat >/dev/null
if [ "$CLAUDE_CODE_OAUTH_TOKEN" = "sk-ant-oat01-machine" ]; then
  printf '\`\`\`json\\n{"ok":true,"token":"machine"}\\n\`\`\`\\n'
else
  echo "Not logged in · Please run /login" >&2
  exit 1
fi
`);
  chmodSync(claude, 0o755);
  try {
    const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
      import assert from "node:assert/strict";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { quickAsk } from "./src/runner";
      import { HOME_DIR, P, ROOT } from "./src/core";
      mkdirSync(ROOT, { recursive: true });
      mkdirSync(P("journal"), { recursive: true });
      mkdirSync(HOME_DIR + "/accounts", { recursive: true });
      writeFileSync(HOME_DIR + "/accounts/state.json", JSON.stringify({ seq: 0, accounts: { "claude-default": { token: "sk-ant-oat01-machine" } } }));
      const cfg = { router: { cli: "claude" } };
      const res = await quickAsk("plan this", cfg, P("logs", "runs", "quick.log"));
      assert.deepEqual(res, { ok: true, token: "machine" });
    `], {
      cwd: resolve(import.meta.dir, ".."),
      env: { ...process.env, HOME: join(bin, "home"), PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}, 120_000); // Let the child reach its 90 s timeout: 20 s was too short under self-update load, and its kill is not reported as a timeout.

test.skipIf(process.platform === "win32")("ask (judge) falls back to another installed CLI when the configured CLI hits quota", () => {
  const bin = mkdtempSync(join(tmpdir(), "noop-bin-"));
  const codex = join(bin, "codex");
  const claude = join(bin, "claude");
  writeFileSync(codex, `#!/bin/sh
cat >/dev/null
echo "You've hit your usage limit. Try again later." >&2
exit 1
`);
  writeFileSync(claude, `#!/bin/sh
cat >/dev/null
printf '%s' "$*" > "$0.args"
printf '\`\`\`json\\n{"verdict":"hold","answer":"A","reason":"fallback claude ran"}\\n\`\`\`\\n'
`);
  chmodSync(codex, 0o755);
  chmodSync(claude, 0o755);
  try {
    const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
      import assert from "node:assert/strict";
      import { mkdirSync, readFileSync } from "node:fs";
      import { ask } from "./src/runner";
      import { P, ROOT } from "./src/core";
      mkdirSync(P("journal"), { recursive: true });
      const cfg = { judge: { cli: "codex", model: "gpt-custom-judge" } };
      const res = await ask("judge this", cfg, P("logs", "runs", "judge.log"));
      assert.equal(res?.verdict, "hold");
      assert.equal(res?.reason, "fallback claude ran");
      const args = readFileSync(${JSON.stringify(claude + ".args")}, "utf8");
      assert.match(args, /--model claude-opus-5-5/);
      assert.doesNotMatch(args, /gpt-custom-judge/);
    `], {
      cwd: resolve(import.meta.dir, ".."),
      env: { ...process.env, HOME: join(bin, "home"), PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}, 120_000); // Let the child reach its 90 s timeout: 20 s was too short under self-update load, and its kill is not reported as a timeout.
