// propose_model_config: the assistant can only open a card; the owner's answer A is what changes settings.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DATA, P, loadConfig, readDoc, roleChain } from "../src/core";
import { closeDecision, ignoreDecision, judge } from "../src/decisions";
import { applyApprovedConfig, expireConfigCards, proposeModelConfig, PROPOSAL_SOURCE } from "../src/model-proposal";
import { localStore } from "../src/brain";
import { runTool, toolsFor } from "../cloud/src/tools";

const SET = () => P("settings.json");
const reset = () => {
  for (const d of ["open", "closed"]) for (const f of existsSync(P("decisions", d)) ? require("node:fs").readdirSync(P("decisions", d)) : []) if (/^D-[A-Z]?\d+\.md$/.test(f) && readDoc(P("decisions", d, f)).meta.source === PROPOSAL_SOURCE) rmSync(P("decisions", d, f));
  rmSync(SET(), { force: true }); mkdirSync(P("journal"), { recursive: true }); mkdirSync(P("agents"), { recursive: true });
};
const which = (b: string) => (b === "claude" || b === "opencode" || b === "devin" ? `/bin/${b}` : null);
const cfg = () => loadConfig();
const refused = (r: any) => !r.ok || r.data?.ok === false;
const steps = [{ cli: "opencode", model: "deepseek-v4.1-flash" }, { cli: "devin", model: "" }];

test("a proposal opens a card and leaves settings.json untouched", async () => {
  reset(); mkdirSync(DATA, { recursive: true });
  writeFileSync(SET(), '{"theme":"x"}\n');
  const before = readFileSync(SET(), "utf8");
  const r: any = proposeModelConfig({ role: "chat", steps, reason: "claude is rate limited" }, "h1", cfg(), which);
  expect(r.ok).toBe(true);
  expect(readFileSync(SET(), "utf8")).toBe(before);
  const card = readDoc(P("decisions", "open", `${r.card}.md`));
  expect(card.meta.source).toBe(PROPOSAL_SOURCE);
  expect(card.body).toContain("opencode/deepseek-v4.1-flash → devin/default"); // the after
  expect(card.body).toContain("claude/"); // the before
  expect(card.body).toContain("claude is rate limited");
  expect(JSON.parse(card.meta.config_patch)).toEqual({ chat: steps });
  // proposing the same thing again never rewrites the card the owner is looking at
  const again: any = proposeModelConfig({ role: "chat", steps: [steps[0]], reason: "again" }, "h1", cfg(), which);
  expect(again.ok).toBe(false);
  expect(JSON.parse(readDoc(P("decisions", "open", `${r.card}.md`)).meta.config_patch)).toEqual({ chat: steps });
  // declining or ignoring changes nothing
  ignoreDecision(r.card, "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1", which)).toBe("not applied");
  expect(readFileSync(SET(), "utf8")).toBe(before);
});

test("owner answer A applies the patch through saveSettings; B does not", async () => {
  reset();
  const a: any = proposeModelConfig({ role: "judge", steps, reason: "r" }, "h1", cfg(), which);
  closeDecision(a.card, "B", "owner(app)");
  expect(await applyApprovedConfig(a.card, "h1", which)).toBe("not applied");
  expect(existsSync(SET())).toBe(false);
  const b: any = proposeModelConfig({ role: "judge", steps, reason: "r" }, "h1", cfg(), which);
  closeDecision(b.card, "A", "owner(app)");
  expect(await applyApprovedConfig(b.card, "h1", which)).toBe("applied judge");
  expect(roleChain(cfg(), "judge")).toEqual(steps);
  expect(await applyApprovedConfig(b.card, "h1", which)).toBeNull(); // not applied twice
});

test("only an owner answer applies: the judge, the system and the assistant do not", async () => {
  reset();
  const r: any = proposeModelConfig({ role: "planner", steps, reason: "r" }, "h1", cfg(), which);
  expect((await judge(r.card, cfg()))?.verdict).toBe("hold"); // no model is even asked
  const asJudge: any = r;
  closeDecision(asJudge.card, "A", "judge");
  expect(await applyApprovedConfig(r.card, "h1", which)).toBeNull();
  expect(existsSync(SET())).toBe(false);
  // the assistant's own answer_decision tool is refused for these cards
  const o: any = proposeModelConfig({ role: "planner", steps, reason: "r2" }, "h1", cfg(), which);
  const st = localStore({ acts: { answer_decision: async () => ({ ok: true }) }, status: () => ({}), feed: () => [] });
  const res: any = await runTool(st, "answer_decision", { id: o.card, answer: "A" });
  expect(res.ok).toBe(false);
  expect(res.error).toContain("only the owner");
});

test("unanswered proposals expire after 24 h with nothing changed", () => {
  reset();
  const r: any = proposeModelConfig({ role: "chat", steps, reason: "r" }, "h1", cfg(), which);
  expect(expireConfigCards(Date.now() + 3600_000)).toEqual([]);
  expect(expireConfigCards(Date.now() + 25 * 3600_000)).toEqual([r.card]);
  expect(existsSync(P("decisions", "open", `${r.card}.md`))).toBe(false);
  expect(readDoc(P("decisions", "closed", `${r.card}.md`)).meta.answered_by).toBe("system");
  expect(existsSync(SET())).toBe(false);
});

