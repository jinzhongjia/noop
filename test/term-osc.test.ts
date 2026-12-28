import { expect, test } from "bun:test";
import { MAX_OSC, OscParser, cleanText, parseOsc } from "../src/term-osc";

const enc = (s: string) => new TextEncoder().encode(s);
const run = (...chunks: string[]) => { const p = new OscParser(); return chunks.flatMap((c) => p.feed(enc(c))); };

test("OSC 7501 states, with BEL and ST terminators", () => {
  for (const s of ["working", "blocked", "done", "error", "idle"]) {
    expect(run(`\x1b]7501;state=${s}:app=claude:message=hi there\x07`)).toEqual([{ kind: "state", state: s as any, app: "claude", message: "hi there" }]);
    expect(run(`\x1b]7501;state=${s}\x1b\\`)).toEqual([{ kind: "state", state: s as any }]);
  }
  expect(run("\x1b]7501;state=sleeping\x07")).toEqual([]); // unknown state
  expect(run("\x1b]7501;app=x\x07")).toEqual([]);
  expect(run("\x1b]7501;state=done:title=Build ok\x07")[0]).toMatchObject({ message: "Build ok" });
  expect(run("\x1b]7501;state=blocked:message=run: yes/no?\x07")[0]).toMatchObject({ message: "run: yes/no?" });
});

test("sequences split across chunks, anywhere", () => {
  const whole = "ab\x1b]7501;state=blocked:app=codex\x1b\\cd\x1b]9;hello\x07";
  for (let i = 1; i < whole.length; i++) {
    expect(run(whole.slice(0, i), whole.slice(i))).toEqual([{ kind: "state", state: "blocked", app: "codex" }, { kind: "notify", body: "hello" }]);
  }
  const p = new OscParser(); // one byte at a time
  expect([...whole].flatMap((c) => p.feed(enc(c))).length).toBe(2);
});

test("OSC 9 notifications; the 9;4 progress bar is ignored", () => {
  expect(run("\x1b]9;Build finished\x07")).toEqual([{ kind: "notify", body: "Build finished" }]);
  expect(run("\x1b]9;4;1;50\x07\x1b]9;4\x07\x1b]9;\x07")).toEqual([]);
  expect(run("\x1b]9;40 files\x07")).toEqual([{ kind: "notify", body: "40 files" }]);
});

test("OSC 777 notify", () => {
  expect(run("\x1b]777;notify;Title;Body; with semicolon\x07")).toEqual([{ kind: "notify", title: "Title", body: "Body; with semicolon" }]);
  expect(run("\x1b]777;notify;Only title\x1b\\")).toEqual([{ kind: "notify", title: "Only title", body: "Only title" }]);
  expect(run("\x1b]777;precmd\x07")).toEqual([]);
});

test("other OSCs and plain text are ignored; an aborted sequence does not poison the next", () => {
  expect(run("\x1b]0;window title\x07\x1b]3008;start=1\x1b\\ plain \x1b[31mred")).toEqual([]);
  expect(run("\x1b]9;lost\x1b]9;second\x07")).toEqual([{ kind: "notify", body: "second" }]);
  expect(run("\x1b]9;lost\x18\x1b]9;ok\x07")).toEqual([{ kind: "notify", body: "ok" }]);
});

test("an over-long unterminated sequence is dropped and memory stays bounded", () => {
  const p = new OscParser();
  expect(p.feed(enc("\x1b]9;" + "x".repeat(MAX_OSC * 3)))).toEqual([]);
  expect(p.feed(enc("\x07\x1b]9;after\x07"))).toEqual([{ kind: "notify", body: "after" }]);
  expect((p as any).buf.length).toBe(MAX_OSC);
});

test("text is stripped of control characters and truncated", () => {
  expect(cleanText("a\x00b\x1b[31m\r\nc\u0085d")).toBe("a b [31m c d");
  const long = parseOsc("9;" + "y".repeat(1000)) as any;
  expect(long.body.length).toBe(200);
  expect(long.body.endsWith("…")).toBe(true);
  expect((run("\x1b]777;notify;t\x01t;b\x7fb\x07")[0] as any)).toEqual({ kind: "notify", title: "t t", body: "b b" });
});
