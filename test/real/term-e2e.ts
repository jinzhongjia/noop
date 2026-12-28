// Real end-to-end: wrangler dev (workerd) Worker + real machine host (Bun pty) + owner client over real WebSockets.
import { hotp, b32decode, stepAt } from "../../cloud/src/totp";
import { startTermHost } from "../../src/term";
import { homedir } from "node:os";

const BASE = "http://localhost:8799", TOKEN = "testtoken123456789012345678901234", EMAIL = "owner@example.com";
const results: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { results.push(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); console.log(results.at(-1)); };
const call = async (path: string, method = "GET", body?: unknown, token = TOKEN, headers: Record<string, string> = {}) => {
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
};

// 1. bind 2FA (machine key)
const setup = await call("/api/host/2fa/setup", "POST", {});
const secret: string = setup.data.secret;
const key = b32decode(secret);
const codeAt = (d: number) => hotp(key, stepAt() + d);
check("2fa setup", !!secret);
const c1 = await call("/api/host/2fa/confirm", "POST", { totp: await codeAt(-1) });
check("2fa confirm", c1.status === 200, JSON.stringify(c1.data));

// 2. owner login: no mailer → code via machine key
const s = await call("/api/auth/start", "POST", { email: EMAIL }, "");
check("auth start", s.status === 200, JSON.stringify(s.data));
const lc = await call("/api/host/login-code");
const v = await call("/api/auth/verify", "POST", { email: EMAIL, code: lc.data.code, totp: await codeAt(0) }, "");
const session: string = v.data.session;
check("owner session", !!session, JSON.stringify(v.data).slice(0, 80));

// 3. machine side: real host with real pty
const stop = startTermHost({ cloud: { url: BASE }, server: { token: TOKEN }, terminal: { enabled: true } } as any, "e2e-host", { idleMs: 60_000 });
check("host started", !!stop);
await Bun.sleep(1500);
const hosts = await call("/api/term/hosts", "GET", undefined, session);
check("host registered & listed for owner", hosts.status === 200 && hosts.data.hosts?.includes("e2e-host"), JSON.stringify(hosts.data));

// negative: machine key cannot open; guest-ish junk token cannot
const neg1 = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: "123456" }, TOKEN);
check("machine key refused for ticket", neg1.status === 403, String(neg1.status));
const neg2 = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: "123456" }, "garbage");
check("bad token refused", neg2.status === 401 || neg2.status === 403, String(neg2.status));
const neg3 = await call("/api/term/ticket", "POST", { host: "e2e-host" }, session);
check("no totp refused", neg3.status === 401 && neg3.data.code === "totp", JSON.stringify(neg3.data));
const neg4 = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: "000000" }, session);
check("wrong totp refused", neg4.status === 401, JSON.stringify(neg4.data));
const neg5 = await call("/api/term/ticket", "POST", { host: "nope", totp: await codeAt(1) }, session);
check("unknown host refused", neg5.status === 404, JSON.stringify(neg5.data));

// 3b. publish status so the machine shows in the app, then hand over to the NSH page test when PREPARE is set
await call("/api/host/state", "PUT", { status: { tasks: { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 0 }, active: [], decisions: [], recent: [], hosts: [{ host: "e2e-host", caps: ["os:macos"], primary: true, seen: new Date().toISOString(), busy: 0, os: "macos", arch: "arm64" }] } });
if (process.env.PREPARE) {
  const sec = await (async () => ({ secret }))();
  await Bun.write(process.env.PREPARE, JSON.stringify({ session, secret: sec.secret }));
  const tcode = await hotp(key, stepAt() + 1);
  let t = await Bun.file("test/real/term-page.live.txt").text();
  t = t.replace("__SESSION__", session).replace("__CODE__", tcode);
  await Bun.write("app/term-real.gen.test.tsx", t);
  const until2 = Date.now() + 1_500_000;
  while (Date.now() < until2 && !(await Bun.file(process.env.PREPARE + ".done").exists())) await Bun.sleep(500);
  stop?.(); process.exit(0);
}
// 4. real ticket + real terminal
const tk = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: await codeAt(1) }, session);
check("ticket issued", typeof tk.data.ticket === "string", JSON.stringify(tk.data).slice(0, 60));
const reuse = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: await codeAt(1) }, session);
check("same 2FA code refused twice", reuse.status === 401, String(reuse.status));

