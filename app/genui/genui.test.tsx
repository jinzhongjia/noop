import { describe, expect, open, test } from "nsh/test";

const sentTexts = (app: Awaited<ReturnType<typeof open>>) => app.texts().filter((t) => t.startsWith("sent:")).map((t) => t.slice(5));

describe("generative UI cards", () => {
  test("draws data, layout and work components natively", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    const texts = app.texts();
    for (const t of ["Deploy v1.4", "Fleet", "Online", "mac", "busy", "Runs", "Build", "Ship", "first tab", "SQLite", "Recommended", "Parser"]) expect(texts).toContain(t);
    expect(texts).not.toContain("second tab");
    await app.press("id:genui-tab-1");
    expect(app.texts()).toContain("second tab");
  });

  test("a form validates, then sends its fields with the submit text and the card's mark", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    await app.press("text:Deploy to staging");
    expect(app.texts().some((t) => /Reason/.test(t) && /required|请填写/.test(t))).toBe(true);
    expect(sentTexts(app)).toEqual([]);
    await app.press("id:genui-opt-env-production");
    expect(app.texts()).toContain("Deploy to production");
    await app.type("id:genui-field-why", "hotfix");
    await app.press("text:Deploy to production");
    expect(sentTexts(app)[0]).toBe("Deploy to production\n- Environment: production\n- Reason: hotfix\n[ui:card0001 · Deploy v1.4]");
    expect(app.shows("id:genui-answered")).toBe(true);
  });

  test("a plan sends its approval with comments and skipped steps", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    await app.press("id:genui-plan-comment-0");
    await app.type("id:genui-plan-note-0", "keep it small");
    await app.press("id:genui-plan-skip-1");
    await app.press("id:genui-plan-submit");
    const [text] = sentTexts(app);
    expect(text.split("\n")[0]).toBe("Approve plan");
    expect(text).toMatch(/Parser.*keep it small/);
    expect(text).toMatch(/Docs/);
    expect(text).toMatch(/\[ui:card0002 · Plan\]$/);
  });

  test("state recomputes live, set-only buttons send nothing, a comparison picks an option", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    expect(app.texts()).toContain("$45");
    await app.press("text:+1");
    expect(app.texts()).toContain("$54");
    expect(sentTexts(app)).toEqual([]);
    await app.press("text:Buy");
    await app.press("id:genui-choose-0");
    const sent = sentTexts(app);
    expect(sent[0]).toMatch(/^Buy 6 seats\n- Seats: 6\n\[ui:/);
    expect(sent[1]).toMatch(/^Go with SQLite\n\[ui:/);
  });

  test("broken programs fall back, answered cards are records, decisions are never answered from a card", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    expect(app.texts().some((t) => /couldn’t be drawn|无法绘制/.test(t))).toBe(true);
    expect(app.texts().some((t) => /You replied: Yes|你的回复：Yes/.test(t))).toBe(true);
    expect(app.enabled("text:Yes")).toBe(false);
    await app.press("text:D-0012 A");
    expect(sentTexts(app)).toEqual([]);
    expect(app.texts().some((t) => /own card|自己的卡片/.test(t))).toBe(true);
    expect(app.enabled("text:Send")).toBe(false);
  });

  test("a button that sends text other than its label shows that text", async () => {
    const app = await open("./genui.fixture.tsx", { width: 900, height: 2400 });
    expect(app.texts().some((t) => /^(Sends: |发送：)Buy \d+ seats$/.test(t))).toBe(true);
  });
});
