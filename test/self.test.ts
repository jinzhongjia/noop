import { expect, test } from "bun:test";
import { stableExecPath } from "../src/self";

test("a Homebrew keg path becomes its stable opt link, which brew upgrade keeps", () => {
  const has = (p: string) => p === "/opt/homebrew/opt/noop/bin/noop";
  expect(stableExecPath("/opt/homebrew/Cellar/noop/1.3.0/bin/noop", has)).toBe("/opt/homebrew/opt/noop/bin/noop");
  expect(stableExecPath("/home/linuxbrew/.linuxbrew/Cellar/noop/1.3.0/bin/noop", () => false))
    .toBe("/home/linuxbrew/.linuxbrew/Cellar/noop/1.3.0/bin/noop");
  expect(stableExecPath("/Users/me/.local/bin/noop", () => true)).toBe("/Users/me/.local/bin/noop");
});
