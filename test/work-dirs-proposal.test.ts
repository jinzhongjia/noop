// Work dirs sanitization, per-host resolution, settings persistence, and propose_work_dirs confirmation cards.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configuredWorkDirs,
  loadConfig,
  normalizeWorkDirList,
  P,
  readDoc,
  sanitizeWorkDir,
  sanitizeWorkDirs,
  workDirsFor,
} from "../src/core";
import { closeDecision, judge } from "../src/decisions";
import { formatConfigApplied } from "../src/cli";
import {
  applyApprovedConfig,
  expireConfigCards,
  isConfigCard,
  proposeModelConfig,
  proposeWorkDirs,
  PROPOSAL_SOURCE,
  PROPOSALS_PER_DAY,
  WORK_DIRS_PROPOSAL_SOURCE,
} from "../src/model-proposal";
import { localCheckout } from "../src/workspaces";
import { saveSettings } from "../src/server";
import { localStore, workDirsView } from "../src/brain";
import { runTool, toolsFor, writeOp } from "../cloud/src/tools";

const SET = () => P("settings.json");
const reset = () => {
  for (const d of ["open", "closed"]) for (const f of existsSync(P("decisions", d)) ? readdirSync(P("decisions", d)) : []) {
    if (!/^D-[A-Z]?\d+\.md$/.test(f)) continue;
    const source = readDoc(P("decisions", d, f)).meta.source;
    if (source === PROPOSAL_SOURCE || source === WORK_DIRS_PROPOSAL_SOURCE) rmSync(P("decisions", d, f));
  }
  rmSync(SET(), { force: true });
  mkdirSync(P("journal"), { recursive: true });
  mkdirSync(P("agents"), { recursive: true });
};
afterEach(reset);

test("sanitizeWorkDir accepts user repo paths and strips trailing slashes", () => {
  expect(sanitizeWorkDir("~/code")).toBe("~/code");
  expect(sanitizeWorkDir("  ~/src/repos  ")).toBe("~/src/repos");
  expect(sanitizeWorkDir("/opt/repos")).toBe("/opt/repos");
  expect(sanitizeWorkDir("/Users/alice/code")).toBe("/Users/alice/code");
  expect(sanitizeWorkDir("D:\\code")).toBe("D:\\code");
  expect(sanitizeWorkDir("D:\\code\\")).toBe("D:\\code");
  expect(sanitizeWorkDir("/opt/repos/")).toBe("/opt/repos");
  expect(sanitizeWorkDir("~/code///")).toBe("~/code");
});

test("sanitizeWorkDir rejects relative, traversal, control, root and sensitive paths", () => {
  const bad: unknown[] = [
    "", "   ", "code/foo", "./code", "../code", "~/code/../x", "~/../x", "/opt/../x", "/opt/./x",
    "~/co\nde", "~/co\x00de", "/", "~", "~/", "C:", "C:\\", "C:/", "C:foo",
    "/Users", "/home", "/Users/alice", "/home/alice", "/USERS/alice",
    "/Users/alice/.ssh", "/Users/alice/Library", "/home/bob/.noop",
    "/etc", "/etc/ssh", "/var/tmp", "/tmp", "/tmp/test-repos", "/usr/bin",
    "/private", "/private/var/folders/x/repo", "/private/etc/passwd", "/private/tmp/x",
    "/System/Library", "/Library/Caches", "/Applications", "/Volumes",
    "~/Library", "~/Library/Caches", "~/.ssh", "~/.gnupg", "~/.aws", "~/.config", "~/.noop", "~/.agent-hub",
    "C:\\Users\\alice", "C:\\Users\\alice\\.ssh", "C:\\Windows", "C:\\Windows\\System32",
    "//server/share", "\\\\server\\share",
    "~/" + "a".repeat(250), 42, null, undefined, {},
  ];
  for (const v of bad) expect([JSON.stringify(v), sanitizeWorkDir(v)]).toEqual([JSON.stringify(v), null]);
});

