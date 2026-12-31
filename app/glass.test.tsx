import { describe, expect, open, test } from "nsh/test";

// The composer, the pills over a conversation and the Merge button are glass. A fill over the material, or a tint close to solid, turns them
// into flat slabs, which has happened twice. Do not raise these limits to make a change pass: see docs/DESIGN.md.
const MAX_TINT = 0.8;
const MAX_BLUR_FILL = 0.8;

/** The alpha of `rgba(...)`, `#rrggbbaa`, the theme's `alpha()` (a `color-mix`) or `transparent`; any other color is solid. */
const alphaOf = (color?: string | null): number => {
  if (color == null || color === "transparent") return 0;
  const rgba = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color);
  if (rgba) return Number(rgba[1]);
  const mix = /^color-mix\(in srgb, \S+ ([\d.]+)%, transparent\)$/.exec(color);
  if (mix) return Number(mix[1]) / 100;
  return /^#[0-9a-f]{8}$/i.test(color) ? Number.parseInt(color.slice(7), 16) / 255 : 1;
};

type Styles = Record<string, { backgroundColor?: string; backdropFilter?: string; glassEffect?: string; glassTintColor?: string }>;

for (const colorScheme of ["dark", "light"] as const) describe(`the composer, pills and Merge are glass (${colorScheme})`, () => {
  test("Liquid Glass shows through a tint, with no fill over it", async () => {
    const app = await open("./fixtures/glass.tsx", { platform: "ios", colorScheme });
    const styles: Styles = JSON.parse(app.texts("id:liquid")[0]);
    expect(Object.keys(styles)).toHaveLength(7);
    for (const [name, style] of Object.entries(styles)) {
      expect([name, style.backgroundColor]).toEqual([name, "transparent"]);
      expect([name, /^(regular|clear)( interactive)?$/.test(style.glassEffect ?? "")]).toEqual([name, true]);
      expect([name, alphaOf(style.glassTintColor) <= MAX_TINT]).toEqual([name, true]);
    }
  });

  test("before Liquid Glass, a blur shows through the fill", async () => {
    const app = await open("./fixtures/glass.tsx", { platform: "ios", colorScheme });
    const styles: Styles = JSON.parse(app.texts("id:blur")[0]);
    expect(Object.keys(styles)).toHaveLength(7);
    for (const [name, style] of Object.entries(styles)) {
      expect([name, /blur\(/.test(style.backdropFilter ?? "")]).toEqual([name, true]);
      expect([name, alphaOf(style.backgroundColor) <= MAX_BLUR_FILL]).toEqual([name, true]);
    }
  });
});
