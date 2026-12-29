// Remote terminal, the owner's side: ticket, socket, screen, keystrokes.
import { expect, test } from "bun:test";
import { TermSession, termColor, type TermSocket } from "../app/term-client";

function fake() {
  const sent: unknown[] = [];
  const ws: TermSocket = { readyState: 1, onopen: null, onmessage: null, onclose: null, send: (d) => { sent.push(d); }, close: () => { ws.readyState = 3; } };
  return { ws, sent };
}
const text = (s: TermSession) => s.screen.visible().map((r) => r.map((x) => x.text).join("")).join("\n");

test("ticket → socket → ready → output on the screen → keystrokes out", async () => {
  const { ws, sent } = fake();
  const calls: unknown[] = [];
  let url = "";
  const s = new TermSession({
    api: async (m, p, b) => { calls.push([m, p, b]); return { ok: true, status: 200, data: { ticket: "T1" } }; },
    wsBase: "https://hub.example", token: "sess", open: (u) => { url = u; return ws; }, changed: () => {},
  }, 100, 30);
  expect(await s.start("box-1", "123456")).toBe(true);
  expect(calls).toEqual([["POST", "/api/term/ticket", { host: "box-1", totp: "123456" }]]);
  expect(url).toBe("wss://hub.example/api/term?ticket=T1&cols=100&rows=30&token=sess");
  expect(s.state).toBe("connecting");
  s.input("ls\r"); expect(sent.length).toBe(0); // nothing goes out before the machine is ready
  ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  expect(s.state).toBe("live");
  expect(JSON.parse(String(sent.shift()))).toEqual({ type: "resize", cols: 100, rows: 30 }); // the size goes out once the shell exists
  ws.onmessage!({ data: new TextEncoder().encode("hello \x1b[31mred\x1b[0m\r\n").buffer });
  expect(text(s)).toContain("hello red");
  s.input("ls\r");
  expect(new TextDecoder().decode(sent[0] as Uint8Array)).toBe("ls\r");
  s.resize(120, 40);
  expect(JSON.parse(String(sent[1]))).toEqual({ type: "resize", cols: 120, rows: 40 });
  ws.onmessage!({ data: JSON.stringify({ type: "exit", code: 2 }) });
  expect(s.state).toBe("closed");
  expect(s.error).toBe("exit 2");
});

test("the Worker's refusals reach the owner, and a stuck start gives up", async () => {
  const s = new TermSession({ api: async () => ({ ok: false, status: 401, data: { error: "Enter a fresh 2FA code", code: "totp" } }), wsBase: "https://h", token: "t", open: () => fake().ws, changed: () => {} });
  expect(await s.start("box-1")).toBe(false);
  expect([s.state, s.code, s.error]).toEqual(["closed", "totp", "Enter a fresh 2FA code"]);
  const { ws } = fake();
  const t = new TermSession({ api: async () => ({ ok: true, status: 200, data: { ticket: "x" } }), wsBase: "https://h", token: "t", open: () => ws, changed: () => {} });
  await t.start("box-1");
  ws.onclose!(); // closed before it ever got ready
  expect(t.state).toBe("closed");
  expect(t.error).toBe("Could not open the terminal");
});

test("colors", () => {
  expect(termColor(1)).toBe("#cd3131");
  expect(termColor(16)).toBe("#000000");
  expect(termColor(231)).toBe("#ffffff");
  expect(termColor(244)).toBe("#808080");
  expect(termColor("#12ab34")).toBe("#12ab34");
  expect(termColor(undefined)).toBeUndefined();
  expect(termColor(999)).toBeUndefined();
});

test("leaving while the ticket is on its way opens nothing", async () => {
  let opened = 0;
  let release!: () => void;
  const s = new TermSession({ api: () => new Promise((res) => { release = () => res({ ok: true, status: 200, data: { ticket: "x" } }); }), wsBase: "https://h", token: "t", open: () => { opened++; return fake().ws; }, changed: () => {} });
  const started = s.start("box-1");
  s.close();
  release();
  expect(await started).toBe(false);
  expect(opened).toBe(0);
  expect(s.state).toBe("closed");
});

