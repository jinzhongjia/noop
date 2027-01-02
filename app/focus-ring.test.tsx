import { expect, open, test } from "nsh/test";

for (const platform of ["macos", "linux", "windows"] as const) {
  test(`the control a dialog focuses as it opens shows the ring for the keyboard only (${platform})`, async () => {
    const app = await open("./focus-ring.fixture.tsx", { width: 600, height: 400, platform });
    const edge = (id: string) => app.viewStyle(`id:${id}`)?.borderColors?.[0];
    await app.press("id:open");
    await app.waitFor("id:first");
    const [first, second] = [edge("first"), edge("second")];
    expect(first?.endsWith("00")).toBe(true);
    // the dialog did focus its first control: Tab goes on to the second, which shows the ring
    await app.keyboard.press("Tab");
    await app.waitUntil(() => edge("second") !== second);
    expect(edge("first")).toBe(first);
    await app.keyboard.press("Shift+Tab");
    await app.waitUntil(() => edge("first") !== first);
    expect(edge("second")).toBe(second);
  });
}
