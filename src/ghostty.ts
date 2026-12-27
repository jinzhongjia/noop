// Optional machine-side screen model backed by libghostty-vt (https://github.com/ghostty-org/ghostty, MIT, stable C ABI since vt-1.0.0).
// EXPERIMENT (T-0086): when the library is found, a detached shell's screen is kept by libghostty and the next attach is repainted from
// its snapshot (exact screen + scrollback) instead of replaying the last 256 KiB of raw output. Without the library nothing changes.
// Library lookup: NOOP_GHOSTTY_LIB, then cfg.terminal.ghostty. Any failure returns null and the caller keeps the raw-output ring.
import { dlopen, ptr, toArrayBuffer } from "bun:ffi";

const SYMS = {
  ghostty_terminal_new: { args: ["ptr", "ptr", "u16", "u16"], returns: "i32" },
  ghostty_terminal_free: { args: ["ptr"], returns: "void" },
  ghostty_terminal_resize: { args: ["ptr", "u16", "u16", "u32", "u32"], returns: "i32" },
  ghostty_terminal_vt_write: { args: ["ptr", "ptr", "usize"], returns: "void" },
  ghostty_formatter_terminal_new: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  ghostty_formatter_set: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  ghostty_formatter_format_alloc: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  ghostty_formatter_free: { args: ["ptr"], returns: "void" },
  ghostty_free: { args: ["ptr", "ptr", "usize"], returns: "void" },
} as const;
type Lib = ReturnType<typeof dlopen<typeof SYMS>>["symbols"];

let loaded: { path: string; sym: Lib | null } | null = null;
function load(path: string): Lib | null {
  if (loaded?.path === path) return loaded.sym;
  let sym: Lib | null = null;
  try { sym = dlopen(path, SYMS).symbols; } catch { sym = null; }
  loaded = { path, sym };
  return sym;
}

// GhosttyFormatterOption: EMIT = 1, EXTRAS = 5 (0 is INVALID). Extras: palette, modes, scrolling region, cursor position, style, hyperlink, charsets.
const OPT_EMIT = 1, OPT_TRIM = 3, OPT_EXTRAS = 5, EMIT_VT = 1;
const EXTRAS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 11);

export class GhosttyScreen {
  private t: any; private f: any; private dead = false;
  private constructor(private s: Lib, t: any, f: any) { this.t = t; this.f = f; }
  /** A screen of cols x rows, or null when the library is missing or refuses (never throws). */
  static open(path: string | undefined, cols: number, rows: number): GhosttyScreen | null {
    if (!path) return null;
    const s = load(path);
    if (!s) return null;
    try {
      const o = new BigUint64Array(1);
      if (s.ghostty_terminal_new(null, ptr(o), cols, rows) !== 0) return null;
      const t: any = Number(o[0]);
      const fo = new BigUint64Array(1);
      if (s.ghostty_formatter_terminal_new(null, ptr(fo), t) !== 0) { s.ghostty_terminal_free(t); return null; }
      const f: any = Number(fo[0]);
      const emit = new Int32Array([EMIT_VT]);
      s.ghostty_formatter_set(f, OPT_EMIT, ptr(emit));
      s.ghostty_formatter_set(f, OPT_TRIM, ptr(new Uint8Array([0]))); // keep trailing blank rows, or the restored screen scrolls one row short
      s.ghostty_formatter_set(f, OPT_EXTRAS, ptr(new Uint32Array([EXTRAS])));
      return new GhosttyScreen(s, t, f);
    } catch { return null; }
  }
  write(b: Uint8Array) { if (!this.dead && b.length) this.s.ghostty_terminal_vt_write(this.t, ptr(b), b.length); }
  resize(cols: number, rows: number) { if (!this.dead) this.s.ghostty_terminal_resize(this.t, cols, rows, 8, 16); }
  /** The screen (and scrollback) as VT bytes that repaint an empty terminal; null if it cannot be produced. */
  snapshot(): Uint8Array | null {
    if (this.dead) return null;
    const p = new BigUint64Array(1), l = new BigUint64Array(1);
    if (this.s.ghostty_formatter_format_alloc(this.f, null, ptr(p), ptr(l)) !== 0) return null;
    const n = Number(l[0]), addr: any = Number(p[0]);
    const out = n ? new Uint8Array(toArrayBuffer(addr as any, 0, n)).slice() : new Uint8Array(0);
    if (addr) this.s.ghostty_free(null, addr, n);
    return out;
  }
  free() { if (this.dead) return; this.dead = true; this.s.ghostty_formatter_free(this.f); this.s.ghostty_terminal_free(this.t); }
}