test("big input goes out in frames under the Worker's 64 KiB limit", async () => {
  const { ws, sent } = fake();
  const s = new TermSession({ api: async () => ({ ok: true, status: 200, data: { ticket: "T" } }), wsBase: "https://h", token: "t", open: () => ws, changed: () => {} });
  await s.start("box-1");
  ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  sent.length = 0;
  s.input("a".repeat(70_000) + "\r");
  expect(sent.length).toBeGreaterThan(1);
  expect((sent as Uint8Array[]).every((f) => f.byteLength <= 64 * 1024)).toBe(true);
  expect((sent as Uint8Array[]).reduce((n, f) => n + f.byteLength, 0)).toBe(70_001);
});

test("a late close of the previous socket does not close the next attempt", async () => {
  const a = fake(), b = fake();
  const socks = [a.ws, b.ws];
  const s = new TermSession({ api: async () => ({ ok: true, status: 200, data: { ticket: "T" } }), wsBase: "https://h", token: "t", open: () => socks.shift()!, changed: () => {} });
  await s.start("box-1");
  a.ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  a.ws.onmessage!({ data: JSON.stringify({ type: "exit", code: 0 }) });
  await s.start("box-1");
  a.ws.onclose!(); // the old socket reports its close late
  expect(s.state).toBe("connecting");
});

test("the terminal id goes with the ticket request, resumed output repaints, and kill reaches the machine", async () => {
  const { ws, sent } = fake();
  const calls: any[] = [];
  const s = new TermSession({
    api: async (m, p, b) => { calls.push(b); return { ok: true, status: 200, data: { ticket: "T" } }; },
    wsBase: "https://h", token: "t", open: () => ws, changed: () => {}, term: async () => "ab".repeat(16),
  });
  await s.start("box-1");
  expect(calls[0]).toEqual({ host: "box-1", term: "ab".repeat(16) });
  ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  ws.onmessage!({ data: JSON.stringify({ type: "resumed" }) });
  expect(s.state).toBe("live");
  ws.onmessage!({ data: new TextEncoder().encode("old screen\r\n").buffer });
  expect(text(s)).toContain("old screen");
  sent.length = 0;
  s.kill();
  expect(JSON.parse(String(sent[0]))).toEqual({ type: "kill" });
});

test("output redraws at once after a quiet moment and a burst is folded into one more redraw", async () => {
  const { ws } = fake();
  let n = 0;
  const s = new TermSession({ api: async () => ({ ok: true, status: 200, data: { ticket: "T" } }), wsBase: "https://h", token: "t", open: () => ws, changed: () => { n++; } });
  await s.start("box-1");
  ws.onmessage!({ data: JSON.stringify({ type: "ready" }) });
  const before = n, bytes = () => new TextEncoder().encode("x").buffer;
  ws.onmessage!({ data: bytes() });
  expect(n).toBe(before + 1); // leading edge: no wait
  for (let i = 0; i < 20; i++) ws.onmessage!({ data: bytes() });
  expect(n).toBe(before + 1); // the burst waits for the frame timer
  await Bun.sleep(40);
  expect(n).toBe(before + 2);
  s.close();
});

test("a task target goes with the ticket request next to the term id; the machine's folder note shows up", async () => {
  const { ws } = fake();
  const calls: unknown[] = [];
  const s = new TermSession({
    api: async (m, p, b) => { calls.push([m, p, b]); return { ok: true, status: 200, data: { ticket: "T2" } }; },
    wsBase: "https://hub.example", token: "sess", open: () => ws, changed: () => {}, term: async () => "ab".repeat(16),
  });
  await s.start("box-1", "", { task: "T-0136", repo: "o/noop" });
  expect(calls).toEqual([["POST", "/api/term/ticket", { host: "box-1", term: "ab".repeat(16), task: "T-0136", repo: "o/noop" }]]);
  ws.onmessage!({ data: JSON.stringify({ type: "cwd", dir: "/w/noop-T-0136", fellBack: false }) });
  expect([s.dir, s.fellBack]).toEqual(["/w/noop-T-0136", false]);
  ws.onmessage!({ data: JSON.stringify({ type: "cwd", dir: "/home/x", fellBack: true }) });
  expect(s.fellBack).toBe(true);
});
