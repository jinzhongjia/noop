// The hub token goes out through hubFetch / hubWsHeaders only (src/hub.ts): no other code may build the Bearer header.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Bearer headers that belong to other services, not the hub: each is a separate flow with its own token.
const OTHER_TOKENS: Record<string, string> = {
  "slack.ts": "Slack bot token", "notify.ts": "Slack bot / ntfy tokens", "quota.ts": "model provider keys / OAuth access tokens",
  "guest.ts": "guest worker token (not the hub token; the guest's own invite flow)", "prs.ts": "GitHub GraphQL API token",
  "sessions.ts": "redaction regex only", "redact.ts": "redaction regex only", "server.ts": "parsing an incoming header",
};

test("no src file builds a hub Bearer header outside hubFetch", () => {
  const bad: string[] = [];
  for (const f of readdirSync("src").filter((x) => x.endsWith(".ts"))) {
    if (f === "hub.ts") continue;
    readFileSync(join("src", f), "utf8").split("\n").forEach((line, i) => {
      if (!/Bearer/.test(line) || /^\s*\/\//.test(line)) return;
      if (/Bearer[^`"']*\$\{[^}]*(server|HUB_TOKEN|hubToken)/i.test(line) || (!(f in OTHER_TOKENS) && /Bearer\s*\$\{/.test(line))) bad.push(`src/${f}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  expect(bad).toEqual([]);
});

test("files with a Bearer outside hub.ts are the known other-service ones", () => {
  const files = readdirSync("src").filter((x) => x.endsWith(".ts") && x !== "hub.ts" && /Bearer/.test(readFileSync(join("src", x), "utf8")));
  const unknown = files.filter((f) => !(f in OTHER_TOKENS));
  expect(unknown).toEqual([]);
});