test("sanitizeWorkDirs deduplicates, caps at 8, fails closed and supports allowEmpty", () => {
  expect(sanitizeWorkDirs(["~/code", "~/code", "/opt/repos"])).toEqual(["~/code", "/opt/repos"]);
  expect(sanitizeWorkDirs([])).toBeNull();
  expect(sanitizeWorkDirs([], { allowEmpty: true })).toEqual([]);
  expect(sanitizeWorkDirs(["~/code", "/etc"])).toBeNull();
  expect(sanitizeWorkDirs("~/code")).toBeNull();
  expect(sanitizeWorkDirs(Array.from({ length: 9 }, (_, i) => `~/code${i}`))).toBeNull();
  expect(sanitizeWorkDirs(Array.from({ length: 8 }, (_, i) => `~/code${i}`))).toHaveLength(8);
});

test("configuredWorkDirs and workDirsFor resolve per host, then global, then ~/work", () => {
  expect(configuredWorkDirs({}, "box")).toEqual([]);
  expect(workDirsFor({}, "box")).toEqual(["~/work"]);
  const cfg = {
    resources: { work_dirs: ["~/code", "/opt/repos"] },
    fleet: { host_work_dirs: { box: ["/srv/repos"] } },
  };
  expect(configuredWorkDirs(cfg, "box")).toEqual(["/srv/repos"]);
  expect(workDirsFor(cfg, "box")).toEqual(["/srv/repos"]);
  expect(configuredWorkDirs(cfg, "mini")).toEqual(["~/code", "/opt/repos"]);
  expect(workDirsFor(cfg, "mini")).toEqual(["~/code", "/opt/repos"]);
  // read normalization keeps local paths (including /tmp and macOS /private/var), strips trailing slashes,
  // dedupes, ignores non-strings/control chars, and falls back from an empty host override to global
  const mixed = {
    resources: {
      work_dirs: ["/tmp/test-repos/", 42, "~/code/", "bad\npath", "~/code", "", "  ", "/private/var/folders/x/repo/", null],
    },
    fleet: { host_work_dirs: { box: [], mini: ["/tmp/mini/", "/tmp/mini", "/tmp/mini\\"] } },
  };
  expect(configuredWorkDirs(mixed, "box")).toEqual(["/tmp/test-repos", "~/code", "/private/var/folders/x/repo"]);
  expect(configuredWorkDirs(mixed, "mini")).toEqual(["/tmp/mini"]);
  expect(normalizeWorkDirList(["/", "C:\\", "/opt/repos///"])).toEqual(["/", "C:\\", "/opt/repos"]);
  expect(normalizeWorkDirList(["/etc", "/tmp/test-repos"])).toEqual(["/etc", "/tmp/test-repos"]);
});

test("localCheckout respects per-host fleet.host_work_dirs", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "noop-wd-")));
  const repo = join(home, "code", "web");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const cfg = {
    host: { name: "box" },
    resources: { work_dirs: [join(home, "work")] },
    fleet: { host_work_dirs: { box: [join(home, "code")] } },
  };
  expect(localCheckout("web", cfg)).toBe(repo);
  const other = { ...cfg, host: { name: "mini" } };
  expect(localCheckout("web", other)).not.toBe(repo);
});

test("saveSettings validates resources.work_dirs and fleet.host_work_dirs", async () => {
  reset();
  await saveSettings({
    resources: { work_dirs: ["~/code/", "~/code"] },
    fleet: { host_work_dirs: { box: ["/opt/repos"], "bad host": ["~/x"], ghost: ["/etc"] } },
  });
  let saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.resources).toEqual({ work_dirs: ["~/code"] });
  expect(saved.fleet).toEqual({ host_work_dirs: { box: ["/opt/repos"] } });

  reset();
  await saveSettings({ resources: { work_dirs: ["/etc"], scratch_dirs: ["~/scratch"] } });
  saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.resources).toEqual({ scratch_dirs: ["~/scratch"] });

  reset();
  await saveSettings({ fleet: { host_work_dirs: { box: ["~/code"], mini: ["/opt/a"] } } });
  await saveSettings({ fleet: { host_work_dirs: { box: null } } });
  saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.fleet).toEqual({ host_work_dirs: { mini: ["/opt/a"] } });
  await saveSettings({ fleet: { host_work_dirs: { mini: [] } } });
  saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.fleet).toBeUndefined();
});

