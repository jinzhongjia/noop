// Machine-side screen model backed by libghostty-vt (https://github.com/ghostty-org/ghostty, MIT, stable C ABI since vt-1.0.0),
// loaded as WebAssembly: one 875 KB file that is embedded in the compiled binary, so it works on every platform with no native library.
// EXPERIMENT (T-0086): a detached shell's screen is kept by libghostty and the next attach is repainted from its snapshot (exact screen +
// scrollback) instead of replaying the last 256 KiB of raw output. If the wasm cannot be loaded nothing changes (open() returns null).
// Kill switch: NOOP_TERM_SNAPSHOT=0.
import { readFileSync } from "node:fs";
// @ts-ignore: Bun resolves this to a path that is also valid inside a `bun build --compile` binary
import wasmPath from "./vendor/ghostty-vt.wasm" with { type: "file" };

type Ex = {
  memory: WebAssembly.Memory;
  ghostty_wasm_alloc(n: number): number; ghostty_wasm_free(p: number, n: number): void;
  ghostty_terminal_new(a: number, out: number, cols: number, rows: number): number;
  ghostty_terminal_free(t: number): void;
  ghostty_terminal_resize(t: number, cols: number, rows: number, cw: number, ch: number): number;
  ghostty_terminal_vt_write(t: number, p: number, n: number): void;
  ghostty_formatter_terminal_new(a: number, out: number, t: number): number;
  ghostty_formatter_set(f: number, opt: number, v: number): number;
  ghostty_formatter_format_alloc(f: number, a: number, outp: number, outn: number): number;
  ghostty_formatter_free(f: number): void;
  ghostty_free(a: number, p: number, n: number): void;
  ghostty_formatter_format_buf(f: number, buf: number, cap: number, outn: number): number;
};

let inst: Ex | null | undefined; // undefined = not tried yet
function lib(): Ex | null {
  if (inst !== undefined) return inst;
  try {
    const m = new WebAssembly.Module(readFileSync(wasmPath as string));
    inst = new WebAssembly.Instance(m, {}).exports as unknown as Ex;
  } catch { inst = null; }
  return inst;
}

// GhosttyFormatterOption: EMIT = 1, TRIM = 3, EXTRAS = 5 (0 is INVALID). Extras: palette, modes, scrolling region, cursor position, style, hyperlink, charsets.
const OPT_EMIT = 1, OPT_TRIM = 3, OPT_EXTRAS = 5, EMIT_VT = 1;
const EXTRAS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 11);

export class GhosttyScreen {
  private dead = false; private freed = false; private buf = 0; private cap = 0; private sbuf = 0; private scap = 0;
  private constructor(private x: Ex, private t: number, private f: number) {}
  private u32(p: number) { return new DataView(this.x.memory.buffer).getUint32(p, true); } // memory.buffer is replaced when the heap grows: never cache a view
  /** A screen of cols x rows, or null when the wasm is unavailable or refuses (never throws). */
  static open(cols: number, rows: number): GhosttyScreen | null {
    if (process.env.NOOP_TERM_SNAPSHOT === "0") return null;
    const x = lib();
    if (!x) return null;
    let t = 0, f = 0;
    const out = x.ghostty_wasm_alloc(16);
    try {
      if (!out) return null;
      if (x.ghostty_terminal_new(0, out, cols, rows) !== 0) return null;
      t = new DataView(x.memory.buffer).getUint32(out, true);
      if (x.ghostty_formatter_terminal_new(0, out, t) !== 0) { x.ghostty_terminal_free(t); return null; }
      f = new DataView(x.memory.buffer).getUint32(out, true);
      const set = (opt: number, v: number) => { new DataView(x.memory.buffer).setUint32(out + 8, v, true); x.ghostty_formatter_set(f, opt, out + 8); };
      set(OPT_EMIT, EMIT_VT);
      set(OPT_TRIM, 0); // keep trailing blank rows, or the restored screen scrolls one row short
      set(OPT_EXTRAS, EXTRAS);
      return new GhosttyScreen(x, t, f);
    } catch { if (f) try { x.ghostty_formatter_free(f); } catch {} if (t) try { x.ghostty_terminal_free(t); } catch {} return null; }
    finally { if (out) x.ghostty_wasm_free(out, 16); }
  }
  write(b: Uint8Array) {
    if (this.dead || !b.length) return;
    if (b.length > this.cap) {
      const cap = Math.max(b.length, 65536), p = this.x.ghostty_wasm_alloc(cap);
      if (!p) { this.dead = true; return; } // out of wasm memory: give the screen up (the raw ring still repaints)
      if (this.buf) this.x.ghostty_wasm_free(this.buf, this.cap);
      this.buf = p; this.cap = cap;
    }
    try {
      new Uint8Array(this.x.memory.buffer, this.buf, b.length).set(b);
      this.x.ghostty_terminal_vt_write(this.t, this.buf, b.length);
    } catch { this.dead = true; } // a wasm trap: give this screen up (snapshot() then returns null and the raw-output ring is used)
  }
  resize(cols: number, rows: number) { if (!this.dead) try { this.x.ghostty_terminal_resize(this.t, cols, rows, 8, 16); } catch { this.dead = true; } }
  /** The screen (and scrollback) as VT bytes that repaint an empty terminal; null if it cannot be produced. */
  snapshot(): Uint8Array | null {
    if (this.dead) return null;
    // format_buf, not format_alloc: format_alloc's output (and what it allocates inside) is never given back by this wasm build,
    // so the heap grew by a whole snapshot per call (~33 KB each, 2 GB after ~60k snapshots, then the wasm traps). Found on Linux.
    const o = this.x.ghostty_wasm_alloc(8);
    if (!o) { this.dead = true; return null; }
    try {
      for (let tries = 0; tries < 3; tries++) {
        if (!this.sbuf) { this.scap = Math.max(this.scap, 65536); this.sbuf = this.x.ghostty_wasm_alloc(this.scap); if (!this.sbuf) { this.dead = true; return null; } }
        const rc = this.x.ghostty_formatter_format_buf(this.f, this.sbuf, this.scap, o);
        const n = this.u32(o);
        if (rc === 0) return new Uint8Array(this.x.memory.buffer, this.sbuf, n).slice();
        if (n <= this.scap) return null; // failed for another reason
        this.x.ghostty_wasm_free(this.sbuf, this.scap); this.sbuf = 0; this.scap = n + (n >> 2); // too small: n is the size it needs
      }
      return null;
    } catch { this.dead = true; return null; } finally { this.x.ghostty_wasm_free(o, 8); }
  }
  free() {
    if (this.freed) return; this.freed = true;
    try {
      if (!this.dead) { this.x.ghostty_formatter_free(this.f); this.x.ghostty_terminal_free(this.t); }
      if (this.buf) { this.x.ghostty_wasm_free(this.buf, this.cap); this.buf = 0; }
      if (this.sbuf) { this.x.ghostty_wasm_free(this.sbuf, this.scap); this.sbuf = 0; }
    } catch {}
    this.dead = true;
  }
}
