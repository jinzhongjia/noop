import { expect, test } from "bun:test";
import { keyToBytes } from "../app/term-keys";

test("keys become what a terminal expects", () => {
  expect(keyToBytes({ key: "a" })).toBe("a");
  expect(keyToBytes({ key: "Enter" })).toBe("\r");
  expect(keyToBytes({ key: "Backspace" })).toBe("\x7f");
  expect(keyToBytes({ key: "c", ctrl: true })).toBe("\x03");
  expect(keyToBytes({ key: "ArrowUp" })).toBe("\x1b[A");
  expect(keyToBytes({ key: "ArrowUp" }, true)).toBe("\x1bOA");
  expect(keyToBytes({ key: "Tab", shift: true })).toBe("\x1b[Z");
  expect(keyToBytes({ key: "b", alt: true })).toBe("\x1bb");
  expect(keyToBytes({ key: "Shift" })).toBeNull();
  expect(keyToBytes({ key: "c", meta: true })).toBeNull(); // Cmd-C is the browser's copy
});