test("write and proposal paths strictly reject unsafe paths that reads still normalize", async () => {
  const bad = [
    "/tmp/test-repos", "/private/var/folders/x/repo", "/private", "/Users/alice/.ssh", "/home/bob/.noop",
    "C:\\Users\\alice", "C:\\Users\\alice\\.ssh", "C:\\Windows", "//server/share", "\\\\server\\share",
  ];
  for (const p of bad) {
    reset();
    expect([p, sanitizeWorkDir(p)]).toEqual([p, null]);
    await saveSettings({ resources: { work_dirs: [p], scratch_dirs: ["~/scratch"] } });
    expect([p, JSON.parse(readFileSync(SET(), "utf8")).resources]).toEqual([p, { scratch_dirs: ["~/scratch"] }]);
    await saveSettings({ fleet: { host_work_dirs: { box: [p] } } });
    expect([p, JSON.parse(readFileSync(SET(), "utf8")).fleet]).toEqual([p, undefined]);
    const r: any = proposeWorkDirs({ dirs: [p], reason: "r" }, "h1", { resources: { work_dirs: ["~/code"] } } as any);
    expect([p, r.ok]).toEqual([p, false]);
  }
});

test("formatConfigApplied formats applied and failed config proposals in EN and ZH", () => {
  const cfgFile = P("config.toml");
  const prev = existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : null;
  const setLang = (lang: string) => { mkdirSync(P(), { recursive: true }); writeFileSync(cfgFile, `[owner]\nlanguage = "${lang}"\n`); };
  try {
    setLang("en");
    expect(formatConfigApplied("D-0001", "applied work_dirs (global)")).toBe("D-0001: applied work_dirs (global)");
    expect(formatConfigApplied("D-0001", "not applied")).toBe("D-0001: not applied");
    expect(formatConfigApplied("D-0001", "not applied: work_dirs changed since this card was opened; ask again"))
      .toBe("D-0001: not applied: work_dirs changed since this card was opened; ask again");
    setLang("zh");
    expect(formatConfigApplied("D-0001", "applied work_dirs (global)")).toBe("D-0001：已应用 work_dirs (global)");
    expect(formatConfigApplied("D-0001", "not applied")).toBe("D-0001：未应用");
    expect(formatConfigApplied("D-0001", "not applied: work_dirs changed since this card was opened; ask again"))
      .toBe("D-0001：未应用：work_dirs changed since this card was opened; ask again");
  } finally {
    if (prev !== null) writeFileSync(cfgFile, prev);
    else rmSync(cfgFile, { force: true });
  }
});

