import { describe, expect, test } from "bun:test";
import { answersFollowUp, backoffMinutes, CHECKPOINT_NOTE, isMergeCard, isNoChangeRoutine, mergeHeadline, mergesPr, sameWaitAgain, EVENT_FALLBACK_MIN, tooManyWakes, WAIT_REASONS, waitKind, waitMeta, waitReason } from "../src/waits";

test("CI wait_check backs off 2 → 3 → 5 → 10 → 20 minutes", () => {
  expect([0, 1, 2, 3, 4, 9].map(backoffMinutes)).toEqual([2, 3, 5, 10, 20, 20]);
});

test("human waits get no timed wake-up; CI waits do", () => {
  expect(waitKind({ waiting_on: "owner 手动 make publish" })).toBe("human");
  expect(waitKind({ waiting_on: "等你点合并 nsh #1022" })).toBe("human");
  expect(waitKind({ waiting_on: "CI run https://github.com/o/r/actions/runs/1" })).toBe("ci");
  expect(waitKind({ wait_kind: "ci", waiting_on: "owner" })).toBe("ci");
  const h = waitMeta({ wait_kind: "human", wait_minutes: 30 }, 0);
  expect(h.wake_at).toBeUndefined();
  const c = waitMeta({ waiting_on: "CI", wait_minutes: 500 }, 0);
  expect(c.wake_at).toBe(new Date(120 * 60_000).toISOString());
});

test("more than 6 wake-ups blocks the task", () => {
  expect(tooManyWakes(6)).toBe(false);
  expect(tooManyWakes(7)).toBe(true);
});

test("D: merge cards are recognised and lead with the PR link", () => {
  expect(isMergeCard({ question: "现在合并 omamail #457 吗？" })).toBe(true);
  expect(isMergeCard({ question: "Merge gpui-fast #101?" })).toBe(true);
  expect(isMergeCard({ question: "#1004 用哪种修法？" })).toBe(false);
  expect(isMergeCard({ question: "合并哪几项？", kind: "menu" })).toBe(false);
  expect(mergeHeadline("见 https://github.com/huacnlee/omamail/pull/457 head 7c0b2a0")).toBe("https://github.com/huacnlee/omamail/pull/457 需要你点合并");
});

test("D: an option that merges a PR is told from one that does not", () => {
  const pr = "https://github.com/o/r/pull/7";
  for (const o of [`A: 现在合并 ${pr} — x`, `A: 同意由我合并 ${pr} 并发布`, `A: 合并 [r#7](${pr})`, `A: Merge ${pr} now`, "A: 接受，等 CI 通过后合并 #2359", "A: 合并 https://github.com/native-shell/publisher/pull/21 并发布"]) expect(mergesPr(o)).toBe(true);
  for (const o of [`B: 先不合并 ${pr}`, `B: 不要合并 ${pr}`, `A: 把 main 合并进 ${pr}`, `A: 已合并 ${pr}`, `B: Do not merge ${pr}`, `A: Merge main into ${pr}`, "A: 合并两个设置项", "A: 关闭 #4505 — 修复 #4510 已合并"]) expect(mergesPr(o)).toBe(false);
});

test("routine runs without changes stay out of the owner channel", () => {
  expect(isNoChangeRoutine("routine:own-prs-ci", "本轮没有修改或推送。")).toBe(true);
  expect(isNoChangeRoutine("owner@chat", "本轮没有修改")).toBe(false);
  expect(isNoChangeRoutine("routine:slack-watch", "Slack：3 条消息，没有新的代答。\n需要老板处理：Alice 要 OTC 权限，周五前")).toBe(false);
  expect(isNoChangeRoutine("routine:slack-watch", "没有新的代答。**需要老板处理**: Alice 要权限")).toBe(false);
  expect(isNoChangeRoutine("routine:slack-watch", "Slack：没有新消息，不需要老板处理：都是通知")).toBe(true);
  expect(isNoChangeRoutine("routine:pr-review", "审了 nsh #981，发了评论")).toBe(false);
});

