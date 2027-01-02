// A stale active copy of a task that is queued again must not be requeued over and over: each reap rewrote the inbox
// copy from the stale claim and reset its attempt/stall counters, so a task could retry forever.
// 2026-11-25: 69 "requeued (host … offline)" lines for three tasks, all on the host that was writing them.
import { afterAll, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { DATA, HOME_DIR, P, claim, collectNotes, readDoc, writeDoc } from "../src/core";
import { joinNotes, reapStale, wakeParents } from "../src/cli";
import * as sync from "../src/sync";

const H = 3_600_000;
const hoursAgo = (n: number) => new Date(Date.now() - n * H).toISOString();
const clean: string[] = [];
mkdirSync(P("journal"), { recursive: true }); // reapStale journals what it did
afterAll(() => { for (const f of clean) rmSync(f, { force: true }); });

test("a stale claim of a queued task is dropped, not requeued over the queue copy", () => {
  const id = "T-9401";
  const active = P("tasks", "active", `${id}.md`), inbox = P("tasks", "inbox", `${id}.md`);
  mkdirSync(P("tasks", "active"), { recursive: true });
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  clean.push(active, inbox);
  writeDoc(active, { id, title: "stale claim", claimed_by: "h1", started: hoursAgo(2) }, "body\n");
  writeDoc(inbox, { id, title: "queued again", attempt: "2", stalls: "1" }, "body\n");
  reapStale({} as never, "h1");
  expect(existsSync(active)).toBe(false); // the stale claim is gone
  const q = readDoc(inbox).meta;
  expect(q.attempt).toBe("2"); // the queue copy keeps its retry counters
  expect(q.stalls).toBe("1");
});

test("an own-host orphan with no queued copy is still requeued", () => {
  const id = "T-9402";
  const active = P("tasks", "active", `${id}.md`), inbox = P("tasks", "inbox", `${id}.md`);
  rmSync(inbox, { force: true });
  mkdirSync(P("tasks", "active"), { recursive: true });
  clean.push(active, inbox);
  writeDoc(active, { id, title: "orphan", claimed_by: "h1", started: hoursAgo(2) }, "body\n");
  reapStale({} as never, "h1");
  expect(existsSync(active)).toBe(false);
  expect(existsSync(inbox)).toBe(true);
});

test("another host's task is requeued only after that host has been silent for the grace, however old the task is", () => {
  const id = "T-9404";
  const active = P("tasks", "active", `${id}.md`), inbox = P("tasks", "inbox", `${id}.md`), beat = P("fleet", "hosts", "h2.json");
  mkdirSync(P("tasks", "active"), { recursive: true });
  mkdirSync(P("fleet", "hosts"), { recursive: true });
  clean.push(active, inbox, beat);
  const silentFor = (minutes: number) => writeFileSync(beat, JSON.stringify({ host: "h2", caps: [], seen: hoursAgo(minutes / 60) }));
  writeDoc(active, { id, title: "long run", claimed_by: "h2", started: hoursAgo(2) }, "body\n");
  silentFor(10); // past the 8-minute offline mark: one late heartbeat, not a dead host
  reapStale({} as never, "h1");
  expect(existsSync(active)).toBe(true);
  silentFor(25);
  reapStale({} as never, "h1");
  expect(existsSync(active)).toBe(false);
  expect(existsSync(inbox)).toBe(true);
});

test("a failed claim does not restore a stale active copy of a task that is queued again", async () => {
  sync.setSyncData(DATA, HOME_DIR);
  const t = await sync.fakeTransport(":memory:", "test"); // in memory: Windows cannot remove a database file still open
  sync.syncTiming.pullMinMs = 0; sync.syncTiming.lazyPushMs = 0;
  const id = "T-9403";
  const inbox = P("tasks", "inbox", `${id}.md`), active = P("tasks", "active", `${id}.md`);
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  clean.push(inbox, active);
  writeFileSync(inbox, `---\nid: ${id}\ntitle: x\n---\nbody\n`);
  sync.setTransport(t);
  try {
    // the first claim reaches the Worker, so the sync base remembers tasks/active/T-9403.md
    expect(await claim(inbox, "h1")).toBe(active);
    expect(existsSync(active)).toBe(true);
    // the run stalls and puts the task back, but that delete never reaches the Worker (offline at that moment)
    writeFileSync(inbox, `---\nid: ${id}\ntitle: x\nrequeued: ${hoursAgo(1)}\n---\nbody\n`);
    unlinkSync(active);
    sync.setTransport(async () => null); // offline: the next claim cannot be pushed
    expect(await claim(inbox, "h1")).toBeNull();
    expect(existsSync(active)).toBe(false); // the stale claim must not come back from the sync base
    expect(existsSync(inbox)).toBe(true); // the task stays queued
  } finally {
    sync.setTransport(null);
    sync.resetSyncState();
  }
});

// 2026-12-29: T-17778 finished at 10:01Z; at 10:02Z another agent appended a CI list to tasks/active/T-17778.md, which made a
// new file with no front matter. It was requeued as tasks/inbox/undefined.md, where nothing ever read it.
const note = "\n## CI snapshot\n- https://github.com/o/r/pull/1\n";
// Test files share one throwaway home and journal. Match the id as a whole token: supervisor.spec's T-9501-test
// contains T-9501 and ran before this file on hosts whose directory order puts supervisor first.
const journalLines = (id: string) => readdirSync(P("journal")).flatMap((f) => readFileSync(P("journal", f), "utf8").split("\n")).filter((l) => new RegExp(`(^|[^\\w-])${id}(?![\\w-])`).test(l));
const notesOf = (id: string) => existsSync(P("tasks", "notes")) ? readdirSync(P("tasks", "notes")).filter((f) => f.startsWith(id)) : [];
const at = (folder: string, id: string) => {
  mkdirSync(P("tasks", folder), { recursive: true });
  const f = P("tasks", folder, `${id}.md`);
  clean.push(f, P("tasks", folder, "undefined.md"));
  return f;
};
/** What the primary's tick does with the task folders. */
const pass = () => { collectNotes(); joinNotes("h1"); reapStale({} as never, "h1"); wakeParents("h1"); };

test("a note added to a task that has moved joins the task's real file and is journaled", () => {
  for (const [id, from, to, closed] of [["T-9201", "active", "done", true], ["T-9202", "active", "waiting", false], ["T-9203", "waiting", "inbox", false]] as const) {
    const stray = at(from, id), real = at(to, id);
    writeFileSync(stray, note);
    writeDoc(real, { id, title: "moved on", wait_kind: "human", finished: hoursAgo(1) }, "body\n");
    pass();
    expect(existsSync(stray)).toBe(false);
    expect(notesOf(id)).toHaveLength(1); // kept until a later pass still finds the note in the task's file
    writeDoc(real, { id, title: "moved on", wait_kind: "human" }, "changed elsewhere\n"); // the edit lost a sync race
    pass();
    pass();
    expect(notesOf(id)).toHaveLength(0);
    expect(readDoc(real).meta).toMatchObject({ id, title: "moved on" });
    expect(readDoc(real).body).toBe(`changed elsewhere\n${note}`);
    const lines = journalLines(id);
    expect(lines[0]).toContain("## CI snapshot");
    expect(/finished|已结束/.test(lines[1])).toBe(closed);
    expect(existsSync(P("tasks", "inbox", "undefined.md"))).toBe(false);
  }
});

test("a note for a running task waits until the run has ended", () => {
  const id = "T-9204", stray = at("inbox", id), active = at("active", id), done = at("done", id);
  writeFileSync(stray, note);
  writeDoc(active, { id, title: "running", claimed_by: "h1", started: new Date().toISOString() }, "body\n");
  pass();
  expect(readDoc(active).body).toBe("body\n");
  rmSync(active);
  writeDoc(done, { id, title: "running" }, "body\nresult\n");
  pass();
  expect(readDoc(done).body).toBe(`body\nresult\n${note}`);
  pass();
  expect(notesOf(id)).toHaveLength(0);
});

test("a file with no id and no known task is never requeued: it is kept as a note and journaled once", () => {
  const texts = { "T-9211": note, "T-9212": note, "T-9213": "---\nrequeued: x\n---\nhalf a card\n" }; // the last has front matter, but no id
  at("inbox", "T-9211");
  writeFileSync(at("active", "T-9211"), note);
  writeFileSync(at("waiting", "T-9212"), note);
  writeFileSync(at("active", "T-9213"), texts["T-9213"]);
  pass();
  pass();
  for (const [id, text] of Object.entries(texts)) {
    const kept = notesOf(id);
    expect(kept).toHaveLength(1);
    clean.push(P("tasks", "notes", kept[0]));
    expect(readFileSync(P("tasks", "notes", kept[0]), "utf8")).toBe(text);
    expect(journalLines(id)).toHaveLength(1);
  }
  expect(existsSync(P("tasks", "inbox", "undefined.md"))).toBe(false);
});

test("a file that is still empty or torn by a crash is neither requeued nor moved", () => {
  const empty = at("active", "T-9214"), torn = at("active", "T-9215");
  writeFileSync(empty, "");
  writeFileSync(torn, Buffer.alloc(600));
  pass();
  expect(existsSync(empty) && existsSync(torn)).toBe(true);
  expect(existsSync(P("tasks", "inbox", "undefined.md"))).toBe(false);
});

test.skipIf(process.platform === "win32")("text still being written when its file is set aside ends up in the note", () => {
  const id = "T-9216", fd = openSync(at("active", id), "a");
  writeSync(fd, "\n## CI snapshot\n");
  collectNotes();
  writeSync(fd, "- https://github.com/o/r/pull/1\n");
  closeSync(fd);
  const [kept] = notesOf(id);
  clean.push(P("tasks", "notes", kept));
  expect(readFileSync(P("tasks", "notes", kept), "utf8")).toBe(note);
});

test("claiming a task keeps a note written to its place in active", async () => {
  const id = "T-9217", inbox = at("inbox", id), active = at("active", id);
  writeDoc(inbox, { id, title: "queued" }, "body\n");
  writeFileSync(active, note);
  sync.setTransport(null);
  expect(await claim(inbox, "h1")).toBe(active);
  expect(readDoc(active).body).toBe("body\n");
  const [kept] = notesOf(id);
  clean.push(P("tasks", "notes", kept));
  expect(readFileSync(P("tasks", "notes", kept), "utf8")).toBe(note);
});
