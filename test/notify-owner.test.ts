// pollReplies fails closed when an owner user id is missing: arbitrary channel members must never answer cards.
// Runs in a fresh process because other test files mock ./src/notify for the shared test runner.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const notifyModule = resolve(import.meta.dir, "..", "src", "notify.ts");

function run(script: string) {
  const root = mkdtempSync(join(tmpdir(), "noop-notify-"));
  try {
    const p = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, NODE_ENV: "production", NOOP_HOME: join(root, "home"), HUB_DATA: join(root, "data"), HUB_SYNC: "local" },
      stdout: "pipe", stderr: "pipe", timeout: 20_000,
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("pollReplies ignores Slack and Discord without an owner user id", () => {
  const r = run(`
    import { pollReplies } from ${JSON.stringify(notifyModule)};
    let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({ messages: [{ text: "D-0001 A", user: "U1", ts: "1" }] }); };
    const logs = [];
    console.error = (...a) => logs.push(a.map(String).join(" "));
    const cfg = { notify: { slack_bot_token: "xoxb-1", slack_channel: "C1", discord_bot_token: "b", discord_channel: "D1" } };
    const replies = await pollReplies(cfg, new Set(["D-0001"]));
    if (replies.length !== 0 || calls !== 0) process.exit(2);
    const text = logs.join("\\n");
    if (!text.includes("slack_owner_user_id") || !text.includes("discord_owner_user_id")) process.exit(3);
  `);
  expect(r).toMatchObject({ code: 0 });
});

test("pollReplies only accepts the configured owner's replies and encodes the Slack channel id", () => {
  const r = run(`
    import { pollReplies } from ${JSON.stringify(notifyModule)};
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes("slack.com")) {
        return Response.json({ messages: [
          { text: "D-0001 A", user: "OWNER", ts: "1" },
          { text: "D-0001 B", user: "STRANGER", ts: "2" },
        ] });
      }
      return Response.json([{ content: "D-0001 C", author: { id: "OWNER", bot: false }, timestamp: "2026-01-01T00:00:00Z" }]);
    };
    const cfg = { notify: { slack_bot_token: "xoxb-1", slack_channel: "C&1", slack_owner_user_id: "OWNER", discord_bot_token: "b", discord_channel: "D1", discord_owner_user_id: "OWNER" } };
    const replies = await pollReplies(cfg, new Set(["D-0001"]));
    if (JSON.stringify(replies) !== JSON.stringify([{ id: "D-0001", answer: "C", source: "discord" }])) process.exit(2);
    if (!urls.some((u) => u.includes("channel=C%261"))) process.exit(3);
  `);
  expect(r).toMatchObject({ code: 0 });
});