test("proposeWorkDirs opens a global card and only owner A applies it once", async () => {
  reset();
  const r: any = proposeWorkDirs({ dirs: ["~/code"], reason: "repos live in ~/code" }, "h1", loadConfig());
  expect(r.ok).toBe(true);
  expect(existsSync(SET())).toBe(false);
  const card = readDoc(P("decisions", "open", `${r.card}.md`));
  expect(card.meta.source).toBe(WORK_DIRS_PROPOSAL_SOURCE);
  expect(card.meta.config_scope).toBe("global");
  expect(JSON.parse(card.meta.config_patch)).toEqual({ kind: "work_dirs", dirs: ["~/code"] });
  expect(JSON.parse(card.meta.config_before)).toEqual([]);
  expect(card.meta.expires).toBeTruthy();
  expect(card.meta.question).toBeTruthy();
  expect(card.meta.options).toContain("A:");
  expect(card.body).toContain("repos live in ~/code");
  expect(card.body).toContain("~/code");
  expect(card.body).toContain("⇒");
  expect(card.body).toContain("global");

  // B changes nothing
  closeDecision(r.card, "B", "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1")).toBe("not applied");
  expect(existsSync(SET())).toBe(false);

  // non-owner answer changes nothing
  const asJudge: any = proposeWorkDirs({ dirs: ["~/code"], reason: "again" }, "h1", loadConfig());
  closeDecision(asJudge.card, "A", "judge");
  expect(await applyApprovedConfig(asJudge.card, "h1")).toBeNull();
  expect(existsSync(SET())).toBe(false);

  // expired card changes nothing
  const expired: any = proposeWorkDirs({ dirs: ["~/code"], reason: "expired" }, "h1", loadConfig());
  closeDecision(expired.card, "A", "owner(app)");
  expect(await applyApprovedConfig(expired.card, "h1", Bun.which, loadConfig(), Date.now() + 25 * 3600_000)).toContain("expired");
  expect(existsSync(SET())).toBe(false);

  // owner A applies once and marks config_applied
  const a: any = proposeWorkDirs({ dirs: ["~/code"], reason: "apply" }, "h1", loadConfig());
  closeDecision(a.card, "A", "owner(app)");
  expect(await applyApprovedConfig(a.card, "h1")).toBe("applied work_dirs (global)");
  expect(JSON.parse(readFileSync(SET(), "utf8")).resources.work_dirs).toEqual(["~/code"]);
  expect(configuredWorkDirs(loadConfig(), "h1")).toEqual(["~/code"]);
  expect(readDoc(P("decisions", "closed", `${a.card}.md`)).meta.config_applied).toBeTruthy();
  expect(await applyApprovedConfig(a.card, "h1")).toBeNull();
});

test("per-host proposals override one host and [] clears an existing override", async () => {
  reset();
  await saveSettings({ resources: { work_dirs: ["~/global"] } });
  const r: any = proposeWorkDirs({ dirs: ["/opt/repos"], host: "box", reason: "use /opt/repos on box" }, "h1", loadConfig(), ["h1", "box"]);
  expect(r.ok).toBe(true);
  const card = readDoc(P("decisions", "open", `${r.card}.md`));
  expect(card.meta.config_scope).toBe("host:box");
  expect(JSON.parse(card.meta.config_patch)).toEqual({ kind: "work_dirs", host: "box", dirs: ["/opt/repos"] });
  expect(JSON.parse(card.meta.config_before)).toBeNull();
  closeDecision(r.card, "A", "owner(app)");
  expect(await applyApprovedConfig(r.card, "h1")).toBe("applied work_dirs (box)");
  let saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.fleet.host_work_dirs.box).toEqual(["/opt/repos"]);
  let cfg = loadConfig();
  expect(workDirsFor(cfg, "box")).toEqual(["/opt/repos"]);
  expect(workDirsFor(cfg, "mini")).toEqual(["~/global"]);

  await saveSettings({ fleet: { host_work_dirs: { mini: ["/opt/mini"] } } });
  const clear: any = proposeWorkDirs({ dirs: [], host: "box", reason: "inherit global" }, "h1", loadConfig(), ["h1", "box", "mini"]);
  expect(clear.ok).toBe(true);
  closeDecision(clear.card, "A", "owner(app)");
  expect(await applyApprovedConfig(clear.card, "h1")).toBe("applied work_dirs (box)");
  saved = JSON.parse(readFileSync(SET(), "utf8"));
  expect(saved.fleet.host_work_dirs.box).toBeUndefined();
  expect(saved.fleet.host_work_dirs.mini).toEqual(["/opt/mini"]);
  cfg = loadConfig();
  expect(workDirsFor(cfg, "box")).toEqual(["~/global"]);
});

