import { describe, expect, test } from "bun:test";
import { TermScreen, type Run } from "../app/term-screen";

const text = (line: Run[]) => line.map((r) => r.text).join("");
const screen = (s: TermScreen) => s.visible().map(text);
const trimmed = (s: TermScreen) => screen(s).map((l) => l.trimEnd());
const mk = (c = 10, r = 4, sb = 100) => new TermScreen(c, r, sb);

describe("TermScreen basics", () => {
  test("wraps at the right edge and keeps the cursor consistent", () => {
    const t = mk(5, 3);
    t.write("abcdefgh");
    expect(trimmed(t)).toEqual(["abcde", "fgh", ""]);
    expect(t.cursor).toMatchObject({ x: 3, y: 1 });
  });

  test("autowrap off overwrites the last column", () => {
    const t = mk(5, 2);
    t.write("\x1b[?7labcdefg");
    expect(trimmed(t)).toEqual(["abcdg", ""]);
  });

  test("scrolls into scrollback and rows() = scrollback + visible", () => {
    const t = mk(4, 2);
    t.write("1\r\n2\r\n3\r\n4");
    expect(t.scrollback().map(text).map((l) => l.trim())).toEqual(["1", "2"]);
    expect(trimmed(t)).toEqual(["3", "4"]);
    expect(t.rows().length).toBe(4);
  });

  test("scrollback is capped", () => {
    const t = new TermScreen(4, 2, 3);
    for (let i = 0; i < 20; i++) t.write(`${i}\r\n`);
    expect(t.scrollback().length).toBe(3);
  });

  test("control chars: CR, BS, TAB, BEL", () => {
    const t = mk(20, 2);
    t.write("ab\bX\x07\tY\rZ");
    expect(trimmed(t)[0]).toBe("ZX      Y");
  });

  test("title via OSC terminated by BEL and ST", () => {
    const t = mk();
    t.write("\x1b]0;hello\x07");
    expect(t.title).toBe("hello");
    t.write("\x1b]2;world\x1b\\");
    expect(t.title).toBe("world");
    expect(trimmed(t)[0]).toBe("");
  });

  test("reset / RIS clears everything", () => {
    const t = mk();
    t.write("\x1b]0;x\x07abc\x1b[31m");
    t.write("\x1bc");
    expect(trimmed(t)[0]).toBe("");
    expect(t.title).toBe("");
    expect(t.cursor).toMatchObject({ x: 0, y: 0 });
  });
});

describe("colors and styles", () => {
  test("SGR basic, bright, 256 and truecolor", () => {
    const t = mk(30, 2);
    t.write("\x1b[1;31mA\x1b[0m\x1b[92mB\x1b[38;5;200mC\x1b[48;2;1;2;255mD\x1b[39;49mE");
    const r = t.visible()[0]!;
    expect(r[0]).toEqual({ text: "A", fg: 1, bold: true });
    expect(r[1]).toEqual({ text: "B", fg: 10 });
    expect(r[2]).toEqual({ text: "C", fg: 200 });
    expect(r[3]).toEqual({ text: "D", fg: 200, bg: "#0102ff" });
    expect(r[4]!.text.startsWith("E")).toBe(true);
    expect(r[4]!.fg).toBeUndefined();
    expect(r[4]!.bg).toBeUndefined();
  });

  test("attributes on and off", () => {
    const t = mk(30, 2);
    t.write("\x1b[2;3;4;7mA\x1b[22;23;24;27mB");
    const r = t.visible()[0]!;
    expect(r[0]).toEqual({ text: "A", dim: true, italic: true, underline: true, inverse: true });
    expect(r[1]!.text.startsWith("B")).toBe(true);
    expect(r[1]!.dim).toBeUndefined();
  });

  test("adjacent equal-style cells merge into one run", () => {
    const t = mk(10, 1);
    t.write("\x1b[32mabc\x1b[0m");
    expect(t.visible()[0]![0]).toEqual({ text: "abc", fg: 2 });
  });

  test("malformed extended color does not throw", () => {
    const t = mk();
    expect(() => t.write("\x1b[38;5m\x1b[38;2;1m\x1b[38m\x1b[48;5;999mx")).not.toThrow();
  });
});

