import { expect, test } from "bun:test";
import { allowedClis, watchCli } from "../src/core";
import { discordRules } from "../src/discord";

test("watch cli setting pins the Slack/Discord task's CLI over the member policy", () => {
  expect(watchCli("codex")).toBe("codex");
  expect(watchCli("claude")).toBe("claude");
  expect(watchCli("gpt")).toBe("auto");
  expect(watchCli(undefined)).toBe("auto");
  const cfg: any = { clis: { agents: { lead: ["claude"] } } };
  expect(allowedClis({ agent: "lead", cli: watchCli("codex") }, cfg)).toEqual(["codex"]);
  expect(allowedClis({ agent: "lead", cli: watchCli(undefined) }, cfg)).toEqual(["claude"]);
  expect(discordRules({ cli: "codex" }).cli).toBe("codex");
  expect(discordRules({}).cli).toBeUndefined();
});
