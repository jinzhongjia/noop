import { describe, expect, test } from "nsh/test";
import { updateLine, updateSummary } from "./hub";

describe("updateLine", () => {
  const at = "2026-12-02T08:00:00Z", now = Date.parse(at);
  const host = (update?: Record<string, unknown>) => ({ host: "box", ...(update ? { update } : {}) }) as never;

  test("shows each machine's own update progress", () => {
    expect(updateLine(host({ at, ts: at, state: "waiting", detail: "等 1 个任务" }), at, now)?.busy).toBe(true);
    expect(updateLine(host({ at, ts: at, state: "done", detail: "abc1234" }), at, now)?.text).toBe("Updated to abc1234");
    expect(updateLine(host(), at, now)?.busy).toBe(true);
    expect(updateLine(host(), at, now + 4 * 60_000)?.tone).toBe("bad");
  });

  test("summarises the fleet without a deploy step", () => {
    const s = { hosts: [host({ at, ts: at, state: "restarting" }), host({ at, ts: at, state: "done", detail: "abc1234" })], update: { at } } as never;
    expect(updateSummary(s, now)).toMatchObject({ busy: true });
    const deploying = updateLine(host({ at, ts: at, state: "deploying" }), at, now);
    expect(deploying?.text).not.toBe("Redeploying…");
  });
});
