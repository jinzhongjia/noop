// Owner chat turns are serialized so the mutable per-message context cannot leak between concurrent messages.
import { expect, test } from "bun:test";
import { serializeAsync } from "../src/cli";

test("serializeAsync runs concurrent owner turns one at a time in arrival order", async () => {
  const seen: string[] = [];
  let active = 0, maxActive = 0;
  const turn = serializeAsync(async (id: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    seen.push(`start:${id}`);
    await Bun.sleep(15);
    seen.push(`end:${id}`);
    active--;
    return id;
  });
  const results = await Promise.all([turn("a"), turn("b"), turn("c")]);
  expect(results).toEqual(["a", "b", "c"]);
  expect(maxActive).toBe(1);
  expect(seen).toEqual(["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
});

test("a failed owner turn does not block the next one", async () => {
  const turn = serializeAsync(async (mode: string) => {
    if (mode === "fail") throw new Error("boom");
    return "ok";
  });
  await expect(turn("fail")).rejects.toThrow("boom");
  expect(await turn("next")).toBe("ok");
});