test("baseline drift, duplicates and no-op proposals are refused", async () => {
  reset();
  const r: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig());
  closeDecision(r.card, "A", "owner(app)");
  await saveSettings({ resources: { work_dirs: ["/opt/other"] } });
  expect(await applyApprovedConfig(r.card, "h1")).toBe("not applied: work_dirs changed since this card was opened; ask again");
  expect(JSON.parse(readFileSync(SET(), "utf8")).resources.work_dirs).toEqual(["/opt/other"]);

  reset();
  const first: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig());
  expect(first.ok).toBe(true);
  const dup: any = proposeWorkDirs({ dirs: ["/opt/repos"], reason: "r2" }, "h1", loadConfig());
  expect(dup.ok).toBe(false);
  expect(dup.error).toContain("already asks");
  const hostCard: any = proposeWorkDirs({ dirs: ["/opt/repos"], host: "box", reason: "r3" }, "h1", loadConfig());
  expect(hostCard.ok).toBe(true); // different scope

  reset();
  const noopGlobal: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", { resources: { work_dirs: ["~/code/"] } } as any);
  expect(noopGlobal.ok).toBe(false);
  expect(noopGlobal.error).toContain("already matches");
  const noopClear: any = proposeWorkDirs({ dirs: [], host: "box", reason: "r" }, "h1", {} as any);
  expect(noopClear.ok).toBe(false);
  expect(noopClear.error).toContain("no host-specific");
  const bad: any = proposeWorkDirs({ dirs: ["/etc"], reason: "r" }, "h1", {} as any);
  expect(bad.ok).toBe(false);
  const unknown: any = proposeWorkDirs({ dirs: ["~/code"], host: "ghost", reason: "r" }, "h1", {} as any, ["h1", "box"]);
  expect(unknown.ok).toBe(false);
  expect(unknown.error).toContain("unknown host");
});

test("daily proposal quota is shared between model and work_dirs proposals", () => {
  reset();
  const which = (b: string) => (b === "claude" || b === "opencode" || b === "devin" ? `/bin/${b}` : null);
  const steps = [{ cli: "opencode", model: "deepseek-v4.1-flash" }, { cli: "devin", model: "" }];
  for (const role of ["chat", "execution", "planner"]) {
    expect((proposeModelConfig({ role, steps, reason: "r" }, "h1", loadConfig(), which) as any).ok).toBe(true);
  }
  expect((proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig()) as any).ok).toBe(true);
  expect((proposeWorkDirs({ dirs: ["/opt/repos"], host: "box", reason: "r" }, "h1", loadConfig()) as any).ok).toBe(true);
  const over = proposeWorkDirs({ dirs: ["/opt/mini"], host: "mini", reason: "r" }, "h1", loadConfig()) as any;
  expect(over.ok).toBe(false);
  expect(over.error).toContain(`at most ${PROPOSALS_PER_DAY}`);
  reset();
});

test("expireConfigCards closes expired work_dirs cards", () => {
  reset();
  const r: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig());
  expect(expireConfigCards(Date.now() + 3600_000)).toEqual([]);
  expect(existsSync(P("decisions", "open", `${r.card}.md`))).toBe(true);
  expect(expireConfigCards(Date.now() + 25 * 3600_000)).toEqual([r.card]);
  expect(existsSync(P("decisions", "open", `${r.card}.md`))).toBe(false);
  expect(readDoc(P("decisions", "closed", `${r.card}.md`)).meta.answered_by).toBe("system");
  expect(existsSync(SET())).toBe(false);
});

test("work_dirs cards are config cards and the assistant cannot answer them", async () => {
  reset();
  const r: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig());
  expect(isConfigCard(r.card)).toBe(true);
  const st = localStore({ acts: { answer_decision: async () => ({ ok: true }) }, status: () => ({}), feed: () => [] });
  const res: any = await runTool(st, "answer_decision", { id: r.card, answer: "A" });
  expect(res.ok).toBe(false);
  expect(res.error).toContain("only the owner");
  closeDecision(r.card, "A", "owner(app)");
  expect(isConfigCard(r.card)).toBe(true);
  expect(isConfigCard("D-9999")).toBe(false);
});

