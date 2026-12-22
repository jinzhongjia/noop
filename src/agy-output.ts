// Antigravity CLI (`agy`) headless runs: its stream-json input and output, and the gates as its permission rules.
// No hub imports.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { wholeCommandRegex } from "./gate-match";

/** The user's Antigravity CLI settings file (model, permissions, trusted workspaces). */
export const agySettingsPath = (home = homedir()) => join(home, ".gemini", "antigravity-cli", "settings.json");

/** The prompt as the one stream-json input line `agy --input-format stream-json` reads. */
export const agyInput = (prompt: string) =>
  JSON.stringify({ event: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\n";

/** Claude Code gate rules as Antigravity `permissions.deny` entries. Its `command(regex:…)` matches the whole command
 *  line, anchored, and a compound `cd x && git push …` is one command to it (verified with agy 1.6.1), so each rule may
 *  match after any separator. MCP tools are `mcp(server/tool)`. Rules for other tools have no Antigravity form. */
export function agyDenies(rules: string[]): string[] {
  const out: string[] = [];
  for (const r of rules) {
    const re = wholeCommandRegex(r);
    if (re !== null) { out.push(`command(regex:${re})`); continue; }
    const mcp = r.match(/^mcp__([\w-]+?)(?:__([\w*-]+))?$/);
    if (mcp) out.push(`mcp(${mcp[1]}/${mcp[2] ?? "*"})`);
  }
  return out;
}

/** The session-only `--settings` document of a run: the user's own permission lists with the gates added to `deny`,
 *  so a `--settings` that replaces their `permissions` does not drop their rules. */
export function agySettings(denies: string[], settingsFile = agySettingsPath()): Record<string, unknown> {
  let perms: Record<string, unknown> = {};
  try { perms = JSON.parse(readFileSync(settingsFile, "utf8"))?.permissions ?? {}; } catch {}
  const own = Array.isArray(perms.deny) ? perms.deny.filter((d): d is string => typeof d === "string") : [];
  return { permissions: { ...perms, deny: [...own, ...denies.filter((d) => !own.includes(d))] } };
}

/** The model the user's Antigravity settings pick. */
export function agyModel(settingsFile = agySettingsPath()): string | undefined {
  try { const m = JSON.parse(readFileSync(settingsFile, "utf8"))?.model; return typeof m === "string" && m.trim() ? m.trim() : undefined; } catch { return undefined; }
}

export type AgyEvent = { text?: string; tool?: { name: string; input: unknown }; result?: string; error?: string };

/** What one output line says: streamed assistant text, a tool step starting, the final response, or a failure. */
export function agyEvent(e: any): AgyEvent {
  if (e?.event === "step_update") {
    const s = e.step_update ?? {};
    if (s.step_type === "agent_response" && typeof s.text_delta === "string") return { text: s.text_delta };
    if (s.step_type === "tool" && s.state === "ACTIVE" && s.tool_name) return { tool: { name: String(s.tool_name), input: s.tool_info?.parameters } };
    return {};
  }
  if (e?.event === "result") {
    const r = e.result ?? {};
    if (r.status && r.status !== "SUCCESS") return { error: String(r.error || r.status), result: typeof r.response === "string" ? r.response : undefined };
    return { result: typeof r.response === "string" ? r.response : "" };
  }
  return {};
}

/** The final response of a finished run's output, for one-shot callers, with a failed result's error after it (as
 *  OpenCode's are) so a quota or login failure with nothing on stderr still reads as one. */
export function agyMessages(raw: string): string {
  let streamed = "", result: string | undefined, error = "";
  for (const line of raw.split("\n")) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const ev = agyEvent(e);
    if (ev.text) streamed += ev.text;
    if (ev.result !== undefined) result = ev.result;
    if (ev.error) error = ev.error;
  }
  return [(result ?? streamed).trim(), error && `ERROR: ${error}`].filter(Boolean).join("\n\n");
}
