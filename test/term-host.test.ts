// Remote terminal, machine side: a fake Worker (Bun.serve) asks for a terminal and talks to a real pty shell.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickShell, shellEnv, startTermHost, superviseTerm, termCwd, termEnabled } from "../src/term";

type Ctl = { host?: any; pipe?: any; pipeAuth?: string | null; frames: (string | Uint8Array)[]; hostFrames: string[]; pipeClosed: boolean; hostAuth?: string | null };
import type { TermStop } from "../src/term";

let server: ReturnType<typeof Bun.serve> | null = null, stop: TermStop | null = null, dir = "", sock = "";
// every test has its own Term Holder socket (a real detached `noop term-holder` process), never ~/.noop/run
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "th-")); sock = join(dir, "h.sock"); });
afterEach(async () => { await stop?.destroy(); stop = null; server?.stop(true); server = null; rmSync(dir, { recursive: true, force: true }); });
const opt = (x: Record<string, unknown> = {}) => ({ sock, ...x });

function fakeWorker() {
  const c: Ctl = { frames: [], hostFrames: [], pipeClosed: false };
  server = Bun.serve({
    port: 0,
    fetch(req, s) {
      const u = new URL(req.url);
      if (u.pathname === "/api/term/host") { c.hostAuth = req.headers.get("authorization"); return s.upgrade(req, { data: { kind: "host", host: req.headers.get("x-noop-host") } }) ? undefined : new Response("no", { status: 400 }); }
      if (u.pathname === "/api/term/pipe") { c.pipeAuth = req.headers.get("authorization"); return s.upgrade(req, { data: { kind: "pipe" } }) ? undefined : new Response("no", { status: 400 }); }
      return new Response("nf", { status: 404 });
    },
    websocket: {
      open(ws: any) { if (ws.data.kind === "host") c.host = ws; else c.pipe = ws; },
      message(ws: any, m: any) { if (ws.data.kind === "host" && typeof m === "string") c.hostFrames.push(m); if (ws.data.kind === "pipe") c.frames.push(typeof m === "string" ? m : new Uint8Array(m)); },
      close(ws: any) { if (ws.data.kind === "pipe") c.pipeClosed = true; },
    },
  });
  return c;
}
const until = async (f: () => boolean, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await Bun.sleep(20); } };
const text = (c: Ctl) => c.frames.filter((f): f is Uint8Array => typeof f !== "string").map((b) => new TextDecoder().decode(b)).join("");

const cfgFor = (port: number, extra: Record<string, unknown> = {}) => ({ cloud: { url: `http://127.0.0.1:${port}` }, server: { token: "machine-key" }, terminal: { enabled: true, shell: "/bin/bash" }, ...extra });

test("off unless the machine opts in", () => {
  expect(startTermHost({ cloud: { url: "http://x" }, server: { token: "t" } }, "m")).toBeNull();
  expect(startTermHost({ cloud: { url: "http://x" }, server: { token: "t" }, terminal: { enabled: false } }, "m")).toBeNull();
  // the machine key must not travel in clear text beyond this machine
  expect(startTermHost({ cloud: { url: "http://relay.example.com" }, server: { token: "t" }, terminal: { enabled: true } }, "m")).toBeNull();
});

test("the shell's environment carries no Noop credentials", () => {
  const e = shellEnv({ PATH: "/bin", NOOP_TOKEN: "x", HUB_TOKEN: "y", HOME: "/h" });
  expect(e).toMatchObject({ PATH: "/bin", HOME: "/h", TERM: "xterm-256color" });
  expect(e.NOOP_TOKEN).toBeUndefined();
  expect(e.HUB_TOKEN).toBeUndefined();
  expect(pickShell({}, { SHELL: "/bin/fish" })).toBe("/bin/fish");
  expect(pickShell({ terminal: { shell: "/bin/dash" } }, { SHELL: "/bin/fish" })).toBe("/bin/dash");
});

