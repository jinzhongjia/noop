import { describe, expect, it } from "bun:test";
import { runningRelease } from "../src/core";
import { VERSION } from "../src/version";

describe("runningRelease", () => {
  it("is a tag-based label, never a bare hash or dev", () => {
    const r = runningRelease();
    if (r !== undefined) expect(r).toBe(VERSION);
    expect(r === undefined || /^v?\d+\.\d+/.test(r)).toBe(true);
  });
});
