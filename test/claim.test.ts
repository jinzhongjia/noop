// A claim whose push fails must not lose the task. core.claim reverts to the last synced state, and a task queued on
// this host (requeued when its card was answered, reopened, woken) that was not pushed yet has no synced copy.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA, HOME_DIR, P, claim } from "../src/core";
import * as sync from "../src/sync";

test("a claim that cannot be pushed puts back a task that was never pushed", async () => {
  sync.setSyncData(DATA, HOME_DIR);
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  const src = P("tasks", "inbox", "T-9301.md");
  writeFileSync(src, "---\nid: T-9301\ntitle: requeued after its card was answered\n---\nbody\n");
  sync.setTransport(async () => null); // the push fails (offline here; a lost race on another path does the same)
  try { expect(await claim(src, "h1")).toBeNull(); } finally { sync.setTransport(null); }
  expect(existsSync(src)).toBe(true);
  expect(existsSync(P("tasks", "active", "T-9301.md"))).toBe(false);
});

test("a claim lost to a host that already moved the task on starts nothing and queues nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claim-race-"));
  sync.setSyncData(DATA, HOME_DIR);
  sync.resetSyncState();
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  const src = P("tasks", "inbox", "T-9302.md"), text = "---\nid: T-9302\ntitle: answered card\n---\nbody\n";
  const t = await sync.fakeTransport(join(dir, "worker.sqlite"), "winner");
  sync.setTransport(t);
  try {
    writeFileSync(src, text);
    expect(await sync.commitPush("queue", { force: true })).toBe(true);
    // the other host, one request at a time: claim, then park
    const version = async (p: string) => ((await t("/api/files/changes?since=0"))!.json.files as { path: string; version: number }[]).find((f) => f.path === p)!.version;
    const commit = async (changes: object[]) => expect((await t("/api/files/commit", { method: "POST", body: { msg: "winner", changes } }))!.status).toBe(200);
    const content = Buffer.from(text.replace("id: T-9302", "id: T-9302\nclaimed_by: h2")).toString("base64");
    await commit([{ path: "tasks/inbox/T-9302.md", base_version: await version("tasks/inbox/T-9302.md"), deleted: true }, { path: "tasks/active/T-9302.md", base_version: 0, content }]);
    await commit([{ path: "tasks/active/T-9302.md", base_version: await version("tasks/active/T-9302.md"), deleted: true }, { path: "tasks/waiting/T-9302.md", base_version: 0, content }]);

    expect(await claim(src, "h1")).toBeNull();
    expect(existsSync(P("tasks", "active", "T-9302.md"))).toBe(false);
    expect(existsSync(src)).toBe(false);
    expect(readFileSync(P("tasks", "waiting", "T-9302.md"), "utf8")).toContain("claimed_by: h2");
  } finally {
    sync.setTransport(null);
    rmSync(P("tasks", "waiting", "T-9302.md"), { force: true });
    sync.resetSyncState(); // the fake Worker is gone: the next file starts from none
    try { rmSync(dir, { recursive: true, force: true }); } catch {} // Windows keeps the open worker.sqlite locked
  }
});

test("a host that pushed without pulling (rev 0, v >= 1) rebases cleanly against a replaced empty Worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claim-rebase-rev0-"));
  sync.setSyncData(DATA, HOME_DIR);
  sync.resetSyncState();
  mkdirSync(P("tasks", "inbox"), { recursive: true });
  const src = P("tasks", "inbox", "T-9303.md");
  const w1 = await sync.fakeTransport(join(dir, "w1.sqlite"), "h1");
  const w2 = await sync.fakeTransport(join(dir, "w2.sqlite"), "h1");
  try {
    sync.setTransport(w1);
    writeFileSync(src, "---\nid: T-9303\ntitle: first\n---\nbody\n");
    expect(await sync.commitPush("push without pull", { force: true })).toBe(true);
    expect(sync.currentRev()).toBe(0);
    // Simulate a replaced empty Worker (head === 0) while local state still holds T-9303 at version 1.
    sync.setTransport(w2);
    writeFileSync(src, "---\nid: T-9303\ntitle: second\n---\nbody\n");
    expect(await sync.commitPush("push after worker replacement", { force: true })).toBe(true);
  } finally {
    sync.setTransport(null);
    rmSync(src, { force: true });
    sync.resetSyncState();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