describe("event waits (T-10749)", () => {
  const now = Date.parse("2026-11-22T12:00:00Z");
  test("a wait on the next stable release is an event even when labelled ci", () => {
    expect(waitKind({ wait_kind: "ci", waiting_on: "等 NSH 下一个正式版（预计 11-25）" })).toBe("event");
    expect(waitKind({ wait_kind: "ci", waiting_on: "CI run https://github.com/o/r/actions/runs/1" })).toBe("ci");
  });
  test("event fallback is a day, or the expected date", () => {
    expect(waitMeta({ wait_kind: "event", waiting_on: "x" }, now).wake_at).toBe(new Date(now + EVENT_FALLBACK_MIN * 60_000).toISOString());
    expect(waitMeta({ wait_kind: "event", wait_until: "2026-11-25T00:00:00Z" }, now).wake_at).toBe("2026-11-25T00:00:00.000Z");
    expect(waitMeta({ wait_kind: "event", wait_until: "2027-06-01" }, now).minutes).toBe(EVENT_FALLBACK_MIN);
  });
  test("re-parking on the same thing after a wake is not news", () => {
    expect(sameWaitAgain({ resumed: "yes", waiting_on: "NSH v0.7.0" }, "NSH v0.7.0")).toBe(true);
    expect(sameWaitAgain({ resumed: "yes", waiting_on: "NSH v0.7.0" }, "CI of #12")).toBe(false);
    expect(sameWaitAgain({ waiting_on: "NSH v0.7.0" }, "NSH v0.7.0")).toBe(false);
  });
});

test("a run answers the owner's message until one run has reported back", () => {
  const run = (status: string, tail = "") => `\n\n## Run 2026-01-01T03:00:00Z · pc · claude\n**${status}** — text\n${tail}`;
  const asked = "\n\n## Owner follow-up 2026-01-01T04:00:00Z\n> where are the notes?\n";
  const spec = "Weekly release." + run("waiting", "\n**Waiting on:** CI (check again later)\n");
  expect(answersFollowUp(spec)).toBe(false); // a timer wake
  expect(answersFollowUp(spec + asked)).toBe(true);
  expect(answersFollowUp(spec + asked + run("waiting"))).toBe(false); // the next wake after the answer
  expect(answersFollowUp(spec + asked + run("done") + asked)).toBe(true); // asked again
  expect(answersFollowUp(spec + asked + "\n\n> Attempt 1 failed: x. Try a different approach.\n")).toBe(true); // a retry
  // runs without the result: a split into sub-tasks, a card, a checkpoint at the work limit
  expect(answersFollowUp(spec + asked + run("delegated") + "\n\n## Results from delegated subtasks\n### T-2\nok")).toBe(true);
  expect(answersFollowUp(spec + asked + run("needs_decision") + "\n\n## Decision D-1 (judge)\nA: **A**")).toBe(true);
  expect(answersFollowUp(spec + asked + run("waiting", `${CHECKPOINT_NOTE}\n\n**Waiting on:** build 12\n`))).toBe(true);
  expect(answersFollowUp(spec + asked + run("delegated") + run("done"))).toBe(false);
  // the words quoted in a request are not a message from the owner
  expect(answersFollowUp('The body ends with "## Owner follow-up <time>".')).toBe(false);
});

test("wait_reason keeps only the five reasons, and only time decides when the task wakes", () => {
  for (const r of WAIT_REASONS) expect(waitReason({ wait_reason: r })).toBe(r);
  expect(waitReason({ wait_reason: " Person " })).toBe("person");
  for (const bad of [undefined, "", "host", "person | ci", 3, {}]) expect(waitReason({ wait_reason: bad })).toBeUndefined();
  const wait = { wait_kind: "ci", waiting_on: "CI", wait_minutes: 20 };
  for (const r of WAIT_REASONS) if (r !== "time") expect(waitMeta({ ...wait, wait_reason: r }, 0)).toEqual(waitMeta(wait, 0));
});

