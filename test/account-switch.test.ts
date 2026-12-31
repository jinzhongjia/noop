import { expect, test } from "bun:test";
import { resetTime, statedReset } from "../src/accounts";

/** [month, day, hour, minute] of a time on Singapore's clock, whatever zone runs the test. */
const sg = (d: Date) => { const w = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Singapore" })); return [w.getMonth(), w.getDate(), w.getHours(), w.getMinutes()]; };

test("a weekly limit's dated reset is honoured, not a 1h cooldown", () => {
  const now = new Date("2026-11-30T10:35:00+08:00");
  const d = resetTime("You've hit your weekly limit · resets Dec 1, 4pm (Asia/Singapore)", now);
  expect(sg(d)).toEqual([11, 1, 16, 2]);
});

test("the gateway's daily budget waits until midnight, not 1h", () => {
  const now = new Date(2026, 11, 7, 15, 49);
  const d = resetTime("API Error: Request rejected (429) · 今日 Claude 模型的用量已达上限 $600（分组 vip），明天 0 点恢复 (request id: 2026120707)", now);
  expect([d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([11, 8, 0, 2]);
  const today = resetTime("用量已达上限，今天 18 点 30 分恢复", now);
  expect([d.getDate(), today.getDate(), today.getHours(), today.getMinutes()]).toEqual([8, 7, 18, 32]);
});

test("the 5-hour limit's reset without 'at' is honoured, not a 1h cooldown", () => {
  const now = new Date("2026-12-08T15:35:00+08:00");
  const d = resetTime("You've hit your 5-hour limit · resets 7:20pm (Asia/Singapore)", now);
  expect(sg(d)).toEqual([11, 8, 19, 22]);
  const late = resetTime("You've hit your 5-hour limit · resets 1am (Asia/Singapore)", now);
  expect(sg(late)).toEqual([11, 9, 1, 2]);
  // the named zone wins over this machine's: 7:20pm in Tokyo is 6:20pm in Singapore
  expect(sg(resetTime("resets 7:20pm (Asia/Tokyo)", now))).toEqual([11, 8, 18, 22]);
  // a reset that has just gone is "now", not tomorrow
  const gone = resetTime("You've hit your 5-hour limit · resets 3:30pm (Asia/Singapore)", now);
  expect(gone.getTime() - now.getTime()).toBe(2 * 60_000);
  // earlier log lines are not reset hints
  expect(sg(resetTime("tests passed in 812ms\nYou've hit your 5-hour limit · resets 7:20pm (Asia/Singapore)", now))).toEqual([11, 8, 19, 22]);
  const at = resetTime("Usage limit reached, resets at 18:00", new Date(2026, 11, 8, 15, 35));
  expect([at.getDate(), at.getHours(), at.getMinutes()]).toEqual([8, 18, 2]);
  // a message with no time gets the 1h guess, and a bare number is not taken for an hour
  expect(statedReset("You've hit your 5-hour limit", now)).toBeNull();
  expect(statedReset("usage limit, retries 3", now)).toBeNull();
});

test("Codex's dated reset is honoured, not a 1h cooldown", () => {
  // Codex out for two days was retried, and its owner told "back in an hour", after every task (2026-12-08)
  const now = new Date(2026, 11, 9, 3, 30);
  const d = resetTime("You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Dec 10th, 2026 3:38 PM.", now);
  expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 11, 10, 15, 40]);
  // the named year carries across New Year
  const ny = resetTime("try again at Jan 2nd, 2027 9:05 AM.", new Date(2026, 11, 30, 22, 0));
  expect([ny.getFullYear(), ny.getMonth(), ny.getDate(), ny.getHours(), ny.getMinutes()]).toEqual([2027, 0, 2, 9, 7]);
  // a same-day reset reads as before
  const same = resetTime("try again at 3:38 PM.", now);
  expect([same.getDate(), same.getHours(), same.getMinutes()]).toEqual([9, 15, 40]);
});

test("a short reset hint still works", () => {
  const d = resetTime("try again in 2h 13m");
  expect(d.getTime() - Date.now()).toBeGreaterThan(2 * 3600_000);
});
