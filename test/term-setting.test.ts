// The owner's terminal switch, saved on the machine that handles the Worker's inbox (src/server.ts setTerminalHost).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadConfig, P } from "../src/core";
import { setTerminalHost } from "../src/server";
import { termEnabled } from "../src/term";

test("setTerminalHost keeps one machine's switch in settings.json, beside the other settings, and turns it back off", async () => {
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(P("settings.json")) ? readFileSync(P("settings.json"), "utf8") : null;
  const prevLocal = existsSync(P("config.local.toml")) ? readFileSync(P("config.local.toml"), "utf8") : null;
  try {
    writeFileSync(P("settings.json"), JSON.stringify({ media_days: 14 }));
    await setTerminalHost("box-1", true);
    await setTerminalHost("box-2", true);
    await setTerminalHost("../evil", true); // not a machine name: ignored
    expect(JSON.parse(readFileSync(P("settings.json"), "utf8"))).toEqual({ media_days: 14, terminal: { hosts: { "box-1": true, "box-2": true } } });
    expect(termEnabled(loadConfig(), "box-1")).toBe(true);
    expect(termEnabled(loadConfig(), "box-3")).toBe(false);
    await setTerminalHost("box-1", false);
    await setTerminalHost("box-2", false);
    expect(JSON.parse(readFileSync(P("settings.json"), "utf8"))).toEqual({ media_days: 14 });
    expect(termEnabled(loadConfig(), "box-1")).toBe(false);
    // a machine's own config.local.toml `enabled = false` beats the owner's switch; a shared config.toml default does not
    await setTerminalHost("box-1", true);
    expect(termEnabled(loadConfig(), "box-1")).toBe(true);
    writeFileSync(P("config.local.toml"), "[terminal]\nenabled = false\n");
    expect(termEnabled(loadConfig(), "box-1")).toBe(false);
  } finally {
    if (prevLocal === null) rmSync(P("config.local.toml"), { force: true }); else writeFileSync(P("config.local.toml"), prevLocal);
    if (prev === null) writeFileSync(P("settings.json"), "{}"); else writeFileSync(P("settings.json"), prev);
  }
});
