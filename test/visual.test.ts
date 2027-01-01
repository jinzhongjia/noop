import { expect, test } from "bun:test";
import { validSessionName, validSize, visual } from "../src/visual";

test("visual session names and sizes are validated", () => {
  expect(validSessionName("demo-1")).toBe(true);
  expect(validSessionName(".")).toBe(false);
  expect(validSessionName("..")).toBe(false);
  expect(validSessionName("../escape")).toBe(false);
  expect(validSessionName("a/b")).toBe(false);
  expect(validSize("1600x1000")).toBe(true);
  expect(validSize("1600x1000; rm -rf /")).toBe(false);
  expect(validSize("80x24")).toBe(true);
});

test("visual rejects traversal names and bad sizes before touching the filesystem", async () => {
  await expect(visual(["start", "../escape"])).rejects.toThrow(/invalid visual session name/);
  await expect(visual(["start", "ok", "not-a-size"])).rejects.toThrow(/invalid visual size/);
  await expect(visual(["stop", ".."])).rejects.toThrow(/invalid visual session name/);
});
