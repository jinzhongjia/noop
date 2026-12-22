// Learn digest from OpenCode v2's SQLite sessions: the owner's words only, incrementally.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paseoSubagentSessions, readOpencode } from "../src/sessions";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const OLD = NOW - 3600_000;

/** The columns of opencode 2.5's tables that the reader uses. */
function fakeDb() {
  const file = join(mkdtempSync(join(tmpdir(), "noop-oc-learn-")), "opencode.db");
  const d = new Database(file);
  d.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, time_updated INTEGER NOT NULL)");
  d.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)");
  d.run("CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)");
  let seq = 0;
  const session = (id: string, dir: string, updated = OLD, parent: string | null = null) =>
    d.run("INSERT INTO session_v2 VALUES (?, ?, ?, ?)", [id, parent, dir, updated]);
  const user = (sid: string, text: string, at = OLD - 1000) =>
    d.run("INSERT INTO session_message VALUES (?, ?, 'user', ?, ?, ?)", [`msg_${++seq}`, sid, seq, at, JSON.stringify({ time: { created: at }, text })]);
  const assistant = (sid: string, text: string, at = OLD - 1000) => {
    const id = `msg_${++seq}`;
    d.run("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, '{}')", [id, sid, seq, at]);
    d.run("INSERT INTO session_part VALUES (?, ?, 0, 'reasoning', ?)", [id, sid, JSON.stringify({ type: "reasoning", text: "thinking" })]);
    d.run("INSERT INTO session_part VALUES (?, ?, 1, 'text', ?)", [id, sid, JSON.stringify({ type: "text", text })]);
  };
  return { file, d, session, user, assistant };
}

test("readOpencode keeps the owner's words with the previous answer, and drops fleet runs, subagents and live sessions", () => {
  const { file, d, session, user, assistant } = fakeDb();
  session("ses_owner", "/Users/me/work/shop");
  user("ses_owner", "make the checkout button bigger");
  assistant("ses_owner", "Done: the button is 48px now.");
  user("ses_owner", "不对，太大了，回到 40px");
  user("ses_owner", '<paseo-system version="1" kind="agent-message">from another agent</paseo-system>');
  session("ses_fleet", "/Users/me/.noop/work/x");
  user("ses_fleet", "You are **Kai**, a permanent member of the owner's team");
  user("ses_fleet", "later text in a fleet run");
  session("ses_child", "/Users/me/work/shop", OLD, "ses_owner");
  user("ses_child", "subagent prompt");
  session("ses_live", "/Users/me/work/shop", NOW - 60_000);
  user("ses_live", "still typing", NOW - 60_000);
  session("ses_paseo", "/Users/me/work/shop");
  user("ses_paseo", "a prompt the lead agent wrote");
  d.close();

  const got = readOpencode(file, () => 0, NOW, new Set(["ses_paseo"]));
  const owner = got.find((s) => s.id === "ses_owner")!;
  expect(owner.updated).toBe(OLD);
  expect(owner.turns.map((t) => t.text)).toEqual(["make the checkout button bigger", "不对，太大了，回到 40px"]);
  expect(owner.turns[1]).toMatchObject({ project: "shop", tool: "opencode", prev: "Done: the button is 48px now." });
  expect(owner.turns[0]!.ts).toBe(new Date(OLD - 1000).toISOString());
  expect(got.find((s) => s.id === "ses_fleet")!.turns).toEqual([]);
  expect(got.find((s) => s.id === "ses_paseo")!.turns).toEqual([]); // still returned, so its stamp is saved
  expect(got.some((s) => s.id === "ses_child" || s.id === "ses_live")).toBe(false);
});

test("readOpencode reads only what changed since the stored stamp", () => {
  const { file, d, session, user } = fakeDb();
  session("ses_a", "/w/a", OLD);
  user("ses_a", "first ask", OLD - 5000);
  user("ses_a", "second ask", OLD - 1000);
  d.close();
  expect(readOpencode(file, () => OLD, NOW)).toEqual([]); // unchanged session: not even read
  const again = readOpencode(file, () => OLD - 3000, NOW);
  expect(again[0]!.turns.map((t) => t.text)).toEqual(["second ask"]);
});

test("readOpencode: a missing or foreign database is skipped, not fatal", () => {
  expect(readOpencode("/nonexistent/opencode.db", () => 0, NOW)).toEqual([]);
  const file = join(mkdtempSync(join(tmpdir(), "noop-oc-learn-")), "opencode.db");
  new Database(file).run("CREATE TABLE other (x TEXT)");
  expect(readOpencode(file, () => 0, NOW)).toEqual([]);
});

test("paseoSubagentSessions lists the sessions another agent started", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-paseo-agents-"));
  mkdirSync(join(dir, "ws"));
  writeFileSync(join(dir, "ws", "child.json"), JSON.stringify({ labels: { "paseo.parent-agent-id": "lead" }, persistence: { sessionId: "ses_child" } }));
  writeFileSync(join(dir, "ws", "owner.json"), JSON.stringify({ labels: {}, persistence: { sessionId: "ses_owner" } }));
  writeFileSync(join(dir, "ws", "broken.json"), "{");
  expect([...paseoSubagentSessions(dir)]).toEqual(["ses_child"]);
  expect(paseoSubagentSessions(join(dir, "missing")).size).toBe(0);
});