test.skipIf(process.platform === "win32")("open → a real shell in Home: input, output, resize, exit", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt());
  await until(() => !!c.host);
  expect(c.hostAuth).toBe("Bearer machine-key");
  expect(c.host.data.host).toBe("box-1");
  c.host.send(JSON.stringify({ type: "open", id: "ab".repeat(16), cols: 100, rows: 30 }));
  await until(() => !!c.pipe);
  expect(c.pipeAuth).toBe("Bearer machine-key");
  c.pipe.send(new TextEncoder().encode("pwd; echo size=$(stty size); echo secret=${HUB_TOKEN:-none}\n"));
  await until(() => text(c).includes("size=30 100") && text(c).includes("secret=none\r"));
  expect(text(c)).toContain(process.env.HOME!);
  expect(text(c)).toContain("secret=none");
  c.pipe.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
  c.pipe.send(new TextEncoder().encode("echo size=$(stty size)\n"));
  await until(() => text(c).includes("size=40 120"));
  c.pipe.send(new TextEncoder().encode("exit 3\n"));
  await until(() => c.frames.some((f) => typeof f === "string" && f.includes('"exit"')));
  expect(c.frames.find((f) => typeof f === "string" && f.includes('"exit"'))).toContain('"code":3');
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("the Worker's liveness probe is answered with the same nonce", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt());
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "probe", n: "abc123" }));
  await until(() => c.hostFrames.some((f) => f.includes("probe-ack")));
  expect(JSON.parse(c.hostFrames.find((f) => f.includes("probe-ack")) as string)).toEqual({ type: "probe-ack", n: "abc123" });
});

test.skipIf(process.platform === "win32")("a bad id is ignored; closing the pipe leaves the shell running and the same term id gets it back, repainted", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt());
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "../../etc" })); // not a session id: no pipe is dialled
  c.host.send(JSON.stringify({ type: "other" }));
  await Bun.sleep(200);
  expect(c.pipe).toBeUndefined();
  const term = "ab".repeat(16);
  c.host.send(JSON.stringify({ type: "open", id: "cd".repeat(16), term }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo pid=$$\n"));
  await until(() => /pid=\d+/.test(text(c)));
  const pid = Number(text(c).match(/pid=(\d+)/)![1]);
  c.pipe.close();
  await until(() => c.pipeClosed);
  await Bun.sleep(150);
  expect(alive(pid)).toBe(true); // detached, not killed
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
  c.host.send(JSON.stringify({ type: "open", id: "ef".repeat(16), term, cols: 100, rows: 30 }));
  await until(() => !!c.pipe);
  await until(() => text(c).includes(`pid=${pid}`)); // the old screen comes back
  expect(c.frames.some((f) => typeof f === "string" && f.includes('"resumed"'))).toBe(true);
  c.pipe.send(new TextEncoder().encode("echo again=$$ size=$(stty size)\n"));
  await until(() => text(c).includes(`again=${pid} size=30 100`)); // same shell, resized
  c.pipe.send(JSON.stringify({ type: "kill" }));
  await until(() => !alive(pid));
});

test.skipIf(process.platform === "win32")("a shell nobody comes back to is let go after the detach time", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt({ detachMs: 200 }));
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "12".repeat(16) }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo pid=$$\n"));
  await until(() => /pid=\d+/.test(text(c)));
  const pid = Number(text(c).match(/pid=(\d+)/)![1]);
  c.pipe.close();
  await until(() => !alive(pid));
});

test.skipIf(process.platform === "win32")("a session with no input for the idle time ends", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt({ idleMs: 300 }));
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "ef".repeat(16) }));
  await until(() => !!c.pipe);
  await until(() => c.pipeClosed);
});

test("the owner's switch in settings.json turns a machine's terminal on, and config.local.toml can veto it", () => {
  const on = { terminal: { hosts: { "box-1": true } } };
  expect(termEnabled(on, "box-1")).toBe(true);
  expect(termEnabled(on, "box-2")).toBe(false); // only the named machine
  expect(termEnabled(on)).toBe(false);
  expect(termEnabled({ terminal: { enabled: true } }, "box-2")).toBe(true); // the machine's own opt-in still works
  expect(termEnabled({ terminal: { veto: true, hosts: { "box-1": true } } }, "box-1")).toBe(false); // the machine's own `enabled = false` wins
  expect(termEnabled({ terminal: { enabled: false, hosts: { "box-1": true } } }, "box-1")).toBe(true); // the shared default does not
  expect(termEnabled({ terminal: { hosts: { "box-1": "yes" } } }, "box-1")).toBe(false);
});