test("non-whitelisted input is refused and opens no card", async () => {
  reset();
  const st = localStore({ acts: { propose_model_config: async (op) => proposeModelConfig(op, "h1", cfg(), which) }, status: () => ({}), feed: () => [] });
  expect(toolsFor("brain").some((t) => t.name === "propose_model_config")).toBe(true);
  expect(toolsFor("mcp").some((t) => t.name === "propose_model_config")).toBe(false);
  const open = () => (existsSync(P("decisions", "open")) ? require("node:fs").readdirSync(P("decisions", "open")) : []).filter((f: string) => readDoc(P("decisions", "open", f)).meta.source === PROPOSAL_SOURCE).length;
  const bad: any[] = [
    { role: "chat", steps, reason: "r", token: "x" },                                  // extra key
    { role: "chat", steps, reason: "r", claude_accounts: [] },                         // settings key
    { role: "nope", steps, reason: "r" },                                              // unknown role
    { role: "chat", steps: [{ cli: "evil", model: "" }], reason: "r" },                // unknown cli
    { role: "chat", steps: [{ cli: "claude", model: "x".repeat(200) }], reason: "r" }, // long model
    { role: "chat", steps: [{ cli: "claude", model: "m", api_key: "sk-1" }], reason: "r" }, // extra key in a step
    { role: "chat", steps: Array(7).fill({ cli: "claude", model: "a" }), reason: "r" },
    { role: "chat", steps, cli: "claude", enabled: false, reason: "r" },               // both forms
    { cli: "claude", reason: "r" },                                                    // no enabled
    { role: "chat", steps },                                                           // no reason
  ];
  for (const a of bad) expect([JSON.stringify(a).slice(0, 60), refused(await runTool(st, "propose_model_config", a))]).toEqual([JSON.stringify(a).slice(0, 60), true]);
  // every chain would lose its only installed CLI
  expect(refused(await runTool(st, "propose_model_config", { role: "chat", steps: [{ cli: "codex", model: "" }], reason: "r" }))).toBe(true); // codex not installed here
  expect(open()).toBe(0);
  expect(existsSync(SET())).toBe(false);
});

test("a CLI switch becomes a change to every chain; the card shows no secrets", async () => {
  reset();
  const r: any = proposeModelConfig({ cli: "devin", enabled: false, reason: "no quota" }, "h1", cfg(), which);
  expect(r.ok).toBe(true);
  const card = readDoc(P("decisions", "open", `${r.card}.md`));
  const patch = JSON.parse(card.meta.config_patch);
  expect(Object.keys(patch).sort()).toEqual(["chat", "execution", "judge", "planner"]);
  for (const chain of Object.values<any>(patch)) expect(chain.some((s: any) => s.cli === "devin")).toBe(false);
  closeDecision(r.card, "A", "owner(app)");
  await applyApprovedConfig(r.card, "h1", which);
  for (const role of ["chat", "execution", "planner", "judge"] as const) expect(roleChain(cfg(), role).some((s) => s.cli === "devin")).toBe(false);
  expect(readFileSync(SET(), "utf8")).not.toMatch(/token|api_key|claude_accounts/);
  // turning it on again adds it back; a no-op is refused
  expect((proposeModelConfig({ cli: "devin", enabled: false, reason: "r" }, "h1", cfg(), which) as any).ok).toBe(false);
  expect((proposeModelConfig({ cli: "devin", enabled: true, reason: "r" }, "h1", cfg(), which) as any).ok).toBe(true);
  reset();
});

test("a forged patch on a card is cleaned again at apply time", async () => {
  reset();
  const r: any = proposeModelConfig({ role: "chat", steps, reason: "r" }, "h1", cfg(), which);
  const f = P("decisions", "open", `${r.card}.md`);
  const { meta, body } = readDoc(f);
  require("../src/core").writeDoc(f, { ...meta, config_patch: JSON.stringify({ chat: [{ cli: "evil", model: "" }], claude_accounts: { a: 1 } }) }, body);
  closeDecision(r.card, "A", "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1", which)).toContain("not applied");
  expect(existsSync(SET())).toBe(false);
  reset();
});

test("approval re-checks expiry, installed CLIs and the baseline chain", async () => {
  reset();
  const open = () => proposeModelConfig({ role: "judge", steps, reason: "r" }, "h1", cfg(), which) as any;
  let r = open(); closeDecision(r.card, "A", "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1", which, cfg(), Date.now() + 25 * 3600_000)).toContain("expired");
  expect(existsSync(SET())).toBe(false);
  reset(); r = open(); closeDecision(r.card, "A", "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1", (b) => (b === "claude" ? "/bin/claude" : null))).toContain("no installed CLI");
  expect(existsSync(SET())).toBe(false);
  reset(); r = open(); closeDecision(r.card, "A", "owner(app)");
  writeFileSync(SET(), JSON.stringify({ fallbacks: { judge: [{ cli: "claude", model: "new-setting" }] } }));
  expect(await applyApprovedConfig(r.card, "h1", which)).toContain("changed since");
  reset();
});

test("proposal validation: unknown or uninstalled CLIs", () => {
  reset();
  expect((proposeModelConfig({ cli: "evil", enabled: true, reason: "r" }, "h1", cfg(), which) as any).ok).toBe(false);
  expect((proposeModelConfig({ cli: "codex", enabled: true, reason: "r" }, "h1", cfg(), which) as any).ok).toBe(false);
  expect((proposeModelConfig({ role: "chat", steps: [{ cli: "claude", model: "" }, { cli: "codex", model: "" }], reason: "r" }, "h1", cfg(), which) as any).ok).toBe(false);
  reset();
});
