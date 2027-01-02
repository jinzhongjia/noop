// A task that only ran out of its own time goes on within minutes, and one that watches its own background work does not
// wake early (T-18176).
import { expect, test } from "bun:test";
import { wakesAfterRun } from "../src/cli";
import { tickCases } from "./tick-cases";

const parked = (id: string, extra: string) => `
    put("${id}", {}, "Speed up foo.");
    await run({ status: "waiting", summary: "half done", waiting_on: "no outside condition, this run's time is over", wait_reason: "time", ${extra} });
    const { meta } = readDoc(file("waiting", "${id}"));
    const minutes = (Date.parse(meta.wake_at) - Date.now()) / 60_000;`;

tickCases({
  "a check that was already true when the task parked does not hold it back": `${parked("T-9801", `wait_kind: "event", wait_check: "test $(date +%s) -ge 1000"`)}
    assert.ok(minutes < 6, "wakes in " + minutes);
    const { wakeParents } = await import("./src/cli");
    writeDoc(file("waiting", "T-9801"), { ...meta, wake_at: new Date(Date.now() - 1000).toISOString() }, "Speed up foo.");
    wakeParents("primary");
    assert.ok(existsSync(file("inbox", "T-9801")), "still parked");`,
  "a human wait that names time as its reason wakes too": `${parked("T-9802", `wait_kind: "human"`)}
    assert.ok(minutes < 6, "wakes in " + minutes);`,
  "a build still running in the background keeps its check and is not woken early": `${parked("T-9803", `wait_kind: "event", wait_check: "test -f /nonexistent/T-9803.wasm"`)}
    assert.ok(minutes > 115 && minutes < 121, "wakes in " + minutes);
    assert.equal(meta.wait_check, "test -f /nonexistent/T-9803.wasm");
    const { checkWaits, wakeParents } = await import("./src/cli");
    wakeParents("worker", await checkWaits(Date.now(), 0, "worker"));
    assert.ok(existsSync(file("waiting", "T-9803")), "woken without its file");`,
  "a wait_until less than two hours away is kept when the check has not changed": `${parked("T-9804", `wait_kind: "event", wait_until: new Date(Date.now() + 90 * 60_000).toISOString(), wait_check: "false"`)}
    assert.ok(minutes > 88 && minutes < 91, "wakes in " + minutes);
    const { wakeParents } = await import("./src/cli");
    writeDoc(file("waiting", "T-9804"), { ...meta, wake_at: new Date(Date.now() - 1000).toISOString() }, "Speed up foo.");
    wakeParents("primary");
    assert.ok(existsSync(file("inbox", "T-9804")), "pushed back to two hours");`,
  "a sample taken at a set time again and again is not a task without progress": `
    const { wakeParents } = await import("./src/cli");
    const wake = (wait_kind) => {
      writeDoc(file("waiting", "T-9805"), { id: "T-9805", title: "x", waiting_on: "the next sample", wait_kind, wait_reason: "time", wakes: "6", stuck_notified: "yes", wake_at: new Date(Date.now() - 1000).toISOString() }, "x");
      wakeParents("primary");
    };
    wake("event");
    assert.equal(readDoc(file("inbox", "T-9805")).meta.wakes, "0");
    wake("ci"); // no set time, seven in a row: the guard still holds
    assert.ok(existsSync(file("blocked", "T-9805")));`,
});

test("runs that work until their time is over do not count as wakes without progress; short or repeated ones do", () => {
  const now = Date.parse("2026-12-31T06:00:00Z");
  const after = (minutes: number, res: Record<string, string>, wait_note = "step 1 done") =>
    wakesAfterRun({ wakes: "5", wait_note, started: new Date(now - minutes * 60_000).toISOString() }, { status: "waiting", summary: "step 2 done", wait_reason: "time", ...res } as never, now);
  expect(after(80, {})).toBe(0);
  expect(after(3, {})).toBe(5); // came back at once
  expect(after(80, { summary: "step 1 done" })).toBe(5); // the same report again
  expect(after(80, { wait_reason: "ci" })).toBe(5); // any other wait counts as before
  expect(wakesAfterRun({}, { status: "waiting", summary: "x", wait_reason: "time" }, now)).toBe(0);
});