describe("cursor movement and erase", () => {
  test("CUU/CUD/CUF/CUB/CHA/CUP/VPA clamp to the screen", () => {
    const t = mk(10, 5);
    t.write("\x1b[3;4H");
    expect(t.cursor).toMatchObject({ x: 3, y: 2 });
    t.write("\x1b[A\x1b[2C\x1b[B\x1b[D");
    expect(t.cursor).toMatchObject({ x: 4, y: 2 });
    t.write("\x1b[99A\x1b[99D");
    expect(t.cursor).toMatchObject({ x: 0, y: 0 });
    t.write("\x1b[7G\x1b[4d");
    expect(t.cursor).toMatchObject({ x: 6, y: 3 });
    t.write("\x1b[99;99f");
    expect(t.cursor).toMatchObject({ x: 9, y: 4 });
    t.write("\x1b[2E");
    expect(t.cursor).toMatchObject({ x: 0, y: 4 });
    t.write("\x1b[2F");
    expect(t.cursor).toMatchObject({ x: 0, y: 2 });
  });

  test("save/restore cursor via ESC 7/8 and CSI s/u", () => {
    const t = mk();
    t.write("\x1b[2;3H\x1b7\x1b[1;1H\x1b8");
    expect(t.cursor).toMatchObject({ x: 2, y: 1 });
    t.write("\x1b[3;5H\x1b[s\x1b[H\x1b[u");
    expect(t.cursor).toMatchObject({ x: 4, y: 2 });
  });

  test("cursor visibility ?25", () => {
    const t = mk();
    t.write("\x1b[?25l");
    expect(t.cursor.visible).toBe(false);
    t.write("\x1b[?25h");
    expect(t.cursor.visible).toBe(true);
  });

  test("EL 0/1/2", () => {
    const t = mk(6, 3);
    t.write("abcdef\x1b[1;3H\x1b[K");
    expect(trimmed(t)[0]).toBe("ab");
    t.write("\x1b[1;1Habcdef\x1b[1;3H\x1b[1K");
    expect(screen(t)[0]).toBe("   def");
    t.write("\x1b[2K");
    expect(trimmed(t)[0]).toBe("");
  });

  test("ED 0/1/2", () => {
    const t = mk(3, 3);
    t.write("aaa\r\nbbb\r\nccc\x1b[2;2H\x1b[J");
    expect(trimmed(t)).toEqual(["aaa", "b", ""]);
    t.write("\x1b[1J");
    expect(trimmed(t)).toEqual(["", "", ""]);
    t.write("x\x1b[2J");
    expect(trimmed(t)).toEqual(["", "", ""]);
  });

  test("ICH, DCH, ECH", () => {
    const t = mk(8, 1);
    t.write("abcdef\x1b[1;3H\x1b[2@");
    expect(screen(t)[0]).toBe("ab  cdef");
    t.write("\x1b[2P");
    expect(screen(t)[0]).toBe("abcdef  ");
    t.write("\x1b[3X");
    expect(screen(t)[0]).toBe("ab   f  ");
  });

  test("IL, DL, SU, SD", () => {
    const t = mk(2, 4);
    t.write("a\r\nb\r\nc\r\nd\x1b[2;1H\x1b[L");
    expect(trimmed(t)).toEqual(["a", "", "b", "c"]);
    t.write("\x1b[M");
    expect(trimmed(t)).toEqual(["a", "b", "c", ""]);
    t.write("\x1b[S");
    expect(trimmed(t)).toEqual(["b", "c", "", ""]);
    t.write("\x1b[T");
    expect(trimmed(t)).toEqual(["", "b", "c", ""]);
  });

  test("erased cells keep the current background", () => {
    const t = mk(4, 1);
    t.write("\x1b[44m\x1b[K");
    expect(t.visible()[0]).toEqual([{ text: "    ", bg: 4 }]);
  });

  test("IND / RI / NEL", () => {
    const t = mk(4, 3);
    t.write("a\x1bEb\x1bDc");
    expect(trimmed(t)).toEqual(["a", "b", " c"]); // NEL = CR+LF, IND = LF only
    t.write("\x1b[1;1H\x1bM");
    expect(trimmed(t)).toEqual(["", "a", "b"]);
  });
});

describe("streaming", () => {
  test("escape sequence split at every byte boundary", () => {
    const seq = "\x1b[1;31mhi\x1b[0m\x1b]0;ti\x07tle\x1b[2;3Hx";
    const whole = mk(10, 3);
    whole.write(seq);
    for (let i = 1; i < seq.length; i++) {
      const t = mk(10, 3);
      t.write(seq.slice(0, i));
      t.write(seq.slice(i));
      expect(t.visible()).toEqual(whole.visible());
      expect(t.title).toBe(whole.title);
    }
  });

  test("UTF-8 split across writes (bytes)", () => {
    const bytes = new TextEncoder().encode("a€😀é");
    for (let i = 1; i < bytes.length; i++) {
      const t = mk(10, 1);
      t.write(bytes.slice(0, i));
      t.write(bytes.slice(i));
      expect(trimmed(t)[0]).toBe("a€😀é");
    }
    const t = mk(10, 1);
    for (const b of bytes) t.write(new Uint8Array([b]));
    expect(trimmed(t)[0]).toBe("a€😀é");
  });

  test("invalid UTF-8 becomes U+FFFD without throwing", () => {
    const t = mk();
    t.write(new Uint8Array([0xff, 0xc3, 0x28]));
    expect(trimmed(t)[0]).toBe("\ufffd\ufffd(");
  });

  test("ESC inside a CSI restarts parsing; CAN aborts", () => {
    const t = mk();
    t.write("\x1b[1\x1b[2;1Hx\x1b[3\x18y");
    expect(trimmed(t)[1]).toBe("xy");
  });
});

