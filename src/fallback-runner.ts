// Shared fallback-chain resolution and account iteration used by runner, brain and CLI flows:
// roleChain → hostAllowsCli && which → anyUsable → onAccounts (per-account failover starts inside onAccounts).
import { type Cfg, type FallbackRole, type FallbackStep, hostAllowsCli, roleChain, which as whichBin } from "./core";
import { type Account, accounts, onAccounts, resolvedModel, usable } from "./accounts";

export type FallbackChainOpts = {
  steps?: FallbackStep[];
  which?: (cli: string) => boolean;
  hostAllowed?: (cfg: Cfg, cli: string) => boolean;
};

export function resolveFallbackSteps(cfg: Cfg, role: FallbackRole, opts: FallbackChainOpts = {}): FallbackStep[] {
  const which = opts.which ?? whichBin;
  const hostAllowed = opts.hostAllowed ?? hostAllowsCli;
  return (opts.steps ?? roleChain(cfg, role)).filter((s) => hostAllowed(cfg, s.cli) && which(s.cli));
}

export function hasUsableAccount(cfg: Cfg, steps: FallbackStep[]): boolean {
  return steps.some((s) => {
    const model = resolvedModel(cfg, s.cli, s.model);
    return accounts(cfg, s.cli).some((a) => usable(a, model));
  });
}

/** Accounts of one step to try: all usable ones when any account in the chain is usable, else the first as a probe. */
export function candidateAccounts(cfg: Cfg, step: FallbackStep, anyUsable: boolean): Account[] {
  const list = accounts(cfg, step.cli);
  const model = resolvedModel(cfg, step.cli, step.model);
  return anyUsable ? list.filter((a) => usable(a, model)) : list.slice(0, 1);
}

/** Run attempt(step, account, model) over a role's fallback chain: steps with installed/allowed CLIs first, skipping
 *  cooling accounts when any is usable, with onAccounts handling quota/auth classification and parking. */
export async function runFallbackChain<T>(
  cfg: Cfg,
  role: FallbackRole,
  attempt: (step: FallbackStep, account: Account, model: string) => Promise<{ result: T | null; output: string }>,
  opts: FallbackChainOpts = {},
): Promise<T | null> {
  const steps = resolveFallbackSteps(cfg, role, opts);
  const anyUsable = hasUsableAccount(cfg, steps);
  for (const step of steps) {
    const model = resolvedModel(cfg, step.cli, step.model);
    const result = await onAccounts(cfg, step.cli, (a) => attempt(step, a, model), { onlyUsable: anyUsable, model: model || step.model });
    if (result !== null) return result;
  }
  return null;
}
