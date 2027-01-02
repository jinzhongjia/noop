// A run that broke without a word goes to another machine, and the owner hears when what they approved was not done.
import { tickCases } from "./tick-cases";

tickCases({
  "a task that broke here waits for another machine": `
    put("T-1", {});
    await run("");
    assert.equal(readDoc(file("inbox", "T-1")).meta.failed_on, "worker");
    await run({ status: "done", summary: "ok" });
    assert(existsSync(file("inbox", "T-1")), "taken back by the machine that broke");
    assert.equal(prompts.length, 1);
    here = "macbook";
    await run({ status: "done", summary: "ok" });
    assert(existsSync(file("done", "T-1")));`,

  "with no other machine for it, or half an hour later, it runs here again": `
    put("T-1", { requires: "host:worker" });
    await run("");
    await run({ status: "done", summary: "ok" });
    assert(existsSync(file("done", "T-1")));
    put("T-2", { failed_on: "worker", failed_at: new Date(Date.now() - 31 * 60_000).toISOString() });
    await run({ status: "done", summary: "ok" });
    assert(existsSync(file("done", "T-2")));`,

  "a failure of the task itself may be tried again here": `
    put("T-1", {});
    await run({ status: "failed", summary: "the build does not pass" });
    await run({ status: "done", summary: "ok" });
    assert(existsSync(file("done", "T-1")));`,

  "the owner hears that an answered card was not carried out": `
    const answered = (id, extra) => writeDoc(P("decisions/closed", id + ".md"), { id, answer: "A", ...extra }, "");
    answered("D-1", { answered_by: "owner(chat)" }); answered("D-2", { answered_by: "judge" }); answered("D-3", { answered_by: "owner(chat)", ignored: "yes" });
    for (const n of [1, 2, 3]) {
      put("T-" + n, { origin: "", source: "followup:T-9", attempt: "2", resumes: "D-" + n });
      await run("");
      assert(existsSync(file("failed", "T-" + n)));
    }
    assert.equal(notes.filter((n) => n.startsWith("没能完成")).length, 1); // the fork also notes a tooling problem itself (no medic)`,
});
