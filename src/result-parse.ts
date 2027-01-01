// Parsing of the agent's structured result block and CLI failure markers (split out of runner.ts).
import type { Result } from "./prompt";

export function hasResultBlock(out: string): boolean {
  const blocks = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) {
    for (const text of [b, repairJson(b)]) if (parsed(text)) return true;
  }
  const bare = out.match(/\{[\s\S]*\}/);
  if (bare && (parsed(bare[0]) ?? parsed(repairJson(bare[0])))) return true;
  return false;
}

/** True only when a failed task appears caused by the CLI/API itself, not an agent intentionally reporting `status: "failed"`. */
export function isCliFailure(out: string, res: Result): boolean {
  if (res.status !== "failed") return false;
  if (!hasResultBlock(out)) return true;
  return /(?:^|\n)(?:ERROR: |\[exit \d+\]|\[stderr\])|\[claude_error=|\[api_error_status=/m.test(out);
}

export function parseResult(out: string): Result {
  const blocks = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) {
    for (const text of [b, repairJson(b)]) {
      const r = parsed(text);
      if (r) return r;
    }
  }
  // codex (and others) sometimes end the reply with a bare JSON object instead of a fenced block
  const bare = out.match(/\{[\s\S]*\}/);
  if (bare) {
    const r = parsed(bare[0]) ?? parsed(repairJson(bare[0]));
    if (r) return r;
  }
  return { status: "failed", summary: `agent returned no result block. tail: ${out.slice(-300)}` };
}

const RESULT_STATUSES = new Set<string>(["done", "needs_decision", "failed", "delegated", "waiting"]);

function parsed(text: string): Result | null {
  try {
    const r = JSON.parse(text);
    // Reject non-result JSON payloads (e.g. stderr `AGY_ERROR: {"status":"RESOURCE_EXHAUSTED",...}`) so
    // callers see status="failed" and run classify() for quota cooldown and account failover.
    if (typeof r?.status !== "string" || !RESULT_STATUSES.has(r.status)) return null;
    // a model may omit the summary (e.g. a menu run that only dispatches followups); never show "undefined" to the owner
    if (typeof r.summary !== "string" || !r.summary.trim()) {
      const titles = Array.isArray(r.followups) ? r.followups.map((f: { title?: string }) => f?.title).filter(Boolean) : [];
      r.summary = titles.length ? `Dispatched ${titles.length}: ${titles.join("; ")}` : `(${r.status}, no summary)`;
    }
    return r;
  } catch { return null; }
}

/** Models occasionally put a literal line break, a bare `"` or a lone backslash inside a JSON string, or a stray word between members. Keep the text, make the block parseable.
 * A `"` inside a string is a stray quote unless the next non-space character can follow a value (`:`, `,`, `}`, `]`, end). */
function repairJson(json: string): string {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (escaped) { out += c; escaped = false; continue; }
    if (c === "\\") {
      // a lone backslash, e.g. a Windows path like `D:\`, is not a JSON escape: keep it as a literal backslash
      if (inString && !/["\\/bfnrtu]/.test(json[i + 1] ?? "")) { out += "\\\\"; continue; }
      out += c; escaped = true; continue;
    }
    if (c === '"') {
      if (!inString) { inString = true; out += c; continue; }
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      const next = json[j] ?? "";
      if (next === "" || next === "," || next === ":" || next === "}" || next === "]") { inString = false; out += c; }
      else out += '\\"';
      continue;
    }
    if (!inString && /[A-Za-z_]/.test(c)) {
      // a stray bare word between members (codex wrote `"…",\n tml "channels"` in T-2208) is noise: drop it,
      // keeping the JSON literals and a number's exponent
      const word = /^[A-Za-z_]+/.exec(json.slice(i))![0];
      if (/^(true|false|null)$/.test(word) || /[\d.]$/.test(out)) out += word;
      i += word.length - 1;
      continue;
    }
    if (inString && c === "\n") out += "\\n";
    else if (inString && c === "\r") out += "\\r";
    else if (inString && c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

/** A one-shot answer (router, judge) on Antigravity or Devin, which have no read-only flag: Antigravity headless
 *  without --dangerously-skip-permissions refuses every tool that needs a permission, and Devin runs under a hook
 *  that refuses every tool. Null for the other CLIs. */
/** The deadline of a one-shot call. SIGTERM first: acp-run then stops its agent CLI, which a SIGKILL to acp-run alone
 *  left running and holding the stderr pipe, so the reads below never ended. SIGKILL 5 s later, and 5 s after that
 *  `gaveUp` resolves, so the caller stops waiting on pipes a stray process still holds and its fallback and cleanup run. */
