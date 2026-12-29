// noop init against a fake Worker: login binds a device key, migrates unbound/root tokens, --primary logs in (no HUB_TOKEN on disk).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
const core = await import("../src/core");
const sync = await import("../src/sync");
const { init } = await import("../src/setup");
const { keyFilePath, loadKey } = await import("../src/dpop");
if (!process.env.NOOP_HOME || !core.DATA.startsWith(require("node:os").tmpdir())) throw new Error("refusing to run outside the isolated test home");

let oldWorker = false, joins: any[] = [], statuses: { auth: string | null; dpop: string | null }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const j = async () => (await req.json().catch(() => ({}))) as any;
    if (u.pathname === "/api/auth/start") return Response.json({ ok: true });
    if (u.pathname === "/api/auth/verify") return Response.json({ session: "sess-1" });
    if (u.pathname === "/api/host/join") { joins.push({ body: await j(), auth: req.headers.get("authorization") }); return Response.json({ token: "m_" + "ab".repeat(32), ...(oldWorker ? {} : { bound: true }) }); }
    if (u.pathname === "/api/status") { statuses.push({ auth: req.headers.get("authorization"), dpop: req.headers.get("dpop") }); return Response.json({ ok: true }); }
    return new Response("{}", { status: 404 });
  },
});
const URL_ = `http://localhost:${server.port}`;
const realPrompt = globalThis.prompt;
let confirm = "y", asked: string[] = [];
const answer = (q: string) => { asked.push(q); return /email:/.test(q) ? "me@example.com" : /code from the email/.test(q) ? "123456" : /authenticator/.test(q) ? "654321" : /\[y\/N\]/.test(q) ? confirm : ""; };
let errs: string[] = [];
const realErr = console.error, realLog = console.log;
beforeEach(() => {
  joins = []; statuses = []; errs = [];
  for (const f of [sync.hubTomlPath(), keyFilePath(), core.P("config.toml")]) rmSync(f, { force: true });
  oldWorker = false; confirm = "y"; asked = [];
  (globalThis as any).prompt = answer;
  console.error = (...a: any[]) => { errs.push(a.join(" ")); };
  console.log = () => {};
  process.exitCode = 0;
});
afterAll(() => { process.exitCode = 0; server.stop(true); (globalThis as any).prompt = realPrompt; console.error = realErr; console.log = realLog; rmSync(core.DATA, { recursive: true, force: true }); });
const toml = () => sync.readHubToml();

test("a worker login sends the public key, binds the token and proves possession", async () => {
  await init({ worker: URL_, interactive: true });
  expect(process.exitCode).toBe(0);
  expect(joins).toHaveLength(1);
  expect(joins[0].auth).toBe("Bearer sess-1");
  expect(joins[0].body.jwk).toMatchObject({ kty: "EC", crv: "P-256" });
  expect(joins[0].body.jwk.d).toBeUndefined(); // never the private half
  const key = loadKey()!;
  expect(toml().server.token).toBe("m_" + "ab".repeat(32));
  expect(toml().server.jkt).toBe(key.jkt);
  if (process.platform !== "win32") expect(statSync(keyFilePath()).mode & 0o777).toBe(0o600);
  expect(statuses.at(-1)!.dpop).toBeTruthy();
  expect(readFileSync(sync.hubTomlPath(), "utf8")).not.toContain(JSON.stringify(key.jwk.d).slice(1, -1)); // key stays out of noop.toml
});

test("an unbound m_ token is replaced by a login, no hand-editing", async () => {
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "m_old"\n`);
  await init({ interactive: true });
  expect(joins).toHaveLength(1);
  expect(toml().server.token).toBe("m_" + "ab".repeat(32));
  expect(toml().server.jkt).toBe(loadKey()!.jkt);
  expect(errs.join("\n")).toContain("not bound to a device key");
});

test("a saved root key is removed by the login", async () => {
  const root = "r".repeat(48);
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "${root}"\n`);
  await init({ interactive: true });
  expect(readFileSync(sync.hubTomlPath(), "utf8")).not.toContain(root);
  expect(toml().server.jkt).toBeTruthy();
});

test("without a terminal a saved root key is kept, with a note", async () => {
  const root = "r".repeat(48);
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "${root}"\n`);
  await init({ interactive: false });
  expect(joins).toHaveLength(0);
  expect(toml().server.token).toBe(root);
  expect(errs.join("\n")).toContain("root key");
});

test("--token still works but warns that it stores a secret on disk", async () => {
  await init({ worker: URL_, token: "t".repeat(40), interactive: true });
  expect(toml().server.token).toBe("t".repeat(40));
  expect(toml().server.jkt).toBeUndefined();
  expect(joins).toHaveLength(0);
  expect(errs.join("\n")).toContain("root key (HUB_TOKEN) in plain text");
});

test("init --primary <url> without --token is the login flow and writes no HUB_TOKEN", async () => {
  await init({ primary: true, worker: URL_, interactive: true });
  expect(process.exitCode).toBe(0);
  expect(joins).toHaveLength(1);
  expect(toml().server.token.startsWith("m_")).toBe(true);
  expect(toml().server.jkt).toBeTruthy();
  expect(existsSync(core.P("config.toml"))).toBe(true);
  expect(readFileSync(core.P("config.toml"), "utf8")).toMatch(/^primary = "[^_]/m);
});

test("a Worker that does not confirm binding: no jkt, and a saved root key is NOT replaced", async () => {
  oldWorker = true;
  const root = "r".repeat(48);
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "${root}"\n`);
  await init({ interactive: true });
  expect(process.exitCode).toBe(1);
  expect(toml().server.token).toBe(root);
  expect(toml().server.jkt).toBeUndefined();
  expect(errs.join("\n")).toContain("Worker too old");
});