describe("alt screen", () => {
  test("?1049 saves/restores screen and cursor", () => {
    const t = mk(6, 3);
    t.write("main\x1b[2;3H\x1b[?1049h");
    expect(t.altScreen).toBe(true);
    expect(trimmed(t)).toEqual(["", "", ""]);
    t.write("\x1b[Halt!");
    expect(t.rows().length).toBe(3); // no scrollback visible on alt
    t.write("\x1b[?1049l");
    expect(t.altScreen).toBe(false);
    expect(trimmed(t)[0]).toBe("main");
    expect(t.cursor).toMatchObject({ x: 2, y: 1 });
  });

  test("?47 and ?1047 also switch, repeated enter is harmless", () => {
    for (const m of [47, 1047, 1049]) {
      const t = mk(6, 2);
      t.write(`keep\x1b[?${m}h\x1b[?${m}hzzz\x1b[?${m}l`);
      expect(trimmed(t)[0]).toBe("keep");
    }
  });

  test("alt screen output never enters scrollback", () => {
    const t = mk(4, 2);
    t.write("\x1b[?1049h1\r\n2\r\n3\r\n4\x1b[?1049l");
    expect(t.scrollback().length).toBe(0);
  });
});

describe("scroll region", () => {
  test("scrolls only inside the region and keeps outside lines", () => {
    const t = mk(3, 5);
    t.write("0\r\n1\r\n2\r\n3\r\n4\x1b[2;4r"); // DECSTBM also homes the cursor
    expect(t.cursor).toMatchObject({ x: 0, y: 0 });
    t.write("\x1b[4;1H\n");
    expect(trimmed(t)).toEqual(["0", "2", "3", "", "4"]);
    expect(t.scrollback().length).toBe(0); // region scroll is not history
  });

  test("RI at region top scrolls down; reset with CSI r", () => {
    const t = mk(3, 4);
    t.write("a\r\nb\r\nc\r\nd\x1b[2;3r\x1b[2;1H\x1bM");
    expect(trimmed(t)).toEqual(["a", "", "b", "d"]);
    t.write("\x1b[r\x1b[4;1H\n");
    expect(trimmed(t)).toEqual(["", "b", "d", ""]);
  });

  test("invalid region is ignored", () => {
    const t = mk(3, 3);
    t.write("\x1b[3;1r\x1b[2;2r");
    t.write("a\r\nb\r\nc\r\nd");
    expect(trimmed(t)).toEqual(["b", "c", "d"]);
  });
});

describe("wide characters", () => {
  test("CJK takes two cells and renders as one glyph", () => {
    const t = mk(6, 2);
    t.write("a中b");
    expect(t.cursor.x).toBe(4);
    expect(text(t.visible()[0]!).trimEnd()).toBe("a中b");
    expect(text(t.visible()[0]!).length).toBe(6 - 1); // wide continuation has no text
  });

  test("wide char that does not fit wraps to the next line", () => {
    const t = mk(3, 2);
    t.write("ab中");
    expect(trimmed(t)).toEqual(["ab", "中"]);
  });

  test("overwriting half of a wide char clears the other half", () => {
    const t = mk(4, 1);
    t.write("中\rx");
    expect(trimmed(t)[0]).toBe("x");
    t.write("\r中\x1b[1;2Hy");
    expect(trimmed(t)[0]).toBe(" y");
  });

  test("combining marks attach to the previous cell", () => {
    const t = mk(4, 1);
    t.write("e\u0301x");
    expect(trimmed(t)[0]).toBe("e\u0301x");
    expect(t.cursor.x).toBe(2);
  });
});