test("superviseTerm starts and stops the offer as the setting changes, with no restart", () => {
  let cfg: any = { terminal: {} };
  const events: string[] = [];
  const start = ((_c: unknown, h: string) => { events.push(`start ${h}`); return () => events.push("stop"); }) as unknown as typeof startTermHost;
  const done = superviseTerm("box-1", { load: () => { if (!cfg) throw new Error("half-written"); return cfg; }, start, everyMs: 20, log: (s) => events.push(s) });
  expect(events).toEqual([]);
  cfg = { terminal: { hosts: { "box-1": true } } };
  return until(() => events.length === 1).then(async () => {
    expect(events).toEqual(["start box-1"]);
    await Bun.sleep(80); // unchanged: nothing restarts
    expect(events).toEqual(["start box-1"]);
    cfg = { terminal: {} };
    await until(() => events.length === 3);
    expect(events[1]).toBe("stop");
    cfg = null; // a config that can't be read keeps the current state
    await Bun.sleep(60);
    expect(events.length).toBe(3);
    done();
  });
});

test.skipIf(process.platform === "win32")("the last output before the shell exits still arrives, before the exit message", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt());
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "34".repeat(16) }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo last-words; exit 0\n"));
  await until(() => c.frames.some((f) => typeof f === "string" && f.includes('"exit"')));
  const exitAt = c.frames.findIndex((f) => typeof f === "string" && f.includes('"exit"'));
  const before = c.frames.slice(0, exitAt).filter((f): f is Uint8Array => typeof f !== "string").map((b) => new TextDecoder().decode(b)).join("");
  expect(before).toContain("last-words");
});

// EXPERIMENT (T-0086): with libghostty-vt (embedded wasm) the re-attach repaints from its screen snapshot, not the raw output ring.
test.skipIf(process.platform === "win32" )("libghostty: a re-attach is repainted from the screen snapshot (exact screen, not a raw replay)", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt());
  await until(() => !!c.host);
  const term = "9a".repeat(16);
  c.host.send(JSON.stringify({ type: "open", id: "9b".repeat(16), term, cols: 80, rows: 24 }));
  await until(() => !!c.pipe);
  // draw something, then clear it: a raw replay would repeat "OLDTEXT", the screen snapshot must not contain it
  c.pipe.send(new TextEncoder().encode("printf 'OLDTEXT\\n'; printf '\\033[2J\\033[3J\\033[H'; printf '\\033[1;31mKEEP\\033[0m ok\\n'; echo pid=$$\n"));
  // the real output only: the shell prompt's own OSC 3008 sequence also contains "pid=<n>" and appears before the command runs
  await until(() => /KEEP\x1b\[0m ok\r\npid=\d+/.test(text(c)));
  c.pipe.close();
  await until(() => c.pipeClosed);
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
  c.host.send(JSON.stringify({ type: "open", id: "9c".repeat(16), term, cols: 80, rows: 24 }));
  await until(() => !!c.pipe);
  await until(() => text(c).includes("KEEP"));
  expect(text(c)).not.toContain("OLDTEXT");
  c.pipe.send(JSON.stringify({ type: "kill" }));
});

const holderPid = async () => {
  const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { got = new Uint8Array(d); }, open() {}, close() {}, error() {} } });
  let got: Uint8Array | null = null;
  const body = new TextEncoder().encode(JSON.stringify({ op: "hello" }));
  const f = new Uint8Array(5 + body.length); new DataView(f.buffer).setUint32(0, body.length + 1); f.set(body, 5);
  s.write(f);
  await until(() => !!got);
  s.end();
  return JSON.parse(new TextDecoder().decode(got!.subarray(5))).pid as number;
};

