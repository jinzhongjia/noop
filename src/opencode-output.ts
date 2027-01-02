// OpenCode v2: its `run --format json` stream, and the config document Noop hands it (OPENCODE_CONFIG_CONTENT).
// No hub imports: the guest uses it too.
/** Read only completed assistant text events; tool output never appears here. */
export function opencodeMessage(event: any): string | undefined {
  if (event?.type === "text" && typeof event.part?.text === "string") return event.part.text;
}

/** OpenCode exits 0 even when a turn fails: the failure is an `error` event, not a non-zero exit. Without it classify
 *  saw an empty run and missed quota walls and auth failures. */
export function opencodeTurnError(event: any): string | undefined {
  if (event?.type !== "error") return undefined;
  const err = event.error;
  if (typeof err === "string") return err.trim() || undefined;
  // both: the type (`provider.auth`) is what classify can rely on, the message is what a person reads
  const message = typeof err?.message === "string" ? err.message.trim() : "";
  const type = typeof err?.type === "string" ? err.type.trim() : "";
  const base = [type, message].filter(Boolean).join(": ");
  if (!base) return undefined;
  let resetIso: string | undefined;
  const body = typeof err?.response?.body === "string" ? err.response.body : "";
  const m = body.match(/"resetsAt"\s*:\s*"([^"]+)"/);
  if (m) {
    const ms = Date.parse(m[1]!);
    if (Number.isFinite(ms) && ms > 0) resetIso = new Date(ms).toISOString();
  } else if (typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0 && err.retryAfterMs <= 45 * 86_400_000) {
    resetIso = new Date(Date.now() + err.retryAfterMs).toISOString();
  }
  if (resetIso && !base.includes(resetIso)) return `${base} (resets ${resetIso})`;
  return base;
}

/** A tool call event as a step for the run activity, plus its input for TodoWrite-style plan updates. */
export function opencodeStep(event: any): { name: string; input: any; id?: string } | undefined {
  if (event?.type !== "tool_use" || typeof event.part?.tool !== "string") return undefined;
  return { name: event.part.tool, input: event.part.state?.input, id: event.part.id };
}

export function opencodeMessages(raw: string): string {
  let seenError = "";
  return raw.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      const text = opencodeMessage(event);
      if (text) return [text];
      const failure = opencodeTurnError(event);
      if (!failure || failure === seenError) return [];
      seenError = failure;
      return [`ERROR: ${failure}`];
    } catch { return []; }
  }).join("\n\n");
}

/** OpenCode's built-in agents. A run starts on `build` and its `subagent` calls run on others. An agent's own
 *  `permission` overrides the top-level one (verified with 2.5.1: `agent.build.permission.shell: "allow"` in a user's
 *  config ran a command the top-level rules denied), so Noop's rules go on every agent as well as on top; being the
 *  last config document, they win over the user's and the project's. */
export const OPENCODE_AGENTS = ["build", "plan", "general", "explore"];
/** `agents` null: the user's and the project's agents could not be listed, so one of theirs (a custom `default_agent`,
 *  or a subagent `build` hands work to) could run without these rules. The run is then pinned to `build` and kept from
 *  handing off, instead of being stopped: a slow listing would otherwise stop every run. */
export function opencodePermissionDoc(permission: Record<string, unknown>, agents: string[] | null = OPENCODE_AGENTS) {
  const unknown = agents === null;
  const perm = unknown ? { ...permission, subagent: "deny" } : permission;
  return {
    ...(unknown ? { default_agent: "build" } : {}),
    permission: perm,
    agent: Object.fromEntries([...new Set([...OPENCODE_AGENTS, ...(agents ?? [])])].map((a) => [a, { permission: perm }])),
  };
}

import { spawnBounded } from "./spawn";

const agentsCache = new Map<string, { at: number; value: string[] | null }>();
const AGENTS_TTL_MS = 60_000;
/** Every agent OpenCode would offer in `cwd` (the built-ins plus the user's and the project's own), so none of them
 *  escapes the rules above. Spawned asynchronously (no blocking spawnSync) with a short TTL cache; null when it fails
 *  or OpenCode is missing. */
export async function opencodeAgents(cwd: string, env: Record<string, string | undefined> = process.env): Promise<string[] | null> {
  const key = `${cwd}\0${env.PATH ?? ""}`;
  const hit = agentsCache.get(key);
  if (hit && Date.now() - hit.at < AGENTS_TTL_MS) return hit.value;
  let value: string[] | null = null;
  try {
    const p = await spawnBounded(["opencode", "debug", "agents", "--standalone"], { cwd, env, timeoutMs: 15_000 });
    if (p.code === 0 && !p.timedOut) {
      const ids = (JSON.parse(p.out) as { id?: unknown }[]).map((a) => a?.id).filter((id): id is string => typeof id === "string" && !!id);
      value = [...new Set([...OPENCODE_AGENTS, ...ids])];
    }
  } catch { value = null; }
  agentsCache.set(key, { at: Date.now(), value });
  return value;
}
