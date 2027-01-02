// Fallback chains and CLI selection policy (split out of core.ts).
import { type Cfg, loadConfig } from "./config";
import { AGENT_CLIS, hostClis, hostAllowsCli, which } from "./fleet";

export type FallbackRole = "chat" | "execution" | "planner" | "judge";
export const FALLBACK_ROLES: FallbackRole[] = ["chat", "execution", "planner", "judge"];
export type FallbackStep = { cli: string; model: string };
export type FallbacksMap = Record<FallbackRole, FallbackStep[]>;

export const DEFAULT_LIGHT_AGENTS = ["chief-of-staff", "dispatcher", "ops-watcher"] as const;

/** Agents that run light tasks on the fast model unless the owner overrides the list. */
export function lightAgents(cfg: Cfg): string[] {
  if (Array.isArray(cfg.clis?.light_agents))
    return cfg.clis.light_agents.map((a: unknown) => String(a ?? "").trim()).filter(Boolean);
  return [...DEFAULT_LIGHT_AGENTS];
}

/** Whether a task uses the light execution tier: the owner can disable it, heavy/hard tasks stay normal, and
 *  explicit weight/difficulty "light" or the configured light agents opt in. */
export function isLightTask(meta: Record<string, string> | undefined, cfg: Cfg): boolean {
  if (!meta || cfg.clis?.light_tier === false) return false;
  if (meta.difficulty === "hard" || meta.weight === "heavy") return false;
  if (meta.weight === "light" || meta.difficulty === "light") return true;
  return lightAgents(cfg).includes(meta.agent ?? "");
}

const MODEL_ID_RE = /^[\w.:/@+-]{0,80}$/;
const DEFAULT_FAST: FallbackStep[] = [
  { cli: "claude", model: "claude-haiku-5-5" },
  { cli: "codex", model: "gpt-6-luna" },
  { cli: "agy", model: "" },
  { cli: "opencode", model: "" },
  { cli: "devin", model: "" },
];