test.skipIf(process.platform === "win32")("the shells live in a detached holder: a daemon restart keeps the shell and its screen, same term id picks it up", async () => {
  const c = fakeWorker();
  const old = startTermHost(cfgFor(server!.port as number), "box-1", opt())!;
  stop = old;
  await until(() => !!c.host);
  const term = "5a".repeat(16);
  c.host.send(JSON.stringify({ type: "open", id: "5b".repeat(16), term, cols: 80, rows: 24 }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("printf '\\033[1;32mSURVIVOR\\033[0m\\n'; echo pid=$$\n"));
  await until(() => /SURVIVOR\S*\r\npid=\d+/.test(text(c)));
  const pid = Number(text(c).match(/\r\npid=(\d+)/)![1]);
  const hpid = await holderPid();
  expect(hpid).not.toBe(process.pid); // another process holds the pty
  expect(statSync(sock).mode & 0o777).toBe(0o600);
  // the daemon goes away (restart / upgrade): only a detach, the switch stays on
  old.detach();
  await until(() => c.pipeClosed);
  await Bun.sleep(300);
  expect(alive(pid)).toBe(true);
  expect(alive(hpid)).toBe(true);
  // the new daemon: a fresh fake Worker connection, the same term id
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false; c.host = undefined;
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt())!;
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "5c".repeat(16), term, cols: 80, rows: 24 }));
  await until(() => !!c.pipe);
  await until(() => text(c).includes("SURVIVOR")); // the screen comes back from the holder
  expect(c.frames.some((f) => typeof f === "string" && f.includes('"resumed"'))).toBe(true);
  c.pipe.send(new TextEncoder().encode("echo again=$$\n"));
  await until(() => text(c).includes(`again=${pid}`)); // the very same shell, still taking commands
  expect(await holderPid()).toBe(hpid);
});

test.skipIf(process.platform === "win32")("switching the terminal off (destroy) kills every shell at once and the holder exits and removes its socket", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt())!;
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "6b".repeat(16), term: "6a".repeat(16) }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo pid=$$\n"));
  await until(() => /\r\npid=\d+/.test(text(c)) || /pid=\d+/.test(text(c)));
  const pid = Number(text(c).match(/pid=(\d+)/)![1]);
  const hpid = await holderPid();
  await stop.destroy();
  stop = null;
  await until(() => !alive(pid), 4000);
  await until(() => !alive(hpid), 4000);
  expect(existsSync(sock)).toBe(false);
});

test.skipIf(process.platform === "win32")("after a daemon restart with the terminal switched off, the leftover holder's shells are destroyed (superviseTerm)", async () => {
  const c = fakeWorker();
  const old = startTermHost(cfgFor(server!.port as number), "box-1", opt())!;
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "7b".repeat(16), term: "7a".repeat(16) }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo pid=$$\n"));
  await until(() => /pid=\d+/.test(text(c)));
  const pid = Number(text(c).match(/pid=(\d+)/)![1]);
  old.detach();
  await Bun.sleep(100);
  expect(alive(pid)).toBe(true);
  const done = superviseTerm("box-1", { load: () => ({ terminal: {} }), sock, everyMs: 1000 }); // switched off while no daemon ran
  await until(() => !alive(pid), 4000);
  done();
});

test.skipIf(process.platform === "win32")("a stale socket file left by a dead holder is replaced", async () => {
  await Bun.write(sock, ""); // a plain file where the socket should be
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt())!;
  await until(() => !!c.host);
  c.host.send(JSON.stringify({ type: "open", id: "8b".repeat(16) }));
  await until(() => !!c.pipe);
  c.pipe.send(new TextEncoder().encode("echo ok$((20+22))\n"));
  await until(() => text(c).includes("ok42"));
});

test.skipIf(process.platform === "win32")("a window closed before the holder answered still detaches, so the unattended shell is let go", async () => {
  const c = fakeWorker();
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt({ detachMs: 300 }))!;
  await until(() => !!c.host);
  const term = "ab".repeat(16);
  c.host.send(JSON.stringify({ type: "open", id: "ac".repeat(16), term })); // the holder is not even running yet
  await until(() => !!c.pipe);
  c.pipe.close(); // gone at once, before the attach could be answered
  await until(() => c.pipeClosed);
  await Bun.sleep(1500); // longer than detachMs plus the holder's sweep
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
  c.host.send(JSON.stringify({ type: "open", id: "ad".repeat(16), term }));
  await until(() => !!c.pipe);
  await Bun.sleep(300);
  expect(c.frames.some((f) => typeof f === "string" && f.includes('"resumed"'))).toBe(false); // a fresh shell, the first was reaped
});