test("a fresh machine on an old Worker still joins, with a warning and no jkt", async () => {
  oldWorker = true;
  await init({ worker: URL_, interactive: true });
  expect(toml().server.token.startsWith("m_")).toBe(true);
  expect(toml().server.jkt).toBeUndefined();
  expect(errs.join("\n")).toContain("Worker too old");
});

test("removing a saved root key needs a y/N confirmation that says it will be gone; n keeps it", async () => {
  const root = "r".repeat(48);
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "${root}"\n`);
  confirm = "n";
  await init({ interactive: true });
  expect(asked.some((q) => /REMOVED from this disk/.test(q) && /password manager/.test(q))).toBe(true);
  expect(joins).toHaveLength(0);
  expect(toml().server.token).toBe(root);
  confirm = "y";
  await init({ interactive: true });
  expect(toml().server.token.startsWith("m_")).toBe(true);
});

test("init --primary <url>: a cancelled login does not fall back to the saved token", async () => {
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}"\n[server]\ntoken = "m_old"\n`);
  (globalThis as any).prompt = (q: string) => { asked.push(q); return ""; }; // email prompt cancelled
  await init({ primary: true, worker: URL_, interactive: true });
  expect(process.exitCode).toBe(1);
  expect(existsSync(core.P("config.toml"))).toBe(false);
});

test("--token over a remote http:// Worker is refused: nothing is saved and no request is made", async () => {
  const realFetch = globalThis.fetch, out: string[] = [];
  (globalThis as any).fetch = (i: any, o?: any) => { out.push(String(i?.url ?? i)); return realFetch(i, o); };
  const before = existsSync(sync.hubTomlPath()) ? readFileSync(sync.hubTomlPath(), "utf8") : "";
  try { await init({ worker: "http://hub.example.com", token: "t".repeat(40), interactive: true }); } finally { globalThis.fetch = realFetch; }
  expect(process.exitCode).toBe(1);
  expect(out).toEqual([]);
  expect(existsSync(sync.hubTomlPath()) ? readFileSync(sync.hubTomlPath(), "utf8") : "").toBe(before);
  process.exitCode = 0;
});

test("a remote http:// Worker is refused before any code is sent; declining root removal keeps it with a trailing-slash url", async () => {
  const realFetch = globalThis.fetch, out: string[] = [];
  (globalThis as any).fetch = (i: any, o?: any) => { out.push(String(i?.url ?? i)); return realFetch(i, o); };
  try { await init({ worker: "http://hub.example.com", interactive: true }); } finally { globalThis.fetch = realFetch; }
  expect(process.exitCode).toBe(1);
  expect(joins).toHaveLength(0);
  expect(out).toEqual([]); // no request of any kind left the machine (not /api/auth/start, /verify or the status probe)
  process.exitCode = 0;
  const root = "r".repeat(48);
  writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "${URL_}/"\n[server]\ntoken = "${root}"\n`);
  confirm = "n";
  await init({ worker: URL_, interactive: true });
  expect(joins).toHaveLength(0);
  expect(readFileSync(sync.hubTomlPath(), "utf8")).toContain(root);
  process.exitCode = 0;
});

test("init --primary for another hub never drops a saved root key without consent (declined, or no terminal)", async () => {
  const root = "r".repeat(48);
  for (const interactive of [true, false]) {
    writeFileSync(sync.hubTomlPath(), `[cloud]\nurl = "https://hub-a.example.com"\n[server]\ntoken = "${root}"\n`);
    confirm = "n";
    await init({ primary: true, worker: URL_, interactive });
    expect(process.exitCode).toBe(1);
    expect(joins).toHaveLength(0);
    expect(readFileSync(sync.hubTomlPath(), "utf8")).toContain(root);
    process.exitCode = 0;
  }
  writeFileSync(sync.hubTomlPath(), `[server]\ntoken = "${root}"\n`); // root key but no hub recorded
  confirm = "n";
  await init({ worker: URL_, interactive: true });
  expect(joins).toHaveLength(0);
  expect(readFileSync(sync.hubTomlPath(), "utf8")).toContain(root);
  process.exitCode = 0;
});