describe("resize", () => {
  test("grow and shrink keep content and clamp cursor", () => {
    const t = mk(6, 3);
    t.write("abc\r\ndef\r\nghi");
    t.resize(4, 2);
    expect(t.cursor.y).toBeLessThanOrEqual(1);
    expect(t.cursor.x).toBeLessThanOrEqual(3);
    expect(t.scrollback().map(text).map((l) => l.trim())).toEqual(["abc"]);
    t.resize(10, 5);
    expect(t.visible().length).toBe(5);
    expect(t.visible()[0]!.map((r) => r.text).join("").length).toBe(10);
  });

  test("resize while on alt screen restores a consistent main screen", () => {
    const t = mk(5, 3);
    t.write("hi\x1b[?1049h");
    t.resize(8, 5);
    t.write("\x1b[?1049l");
    expect(t.visible().length).toBe(5);
    expect(trimmed(t)[0]).toBe("hi");
  });
});

describe("robustness", () => {
  test("unknown sequences are ignored", () => {
    const t = mk();
    t.write("\x1b[?9999h\x1b[>c\x1b[!p\x1b[ q\x1bZ\x1b(B\x1b=\x1bPdcs data\x1b\\\x1b_apc\x07ok");
    expect(trimmed(t)[0]).toBe("ok");
  });

  test("absurd parameters are bounded", () => {
    const t = mk(10, 4);
    const t0 = performance.now();
    t.write("\x1b[999999999L\x1b[999999999M\x1b[999999999@\x1b[999999999P\x1b[999999999X\x1b[999999999S\x1b[999999999T\x1b[999999999;999999999H");
    expect(performance.now() - t0).toBeLessThan(200);
    expect(t.cursor.x).toBeLessThan(10);
  });

  test("unterminated OSC / CSI do not grow without bound or wedge the parser", () => {
    const t = mk();
    t.write("\x1b]0;" + "a".repeat(100000));
    t.write("\x07x");
    expect(trimmed(t)[0]).toBe("x");
    t.write("\x1b[" + "1;".repeat(100000) + "mY");
    t.write("\x1bcz");
    expect(trimmed(t)[0]).toBe("z");
  });

  test("fuzz: random bytes never throw and finish quickly", () => {
    // Seeded LCG so a failure is reproducible.
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const t0 = performance.now();
    for (let round = 0; round < 200; round++) {
      const t = new TermScreen(1 + Math.floor(rnd() * 30), 1 + Math.floor(rnd() * 10), 20);
      const n = 2000;
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        // Bias towards ESC, '[', digits, ';' and finals so real sequences are formed often.
        const r = rnd();
        bytes[i] = r < 0.15 ? 0x1b : r < 0.25 ? 0x5b : r < 0.4 ? 0x30 + Math.floor(rnd() * 12) : Math.floor(rnd() * 256);
      }
      expect(() => {
        for (let i = 0; i < n; i += 1 + Math.floor(rnd() * 50)) t.write(bytes.slice(i, i + 1 + Math.floor(rnd() * 50)));
        t.resize(1 + Math.floor(rnd() * 30), 1 + Math.floor(rnd() * 10));
        t.write(bytes);
        t.rows();
      }).not.toThrow();
      // Invariants: grid is always rectangular and the cursor stays on screen.
      const v = t.visible();
      expect(v.length).toBeGreaterThan(0);
      expect(t.cursor.y).toBeGreaterThanOrEqual(0);
      expect(t.cursor.y).toBeLessThan(v.length);
      expect(t.cursor.x).toBeGreaterThanOrEqual(0);
    }
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe("review fixes", () => {
  test("DECCKM is tracked and reset", () => {
    const t = mk(10, 3);
    t.write("\x1b[?1h"); expect(t.appCursor).toBe(true);
    t.write("\x1b[?1l"); expect(t.appCursor).toBe(false);
    t.write("\x1b[?1h"); t.reset(); expect(t.appCursor).toBe(false);
  });
  test("reset drops the pen's background", () => {
    const t = mk(5, 2);
    t.write("\x1b[44m"); t.reset();
    expect(t.visible()[0]!.every((r) => r.bg === undefined)).toBe(true);
  });
  test("shrinking never strands half a wide char", () => {
    const t = mk(4, 1); t.write("ab中"); t.resize(3, 1);
    expect(trimmed(t)).toEqual(["ab"]);
    const u = mk(4, 1); u.write("a中b"); u.resize(3, 1);
    expect(trimmed(u)).toEqual(["a中"]);
  });
  test("CSI P on the left half of a wide char erases only that char", () => {
    const t = mk(6, 1); t.write("a中b\x1b[1;2H\x1b[P");
    expect(trimmed(t)).toEqual(["a b"]);
  });
  test("combining marks on one cell are bounded", () => {
    const t = mk(5, 1); t.write("a" + "\u0301".repeat(5000));
    expect(trimmed(t)[0]!.length).toBeLessThanOrEqual(16);
  });
});