// A fake home with a workspace root, a work dir and a folder outside all of them.
function tree() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "noop-termcwd-")));
  const home = join(base, "home"), work = join(base, "work"), outside = join(base, "outside");
  const ws = join(home, ".noop", "work");
  for (const d of [home, join(ws, "noop-T-0136"), join(ws, "noop-T-0137"), join(ws, "other-T-0137"), join(work, "noop"), outside]) mkdirSync(d, { recursive: true });
  symlinkSync(outside, join(home, "escape"));
  return { base, home, ws, work, outside, cfg: { resources: { work_dirs: [work] } } as any };
}

test("termCwd: a task's workspace, else the repo's checkout, else Home", () => {
  const t = tree();
  expect(termCwd(t.cfg, { task: "T-0136", repo: "jinzhongjia/noop" }, t.home)).toEqual({ dir: join(t.ws, "noop-T-0136"), fellBack: false });
  expect(termCwd(t.cfg, { task: "T-0136" }, t.home).dir).toBe(join(t.ws, "noop-T-0136")); // no repo named: the one "<repo>-<task>" folder
  expect(termCwd(t.cfg, { task: "T-0137" }, t.home)).toEqual({ dir: t.home, fellBack: true }); // two folders end in -T-0137: ambiguous
  expect(termCwd(t.cfg, { task: "T-0137", repo: "other" }, t.home).dir).toBe(join(t.ws, "other-T-0137"));
  expect(termCwd(t.cfg, { task: "T-9999", repo: join(t.work, "noop") }, t.home).dir).toBe(join(t.work, "noop")); // the worktree is gone: the checkout
  expect(termCwd(t.cfg, { task: "T-9999", repo: "nobody/nothing" }, t.home)).toEqual({ dir: t.home, fellBack: true });
  expect(termCwd(t.cfg, { task: "../x" }, t.home)).toEqual({ dir: t.home, fellBack: true });
  expect(termCwd(t.cfg, {}, t.home)).toEqual({ dir: t.home, fellBack: false });
});

test("termCwd: a folder must be a real directory inside Home, the workspace root or a work dir", () => {
  const t = tree();
  expect(termCwd(t.cfg, { cwd: "~/.noop/work/noop-T-0136" }, t.home).dir).toBe(join(t.ws, "noop-T-0136"));
  expect(termCwd(t.cfg, { cwd: join(t.work, "noop") }, t.home).dir).toBe(join(t.work, "noop"));
  for (const bad of [t.outside, join(t.home, "..", "outside"), join(t.ws, "..", "..", "..", "outside"), join(t.home, "escape"), join(t.home, "missing"), "/etc", "/", "a\u0000b", "x".repeat(513)])
    expect(termCwd(t.cfg, { cwd: bad }, t.home)).toEqual({ dir: t.home, fellBack: true }); // traversal, a symlink out, a missing folder, junk
});

