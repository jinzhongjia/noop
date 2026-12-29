import { expect, open, test } from "nsh/test";

for (const platform of ["ios", "macos"] as const) {
  test(`${platform}: a failure is not shown as a success, and stays after a success would have gone`, async () => {
    const app = await open("./fixtures/settings-toast.tsx", { platform, width: platform === "ios" ? 390 : 900, height: 700 });
    await app.press("id:fail");
    await app.waitFor("id:settings-toast-failed");
    expect(app.shows("id:settings-toast-ok")).toBe(false);
    await app.wait(4000);
    expect(app.shows("id:settings-toast >> text:PR has merge conflicts.")).toBe(true);

    // The next result takes its place, with its own look and its own shorter time.
    await app.press("id:ok");
    await app.waitFor("id:settings-toast-ok");
    expect(app.shows("id:settings-toast-failed")).toBe(false);
    await app.wait(4000);
    expect(app.shows("id:settings-toast")).toBe(false);
  });
}

test("ios: swiping a failure up puts it away before its time", async () => {
  const app = await open("./fixtures/settings-toast.tsx", { platform: "ios", width: 390, height: 700 });
  await app.press("id:fail");
  await app.waitFor("id:settings-toast-failed");
  await app.wait(500);
  await app.drag("PR has merge conflicts.", { x: 0, y: -60 });
  await app.wait(1000);
  expect(app.shows("id:settings-toast")).toBe(false);
});
