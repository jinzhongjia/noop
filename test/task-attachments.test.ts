import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localAttachments, withAttachments } from "../src/server";

// The owner's images are saved on the primary; a task that runs on another machine gets its own copy of each.
const KEY = "168a432f-82d7-436c-bdae-d68225413ac3";
const SHOT = "1798602886821-942c11a8-image.png", NOTES = "1798602886999-0c11a8ff-_____2026-12-12_113456.md";
const REMOTE = `/home/jason/.noop/attachments/${KEY}`;
let root = "", asked: string[] = [];
const served = async (p: string) => { asked.push(p); return new TextEncoder().encode(`bytes of ${p}`); };
const gone = async (p: string) => { asked.push(p); return null; };
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "noop-task-att-")); asked = []; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("another machine downloads each attachment once and reads its own path, wherever the text names it", async () => {
  const body = `${withAttachments("看图", [`${REMOTE}/${SHOT}`, `${REMOTE}/${NOTES}`])}\n\nThe screenshot is ${REMOTE}/${SHOT}. 截图:${REMOTE}/${SHOT}、说明在\`${REMOTE}/${NOTES}\`这里`;
  const out = await localAttachments(body, served, root);
  expect(asked.sort()).toEqual([`/media/${SHOT}`, `/media/${NOTES}`]);
  const shot = join(root, KEY, SHOT), notes = join(root, KEY, NOTES);
  expect(out).not.toContain("/home/jason");
  expect(out).toContain(`- ${shot}\n- ${notes}\n`);
  expect(out).toContain(`The screenshot is ${shot}. 截图:${shot}、说明在\`${notes}\`这里`);
  expect(readFileSync(shot, "utf8")).toBe(`bytes of /media/${SHOT}`);
});

test("on the primary, and on a machine that has the file, nothing is downloaded and the text stays as it is", async () => {
  mkdirSync(join(root, KEY), { recursive: true });
  writeFileSync(join(root, KEY, SHOT), "here");
  const body = withAttachments("look", [join(root, KEY, SHOT)]);
  expect(await localAttachments(body, gone, root)).toBe(body);
  // the same file named by the primary's path: this machine's copy is used, not fetched again
  expect(await localAttachments(`see ${REMOTE}/${SHOT}`, gone, root)).toBe(`see ${join(root, KEY, SHOT)}`);
  expect(asked).toEqual([]);
});

test("a download that fails is said in the text, and the others still arrive", async () => {
  const out = await localAttachments(withAttachments("look", [`${REMOTE}/${SHOT}`, `${REMOTE}/${NOTES}`]), (p) => (p.includes(SHOT) ? gone(p) : served(p)), root);
  expect(out).toContain(`- ${REMOTE}/${SHOT} (could not be downloaded to this machine`);
  expect(out).toContain(`- ${join(root, KEY, NOTES)}`);
  expect(await localAttachments(`see ${REMOTE}/${SHOT}`, async () => { throw new Error("offline"); }, root)).toContain("could not be downloaded");
  expect(readdirSync(join(root, KEY))).toEqual([NOTES]);
});

test("a path outside the attachments directory is left alone", async () => {
  const body = [
    "/home/jason/.ssh/id_ed25519", `/home/jason/shots/${KEY}/${SHOT}`, `/home/jason/.noop/data/reports/${SHOT}`,
    `${REMOTE}/../../noop.toml`, `/home/jason/.noop/attachments/../${SHOT}`, `${REMOTE}/${SHOT}/more`, REMOTE,
    `/home/jason/.noop/attachments/${SHOT}`, `https://example.com/.noop/attachments/${KEY}/${SHOT}`, `${REMOTE}/a..b.png`,
  ].join("\n");
  expect(await localAttachments(body, served, root)).toBe(body);
  expect(asked).toEqual([]);
  expect(existsSync(join(root, KEY))).toBe(false);
});

// The whole run on a worker, against a Worker that serves the media. The child process isolates the module mocks.
test("a task on a worker starts with local copies, its file keeps the primary's paths, and a cancel during the download stops it", async () => {
  const script = `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { existsSync, mkdirSync } from "node:fs";
    import { join } from "node:path";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    const runner = { ...await import("./src/runner") };
    const { P, readDoc, writeDoc } = core;
    for (const d of ["agents", "journal", "tasks/inbox", "tasks/active"]) mkdirSync(P(d), { recursive: true });
    mock.module("./src/core", () => ({ ...core, hostName: () => "worker" }));
    const account = { cli: "bun", name: "one", dir: P("account") };
    mock.module("./src/accounts", () => ({ ...accounts, pickAccount: () => account, taskAccount: () => account, failoverAccount: () => null,
      pendingLoginIds: () => new Set(), retryLogins: async () => {} }));
    mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 1, canRunHeavy: () => true, ensureDisk: async () => {} }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
    let prompt = "", onDownload = async () => {};
    mock.module("./src/runner", () => ({ ...runner, runAgent: async (_cli, p) => {
      prompt = p;
      return "\`\`\`json\\n" + JSON.stringify({ status: "done", summary: "ok" }) + "\\n\`\`\`";
    } }));
    const server = Bun.serve({ port: 0, fetch: async (req) => {
      if (new URL(req.url).pathname.startsWith("/media/")) await onDownload();
      return new URL(req.url).pathname === "/media/${SHOT}" && req.headers.get("authorization") === "Bearer s3cret-token"
        ? new Response("png") : new Response("no", { status: 404 });
    } });
    const { closeTask, tick } = await import("./src/cli");
    const { ATTACH_DIR } = await import("./src/server");
    const cfg = { fleet: { primary: "primary" }, clis: { bun: {} }, cloud: { url: "http://localhost:" + server.port }, server: { token: "s3cret-token" } };
    const body = "look\\n\\n- ${REMOTE}/${SHOT}\\n- ${REMOTE}/${NOTES}";
    const run = async (id) => {
      writeDoc(P("tasks", "inbox", id + ".md"), { id, title: "work", agent: "lead", cli: "bun", planned: "yes", created: core.now() }, body);
      await tick(cfg, false);
    };
    await run("T-9701");
    const here = join(ATTACH_DIR, "${KEY}", "${SHOT}");
    assert.ok(prompt.includes("- " + here + "\\n"), "the prompt lacks the local path");
    assert.ok(existsSync(here));
    assert.ok(prompt.includes("- ${REMOTE}/${NOTES} (could not be downloaded"), "the prompt hides the missing file");
    assert.ok(!prompt.includes("s3cret-token"));
    const saved = readDoc(P("tasks", "done", "T-9701.md")).body;
    assert.ok(saved.startsWith(body), "the task file lost the primary's paths");
    // the owner cancels while the files come down: the agent never starts
    prompt = "";
    onDownload = async () => { onDownload = async () => {}; await closeTask("worker", "T-9702"); };
    await run("T-9702");
    assert.equal(prompt, "", "a cancelled task ran");
    assert.ok(existsSync(P("tasks", "rejected", "T-9702.md")));
    process.exit(0);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, NOOP_HOME: join(root, "home"), HUB_DATA: join(root, "home", "data"), HUB_SYNC: "local" } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, out + err).toBe(0);
  expect(out + err).not.toContain("s3cret-token");
});