// On 2026-12-31 six tasks that had only run out of their own time stood still for 73 hours together.
describe("a task that only ran out of its own time", () => {
  const now = Date.parse("2026-12-30T17:42:42Z");
  const inMinutes = (res: Record<string, unknown>, base?: string) =>
    (Date.parse(waitMeta({ wait_reason: "time", ...res }, now, base).wake_at ?? "") - now) / 60_000;
  test("resumes within minutes, whatever wait_kind or wait_minutes says", () => {
    for (const wait_kind of ["event", "human", "ci", undefined])
      expect(inMinutes({ wait_kind, wait_minutes: 120, waiting_on: "本次运行时间用完，没有外部条件，醒来后核对老板的回答" })).toBe(5);
  });
  test("resumes when its check was already true at parking, and that check is dropped", () => {
    for (const [code, wait_check] of [["0", "test $(date -u +%s) -ge 1798649400"], ["0", "true"], ["0", `test "$(gh pr view 8592 --json state -q .state)" = OPEN`], ["1", "pgrep -f T-1/size.sh"], ["1", "/usr/bin/pgrep -f T-1/size.sh"], ["1", "ps -p 123 >/dev/null"], ["1", "/bin/ps -p 123 >/dev/null"], ["1", "test ! -f /tmp/T-1/progress.md"], ["0", "! pgrep -f build.sh"]]) {
      const res = { wait_reason: "time", wait_kind: "event", wait_check };
      expect(waitMeta(res, now, `${code} ${wait_check}`)).toEqual({ kind: "ci", wake_at: new Date(now + 5 * 60_000).toISOString(), minutes: 5, resumes: true });
    }
  });
  test("is not woken early while something it started still runs", () => {
    for (const [code, wait_check] of [["1", "test -f /tmp/T-1/a.wasm"], ["8", "gh pr checks 322 -R o/r"], ["1", "! pgrep -f build.sh"], ["1", "grep -q END /tmp/log || ! pgrep -f build.sh"],
      ["0", "pgrep -f 'cargo test -p a|cargo test -p b' >/dev/null 2>&1"], ["0", "/usr/bin/pgrep -f build.sh"], ["0", "systemctl --user is-active T-1-build"], ["0", "ps -p 123 &>/dev/null"], ["0", "/bin/ps -p 123 >/dev/null"], ["0", "test ! -f /tmp/a.done"], ["0", "/usr/bin/test ! -f /tmp/a.done"], ["0", "! test -e /tmp/a.done"], ["0", "[ ! -e /tmp/a.done ]"],
      ["0", "bash -c 'ps -p 123 >/dev/null'"], ["0", "/bin/sh -c 'pgrep -f build.sh'"], ["0", "env ps -p 123"],
      ["0", "pgrep -x rustc >/dev/null || pgrep -x cargo >/dev/null"], ["0", "test ! -f a.done && pgrep -f count.sh"], ["0", "ps aux | grep -q '[b]uild.sh'"], ["1", "test -f /tmp/up-to-date/date.done"], [undefined, "sleep 99"]])
      for (const wait_kind of ["event", "human", "ci"]) {
        expect(inMinutes({ wait_kind, wait_check }, code && `${code} ${wait_check}`)).toBe(120);
        expect(waitMeta({ wait_reason: "time", wait_kind, wait_check }, now, code && `${code} ${wait_check}`)).not.toHaveProperty("resumes");
      }
  });
  test("waits for a set time: wait_until, or a check on a later date", () => {
    for (const wait_until of ["2026-12-30T18:00:00Z", "2027-01-03T00:00:00Z"]) for (const wait_kind of ["event", "human", "ci"])
      expect(waitMeta({ wait_reason: "time", wait_kind, wait_until, wait_check: "true" }, now, "0 true")).toMatchObject({ kind: "event", wake_at: new Date(wait_until).toISOString() });
    expect(inMinutes({ wait_kind: "event", wait_until: "2026-12-30T17:00:00Z" })).toBe(5); // already past
    expect(inMinutes({ wait_kind: "event", wait_until: "2027-03-01" })).toBe(30 * 24 * 60); // no further than a month
    const dated = "test $(date +%s) -ge 1799000000";
    expect(inMinutes({ wait_kind: "event", wait_check: dated }, `1 ${dated}`)).toBe(EVENT_FALLBACK_MIN);
  });
});