test.skipIf(process.platform === "win32")("open with a task starts the shell in that task's workspace; out of bounds starts in Home; a shell that is back keeps its folder", async () => {
  const t = tree();
  const c = fakeWorker();
  const real = process.env.HOME!;
  // the daemon asks homedir(); point the allowed roots at the tree through the config instead of moving HOME
  stop = startTermHost(cfgFor(server!.port as number, { resources: { workspace_dir: t.ws, work_dirs: [t.work] } }), "box-1", opt());
  await until(() => !!c.host);
  const open = async (msg: Record<string, unknown>, cmd = "pwd\n") => {
    c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
    c.host.send(JSON.stringify({ type: "open", cols: 100, rows: 30, ...msg }));
    await until(() => !!c.pipe);
    c.pipe.send(new TextEncoder().encode(cmd));
  };
  await open({ id: "01".repeat(16), term: "a1".repeat(16), task: "T-0136", repo: "jinzhongjia/noop" });
  await until(() => text(c).includes(join(t.ws, "noop-T-0136")));
  expect(c.frames.some((f) => typeof f === "string" && f.includes('"cwd"') && f.includes('"fellBack":false'))).toBe(true);
  c.pipe.close(); await until(() => c.pipeClosed);
  // coming back to it with another folder does not move it
  await open({ id: "02".repeat(16), term: "a1".repeat(16), cwd: t.outside });
  await until(() => text(c).includes(join(t.ws, "noop-T-0136")));
  c.pipe.send(JSON.stringify({ type: "kill" }));
  // a folder outside every allowed root: a new shell in Home, and it is told so
  await open({ id: "03".repeat(16), term: "b2".repeat(16), cwd: t.outside }, "echo here=$(pwd -P)\n");
  await until(() => /here=\//.test(text(c)));
  expect(text(c)).not.toContain(t.outside);
  expect(text(c)).toContain(`here=${realpathSync(real)}`);
  expect(c.frames.some((f) => typeof f === "string" && f.includes('"fellBack":true'))).toBe(true);
  c.pipe.send(JSON.stringify({ type: "kill" }));
});

test("termCwd: a bare repo name with no checkout is not resolved against the daemon's own folder", () => {
  const t = tree();
  const was = process.cwd();
  process.chdir(join(t.work)); // `noop` would resolve to <work>/noop if it were taken relative
  try { expect(termCwd(t.cfg, { task: "T-9999", repo: "nosuchrepo" }, t.home)).toEqual({ dir: t.home, fellBack: true }); }
  finally { process.chdir(was); }
});

// T-0134: OSC 7501 / 9 / 777 in a detached shell's output become one reminder each (cooldown, transitions only).
test.skipIf(process.platform === "win32")("OSC reminders: none while attached; detached blocked/done notify once, repeats and the cooldown stay quiet", async () => {
  const c = fakeWorker();
  const notes: { host: string; text: string; state?: string }[] = [];
  stop = startTermHost(cfgFor(server!.port as number), "box-1", opt({ onNotice: (n: any) => notes.push(n), oscCooldownMs: 600 }));
  await until(() => !!c.host);
  const term = "5a".repeat(16);
  const send = (cmd: string) => c.pipe.send(new TextEncoder().encode(cmd + "\n"));
  c.host.send(JSON.stringify({ type: "open", id: "5b".repeat(16), term }));
  await until(() => !!c.pipe);
  send("printf '\\033]7501;state=blocked:app=claude:message=need you\\007'; echo A1");
  await until(() => text(c).includes("A1\r\n"));
  expect(notes).toEqual([]); // attached: nobody to remind
  c.pipe.close();
  await until(() => c.pipeClosed);
  // the shell keeps running; a program inside it reports through a timer so it prints while detached
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
  c.host.send(JSON.stringify({ type: "open", id: "5c".repeat(16), term }));
  await until(() => !!c.pipe);
  send("(sleep 0.3; printf '\\033]7501;state=working\\007\\033]7501;state=blocked:app=claude:message=need you\\007\\033]7501;state=blocked\\007') & echo B1");
  await until(() => text(c).includes("B1\r\n"));
  c.pipe.close();
  await until(() => c.pipeClosed);
  await until(() => notes.length === 1);
  expect(notes[0]).toMatchObject({ host: "box-1", state: "blocked", app: "claude", text: "claude blocked: need you" });
  await Bun.sleep(300);
  expect(notes.length).toBe(1); // same state again: no repeat
  // reattach, detach again; "done" inside the cooldown is dropped, after it notifies
  c.frames.length = 0; c.pipe = undefined; c.pipeClosed = false;
  c.host.send(JSON.stringify({ type: "open", id: "5d".repeat(16), term }));
  await until(() => !!c.pipe);
  send("(sleep 0.1; printf '\\033]7501;state=done\\007'; sleep 1; printf '\\033]7501;state=working\\007\\033]7501;state=error\\007\\033]777;notify;T;B\\007') & echo C1");
  await until(() => text(c).includes("C1\r\n"));
  c.pipe.close();
  await Bun.sleep(500);
  expect(notes.length).toBe(1); // done fell inside the 600 ms cooldown
  await until(() => notes.length === 2, 4000);
  expect(notes[1]).toMatchObject({ state: "error" });
  await Bun.sleep(150);
  expect(notes.length).toBe(2); // the 777 right behind it is in the cooldown too
  c.pipe = undefined;
  c.host.send(JSON.stringify({ type: "open", id: "5e".repeat(16), term }));
  await until(() => !!c.pipe);
  c.pipe.send(JSON.stringify({ type: "kill" }));
});
