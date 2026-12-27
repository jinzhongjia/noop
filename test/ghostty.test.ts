// EXPERIMENT (T-0086): libghostty-vt (embedded wasm) snapshot round trip.
import { expect, test } from "bun:test";
import { TermScreen } from "../app/term-screen";
import { GhosttyScreen } from "../src/ghostty";

const setup = () => {
  const g = GhosttyScreen.open(100, 30)!;
  const direct = new TermScreen(100, 30);
  const feed = (s: string) => { const b = new TextEncoder().encode(s); g.write(b); direct.write(b); };
  const restore = () => { const r = new TermScreen(100, 30); r.write("\x1bc"); r.write(g.snapshot()!); return r; };
  return { g, direct, feed, restore };
};
const vis = (s: TermScreen) => JSON.stringify(s.visible());

test("snapshot restores scrollback, colours, styles and the cursor exactly", () => {
  const { g, direct, feed, restore } = setup();
  for (let i = 0; i < 60; i++) feed(`line ${i}\r\n`);
  feed("\x1b[1;31mred\x1b[0m \x1b[48;5;21mbg\x1b[0m \x1b[4munder\x1b[0m\r\n\x1b[10;20Hat-cursor");
  const r = restore();
  expect(vis(r)).toBe(vis(direct));
  expect(r.cursor).toEqual(direct.cursor);
  g.free();
});

test("snapshot restores the alternate screen and keyboard/cursor modes, and leaving it", () => {
  const { g, direct, feed, restore } = setup();
  for (let i = 0; i < 40; i++) feed(`shell ${i}\r\n`);
  feed("\x1b[?1049h\x1b[2J\x1b[H\x1b[7mVIM\x1b[0m\x1b[5;5Hbody\x1b[?25l\x1b[?1h\x1b=");
  let r = restore();
  expect([r.altScreen, r.appCursor, r.cursor.visible]).toEqual([true, true, false]);
  expect(vis(r)).toBe(vis(direct));
  feed("\x1b[?1049l");
  r = restore();
  expect(r.altScreen).toBe(false);
  expect(vis(r)).toBe(vis(direct));
  g.free();
});
