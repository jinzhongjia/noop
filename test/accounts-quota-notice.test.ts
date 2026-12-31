// A Codex weekly wall told the owner "back around 15:40" for a reset two days out (2026-12-08): the notice names the day.
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportFailure, type Account } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";
import * as notifications from "../src/notify";

test("a quota notice for a reset on another day names that day", async () => {
  mkdirSync(P("journal"), { recursive: true });
  const notify = spyOn(notifications, "notify").mockResolvedValue([]);
  try {
    const a: Account = { cli: "codex", name: "default", dir: "", default: true };
    const reset = new Date(Date.now() + 2 * 86_400_000);
    const h = reset.getHours();
    const at = `${reset.toLocaleString("en-US", { month: "short" })} ${reset.getDate()}th, ${reset.getFullYear()} ${h % 12 || 12}:05 ${h < 12 ? "AM" : "PM"}`;
    await reportFailure(a, "quota", `You've hit your usage limit. Upgrade to Pro or try again at ${at}.`, {} as any);
    const text = String(notify.mock.calls.at(-1)?.[0]);
    const days = ["en-US", "zh-CN"].map((loc) => reset.toLocaleDateString(loc, { month: "short", day: "numeric" }));
    expect(days.some((d) => text.includes(d))).toBe(true);
  } finally {
    notify.mockRestore();
  }
});

test("the quota notice describes a cooldown and conditional fallback", async () => {
  mkdirSync(P("journal"), { recursive: true });
  const notify = spyOn(notifications, "notify").mockResolvedValue([]);
  const which = spyOn(Bun, "which").mockImplementation((cli) => cli === "claude" ? "/test/bin/claude" : null);
  try {
    const codex: Account = { cli: "codex", name: "default", dir: "", default: true };
    const cfg = { clis: { preference: ["codex", "claude"], agents: { "chief-of-staff": ["codex"] } } };
    const home = mkdtempSync(join(tmpdir(), "noop-home-"));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
    writeFileSync(join(HOME_DIR, "accounts", "state.json"), JSON.stringify({ seq: 0, accounts: {} }));
    try {
      await reportFailure(codex, "quota", "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.", cfg);
      const text = String(notify.mock.calls.at(-1)?.[0]);
      expect(text).toMatch(/(?:on cooldown until |账号冷却至 ).*\d{2}:\d{2}/);
      expect(text).toMatch(/can use claude where the member's CLI settings allow it|其他可用选项为 claude，任务仍按角色配置分配/);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    }
  } finally {
    which.mockRestore();
    notify.mockRestore();
  }
});