/** Clean and deduplicate a fallback step list from settings or config. Returns null when nothing valid remains. */
export function cleanFallbackSteps(raw: unknown, opts?: { uniqueCli?: boolean }): FallbackStep[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: FallbackStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const cli = String((item as { cli?: unknown }).cli ?? "").trim();
    const modelRaw = (item as { model?: unknown }).model;
    const model = modelRaw == null ? "" : String(modelRaw).trim();
    if (!AGENT_CLIS.includes(cli) || !MODEL_ID_RE.test(model)) continue;
    const key = opts?.uniqueCli ? cli : `${cli}\0${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ cli, model });
    if (out.length >= 12) break;
  }
  return out.length ? out : null;
}

/** The default fallback chain for a role, honoring legacy config.toml fields when present. */
export function defaultFallbackChain(cfg: Cfg, role: FallbackRole): FallbackStep[] {
  if (role === "execution") {
    const pref = Array.isArray(cfg.clis?.preference) ? cfg.clis.preference.map(String).filter((c: string) => AGENT_CLIS.includes(c)) : [];
    const order = [...new Set([...pref, ...AGENT_CLIS])];
    return order.map((cli) => ({
      cli,
      model: typeof cfg.clis?.[cli]?.model === "string" ? cfg.clis[cli].model.trim() : (cli === "claude" ? "claude-opus-5-5" : ""),
    }));
  }
  if (role === "planner") {
    const rCli = String(cfg.router?.cli ?? "");
    if (AGENT_CLIS.includes(rCli)) {
      const m = typeof cfg.router?.model === "string" && cfg.router.model.trim()
        ? cfg.router.model.trim()
        : (rCli === "claude" ? "claude-haiku-5-5" : rCli === "codex" ? "gpt-6-luna" : "");
      return [{ cli: rCli, model: m }, ...DEFAULT_FAST.filter((s) => s.cli !== rCli).map((s) => ({ ...s }))];
    }
    return DEFAULT_FAST.map((s) => ({ ...s }));
  }
  if (role === "judge") {
    const primary = AGENT_CLIS.includes(String(cfg.judge?.cli)) ? String(cfg.judge.cli) : "claude";
    const m = typeof cfg.judge?.model === "string" && cfg.judge.model.trim()
      ? cfg.judge.model.trim()
      : (primary === "claude" ? "claude-opus-5-5" : "");
    return [
      { cli: primary, model: m },
      ...AGENT_CLIS.filter((c) => c !== primary).map((c) => ({ cli: c, model: c === "claude" ? "claude-opus-5-5" : "" })),
    ];
  }
  // chat
  const routerCli = AGENT_CLIS.includes(String(cfg.router?.cli)) ? String(cfg.router.cli) : "claude";
  const primaryModel = typeof cfg.router?.model === "string" && cfg.router.model.trim()
    ? cfg.router.model.trim()
    : (routerCli === "claude" ? "claude-haiku-5-5" : routerCli === "codex" ? "gpt-6-luna" : "");
  const sameFallbacks = Array.isArray(cfg.router?.fallback)
    ? cfg.router.fallback.map(String).map((s: string) => s.trim()).filter(Boolean)
    : (routerCli === "claude" ? ["claude-sonnet-5-5"] : []);
  const raw: FallbackStep[] = [
    { cli: routerCli, model: primaryModel },
    ...sameFallbacks.map((model: string) => ({ cli: routerCli, model })),
    ...DEFAULT_FAST.filter((s) => s.cli !== routerCli).map((s) => ({ ...s })),
  ];
  return cleanFallbackSteps(raw) ?? DEFAULT_FAST.map((s) => ({ ...s }));
}

export function roleChain(cfg: Cfg, role: FallbackRole): FallbackStep[] {
  // same-CLI model fallbacks are allowed when the configured models are distinct; callers that need distinct CLIs
  // (executionClis, executionModel, saveSettings) dedupe by CLI themselves
  return cleanFallbackSteps(cfg.fallbacks?.[role]) ?? defaultFallbackChain(cfg, role);
}

export function effectiveFallbacks(cfg: Cfg): FallbacksMap {
  return {
    chat: roleChain(cfg, "chat"),
    execution: roleChain(cfg, "execution"),
    planner: roleChain(cfg, "planner"),
    judge: roleChain(cfg, "judge"),
  };
}

export function defaultFallbacks(cfg: Cfg): FallbacksMap {
  return {
    chat: defaultFallbackChain(cfg, "chat"),
    execution: defaultFallbackChain(cfg, "execution"),
    planner: defaultFallbackChain(cfg, "planner"),
    judge: defaultFallbackChain(cfg, "judge"),
  };
}

export function executionClis(cfg: Cfg): string[] {
  return [...new Set(roleChain(cfg, "execution").map((s) => s.cli))];
}

/** The fast fallback chain for light tasks: explicit `fallbacks.execution_light`, else each execution CLI's
 *  planner-chain fast model (then DEFAULT_FAST) when one is named, keeping the execution model otherwise. */
export function lightChain(cfg: Cfg): FallbackStep[] {
  const custom = cleanFallbackSteps(cfg.fallbacks?.execution_light, { uniqueCli: true });
  if (custom) return custom;
  const planner = roleChain(cfg, "planner");
  return roleChain(cfg, "execution").map((step) => {
    const fast = planner.find((s) => s.cli === step.cli) ?? DEFAULT_FAST.find((s) => s.cli === step.cli);
    const model = fast?.model?.trim();
    return { cli: step.cli, model: model ? model : step.model };
  });
}

export function executionModel(cfg: Cfg, cli: string, meta?: Record<string, string>): string {
  if (meta && isLightTask(meta, cfg)) {
    const entry = lightChain(cfg).find((s) => s.cli === cli);
    if (entry) return entry.model;
  }
  const custom = cleanFallbackSteps(cfg.fallbacks?.execution, { uniqueCli: true });
  const entry = custom?.find((s) => s.cli === cli);
  if (entry) return entry.model;
  return typeof cfg.clis?.[cli]?.model === "string" ? cfg.clis[cli].model.trim() : (cli === "claude" ? "claude-opus-5-5" : "");
}

/** Which CLI runs a task, strongest first:
 *  0. a Slack/Discord task: the order in Settings → Slack / Discord, when one is set;
 *  1. a CLI pinned on the task itself (`noop add --cli …`, a routine's `cli`): the owner naming one for this task;
 *  2. the owner's per-member config (Settings → Members → `clis.agents`): policy for that agent, not a suggestion;
 *  3. `cli_hint`, what the planner (an AI call, see planInbox) suggested for this task — a hint, so it may not
 *     override policy. It used to be written into `cli`, which made every planned task look owner-pinned;
 *  4. otherwise the execution fallback chain's CLIs in order.
 *  The per-member config is checked before the hint on purpose: an owner who sets a member to codex-only in the app
 *  must not have that silently undone by the planner picking Claude for a task it calls "hard". */
export function allowedClis(meta: Record<string, string>, cfg: Cfg): string[] {
  const watch = watchOrder(meta, cfg);
  if (watch.length) return watch;
  if (meta.cli && meta.cli !== "auto") return [meta.cli];
  const own = cliPolicy(meta, cfg);
  if (own) return own;
  if (AGENT_CLIS.includes(meta.cli_hint ?? "")) return [meta.cli_hint!];
  return executionClis(cfg);
}

/** The order in Settings → Slack / Discord for the tasks that handle their messages (and Discord's digest), else [].
 *  Read from the settings by the task's source, not copied onto the task: a change also reaches one already waiting. */
export function watchOrder(meta: Record<string, string>, cfg: Cfg): string[] {
  const source = (meta.source ?? "").replace(/^approved:/, "");
  if (source === "routine:slack-watch") return watchClis(cfg.slack?.cli);
  if (source === "routine:discord-watch" || source === "routine:discord-digest") return watchClis(cfg.discord?.cli);
  return [];
}

/** The CLIs the owner allows for this task, in order, or null when no setting says: the Slack / Discord setting for
 *  their tasks, else the member's own (Settings → Members → `clis.agents`). */
export function cliPolicy(meta: Record<string, string>, cfg: Cfg): string[] | null {
  const watch = watchOrder(meta, cfg);
  if (watch.length) return watch;
  const per = cfg.clis?.agents?.[meta.agent || "lead"];
  return Array.isArray(per) && per.length ? per : null;
}

/** What the planner may write back about the CLI: only a `cli_hint`, and only when the task is not pinned and its
 *  agent has no per-member policy — either of those would overrule the suggestion anyway.
 *  `available` is the set of CLIs installed on some online host (see fleetClis): a hint naming a CLI no machine has
 *  would narrow allowedClis to a CLI nobody can run, and the task would sit in the inbox forever. */
export function cliHintPatch(meta: Record<string, string>, per: unknown, suggestion: unknown, available: string[]): Record<string, string> {
  const pinned = meta.cli && meta.cli !== "auto";
  const hint = typeof suggestion === "string" && AGENT_CLIS.includes(suggestion) ? suggestion : "";
  if (pinned || (Array.isArray(per) && per.length) || !hint || !available.includes(hint)) return {};
  return { cli_hint: hint };
}

/** The known agent CLIs in a list, in its order, each once. */
export const cliOrder = (v: unknown): string[] => Array.isArray(v) ? [...new Set(v.map((c) => String(c).trim()))].filter((c) => AGENT_CLIS.includes(c)) : [];
/** Settings → Slack / Discord `cli`: the CLIs their tasks run on, first choice first; empty = the member's own order.
 *  settings.json written before the app had this setting holds one name: "codex" could still fall back to Claude. */
export const watchClis = (v: unknown): string[] => (v === "codex" ? ["codex", "claude"] : cliOrder(typeof v === "string" ? [v] : v));
/** How a CLI is called in the app and in notices. */
export const cliName = (cli: string) => CLI_NAMES[cli] ?? cli;
const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", devin: "Devin", agy: "Antigravity" };

/** The agent CLIs installed on at least one of these hosts, read from their `cli:*` caps. */
export function fleetClis(caps: string[][]): string[] {
  return AGENT_CLIS.filter((c) => caps.some((cs) => cs.includes(`cli:${c}`)));
}

/** May quota/login failover switch this task to `cli`? Not when the owner's order (see cliPolicy) leaves that CLI out:
 *  a member set to ["claude"] waits for Claude instead of silently running on Codex. Without one any CLI may take
 *  over, as before. */
export function failoverAllowed(meta: Record<string, string>, cfg: Cfg): (cli: string) => boolean {
  const own = cliPolicy(meta, cfg);
  return (cli) => !own || own.includes(cli);
}

export function chooseCli(meta: Record<string, string>, cfg: Cfg): string | null {
  return allowedClis(meta, cfg).find((c) => hostAllowsCli(cfg, c) && which(c)) ?? null;
}