test("brain tools include get_work_dirs and propose_work_dirs; MCP does not", async () => {
  const brain = toolsFor("brain").map((t) => t.name), mcp = toolsFor("mcp").map((t) => t.name);
  expect(brain).toContain("get_work_dirs");
  expect(brain).toContain("propose_work_dirs");
  expect(mcp).not.toContain("get_work_dirs");
  expect(mcp).not.toContain("propose_work_dirs");
  const cfg: any = {
    resources: { work_dirs: ["~/global"] },
    fleet: { host_work_dirs: { box: ["/opt/repos"], "bad host": ["~/x"] } },
  };
  expect(workDirsView(cfg, "box")).toEqual({
    global: ["~/global"],
    hosts: { box: ["/opt/repos"] },
    effective_here: { host: "box", dirs: ["/opt/repos"], using_default: false },
    note: expect.stringContaining("~/work"),
  });
  expect(workDirsView({} as any, "box").effective_here).toEqual({ host: "box", dirs: ["~/work"], using_default: true });
  const st = localStore({ acts: {}, status: () => ({}), feed: () => [], workDirs: () => workDirsView(cfg, "box") });
  const r: any = await runTool(st, "get_work_dirs", {});
  expect(r.ok).toBe(true);
  expect(r.data.hosts.box).toEqual(["/opt/repos"]);
  const unavailable: any = await runTool(localStore({ acts: {}, status: () => ({}), feed: () => [] }), "get_work_dirs", {});
  expect(unavailable.ok).toBe(false);
});

test("writeOp propose_work_dirs validates keys, reason, host and dirs", () => {
  const st = localStore({
    acts: {},
    status: () => ({ hosts: [{ host: "box" }] }),
    feed: () => [],
  });
  const bad: any[] = [
    { dirs: ["~/code"], reason: "r", extra: 1 },
    { dirs: ["~/code"] },
    { dirs: ["~/code"], host: "ghost", reason: "r" },
    { dirs: [], reason: "r" },
    { dirs: ["~/code"], host: "bad host", reason: "r" },
    { dirs: "~/code", reason: "r" },
    { dirs: Array(9).fill("~/code"), reason: "r" },
    { dirs: [42], reason: "r" },
  ];
  for (const a of bad) expect([JSON.stringify(a).slice(0, 60), typeof writeOp("propose_work_dirs", a, st)]).toEqual([JSON.stringify(a).slice(0, 60), "string"]);
  expect(writeOp("propose_work_dirs", { dirs: [" ~/code "], host: "box", reason: "why" }, st)).toEqual({
    tool: "propose_work_dirs", dirs: ["~/code"], host: "box", reason: "why",
  });
  expect(writeOp("propose_work_dirs", { dirs: [], host: "box", reason: "clear" }, st)).toEqual({
    tool: "propose_work_dirs", dirs: [], host: "box", reason: "clear",
  });
  expect(writeOp("propose_work_dirs", { dirs: ["~/code"], reason: "r".repeat(400) }, st)).toEqual({
    tool: "propose_work_dirs", dirs: ["~/code"], reason: "r".repeat(300),
  });
});

test("judge short-circuits work_dirs proposal cards with zero LLM calls", async () => {
  reset();
  const r: any = proposeWorkDirs({ dirs: ["~/code"], reason: "r" }, "h1", loadConfig());
  const logFile = P("logs", "runs", `${r.card}-judge.log`);
  rmSync(logFile, { force: true });
  const v = await judge(r.card, loadConfig());
  expect(v?.verdict).toBe("hold");
  expect(v?.reason).toContain("settings change");
  expect(existsSync(logFile)).toBe(false);
});