const open = (ticket: string) => new Promise<{ ws: WebSocket; frames: (string | ArrayBuffer)[]; closed: Promise<number> }>((res) => {
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/api/term?ticket=${ticket}&cols=100&rows=30&token=${session}`);
  ws.binaryType = "arraybuffer";
  const frames: (string | ArrayBuffer)[] = [];
  let done!: (n: number) => void;
  const closed = new Promise<number>((r) => (done = r));
  ws.onmessage = (m) => frames.push(m.data as any);
  ws.onclose = (e) => done(e.code);
  ws.onopen = () => res({ ws, frames, closed });
});
const dec = new TextDecoder();
const text = (frames: (string | ArrayBuffer)[]) => frames.filter((f) => typeof f !== "string").map((f) => dec.decode(f as ArrayBuffer)).join("");
const until = async (f: () => boolean, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await Bun.sleep(50); } return false; };

// ticket from a different session/no session must not redeem
const t2 = await open(tk.data.ticket);
check("ws opened", true);
check("ready text frame", await until(() => t2.frames.some((f) => typeof f === "string" && f.includes('"ready"'))));
const sendBin = (s: string) => t2.ws.send(new TextEncoder().encode(s));
sendBin("echo MARK$((6*7))\n");
check("binary frame round trip (echo MARK42)", await until(() => text(t2.frames).includes("MARK42")));
sendBin("pwd\n");
await until(() => text(t2.frames).includes(homedir()));
check("shell cwd is Home", text(t2.frames).includes(homedir()), homedir());
sendBin("env | grep -c '^NOOP_\\|^HUB_'; echo ENV$((1+1))DONE\n");
await until(() => text(t2.frames).includes("ENV2DONE"));
console.log(JSON.stringify(text(t2.frames).slice(-250)));
{ const seg = text(t2.frames).split("ENV2DONE")[0]; console.log("ENVSEG", JSON.stringify(seg.slice(-120))); check("NOOP_/HUB_ env stripped (count 0)", /\u00070\r\n$/.test(seg)); }
t2.ws.send(JSON.stringify({ type: "resize", cols: 60, rows: 20 }));
sendBin("stty size\n");
check("resize reaches pty (20 60)", await until(() => /20 60/.test(text(t2.frames))));
t2.ws.send("{\"type\":\"evil\"}");
const code = await Promise.race([t2.closed, Bun.sleep(3000).then(() => -1)]);
check("owner text other than resize closes session (1009)", code === 1009, String(code));

// 6. exit path
const s0 = stepAt(); while (stepAt() === s0) await Bun.sleep(500); // 2FA codes work once: next time step
const tk3 = await call("/api/term/ticket", "POST", { host: "e2e-host", totp: await codeAt(1) }, session);
if (tk3.data.ticket) {
  const t3 = await open(tk3.data.ticket);
  await until(() => t3.frames.some((f) => typeof f === "string" && f.includes("ready")));
  const bad = new WebSocket(`${BASE.replace("http", "ws")}/api/term?ticket=${tk3.data.ticket}&token=${session}`);
  const badCode = await new Promise<number>((r) => { bad.onclose = (e) => r(e.code); bad.onerror = () => r(-2); setTimeout(() => r(-1), 3000); });
  check("ticket is single use", badCode !== 1000 && badCode !== -1, String(badCode));
  t3.ws.send(new TextEncoder().encode("exit\n"));
  check("exit frame + close on shell exit", await until(() => t3.frames.some((f) => typeof f === "string" && f.includes('"exit"'))));
  check("socket closes after exit", (await Promise.race([t3.closed, Bun.sleep(4000).then(() => -1)])) !== -1);
} else check("ticket 3", false, JSON.stringify(tk3.data));

stop?.();
await Bun.sleep(500);
console.log("\n" + results.join("\n"));
process.exit(results.some((r) => r.startsWith("FAIL")) ? 1 : 0);
