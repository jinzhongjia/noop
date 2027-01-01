// Small dependency-free VT100/xterm screen-buffer emulator for rendering a shell session in a UI.
// It is deliberately NOT a full xterm: it models the screen grid, scrollback, colors and cursor,
// and silently ignores everything else. Design rule: arbitrary input must never throw or loop.

export type Color = number | string; // 0-255 palette index, or "#rrggbb" truecolor
export type Cell = {
  ch: string; // "" marks the right half of a wide (2-cell) character
  fg?: Color;
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
};
export type Run = Omit<Cell, "ch"> & { text: string };
type Pen = Omit<Cell, "ch">;
type Line = Cell[];
type Saved = { x: number; y: number; pen: Pen; wrap: boolean };

const MAX_PARAM = 65535; // clamps absurd counts so no handler can loop for long
const MAX_SEQ = 4096; // longest CSI/OSC payload we buffer before giving up on the sequence
const STYLE_KEYS = ["fg", "bg", "bold", "dim", "italic", "underline", "inverse"] as const;

/** Display width of a code point: 0 (combining), 1, or 2 (CJK/fullwidth/emoji). Simple range heuristic, no tables. */
function cpWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  return 1;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const hex2 = (n: number) => clamp(n | 0, 0, 255).toString(16).padStart(2, "0");

type PState = "ground" | "esc" | "escInter" | "csi" | "osc" | "oscEsc" | "str" | "strEsc";

const MAX_CELL_TEXT = 16; // a base char plus a generous run of combining marks
export class TermScreen {
  cursor = { x: 0, y: 0, visible: true };
  title = "";
  altScreen = false;

  private cols = 80;
  private nrows = 24;
  private limit: number;
  private grid: Line[] = [];
  private sb: Line[] = [];
  private mainGrid: Line[] | null = null; // main screen stashed while the alt screen is active
  private pen: Pen = {};
  private wrap = false; // "pending wrap": last column written, wrap deferred until the next printable (xterm behavior)
  private autowrap = true;
  private top = 0;
  private bottom = 0;
  private saved: Saved | null = null; // ESC 7 / CSI s
  private altSaved: Saved | null = null; // ?1049 keeps its own slot so apps can't clobber each other
  private decoder = new TextDecoder("utf-8");
  // Per-row Run[] cache: a row is rebuilt only after a mutation invalidates its dirty entry.
  private rowCache = new WeakMap<Line, Run[]>();
  private invalidateRow(l: Line) { this.rowCache.delete(l); }
  private runsOf(l: Line): Run[] {
    let r = this.rowCache.get(l);
    if (!r) { r = toRuns(l); this.rowCache.set(l, r); }
    return r;
  }
  // parser state lives on the instance so sequences can be split across write() calls
  private ps: PState = "ground";
  private buf = "";
  /** DECCKM (`CSI ? 1 h`): the shell wants application-mode arrow keys. */
  appCursor = false;

  constructor(cols: number, rows: number, scrollback = 2000) {
    this.limit = Math.max(0, scrollback | 0);
    this.cols = clamp(cols | 0, 1, 1000);
    this.nrows = clamp(rows | 0, 1, 1000);
    this.reset();
  }

  reset(): void {
    this.pen = {}; // before the grid: blank cells take the pen's background
    this.rowCache = new WeakMap();
    this.grid = Array.from({ length: this.nrows }, () => this.blankLine());
    this.sb = [];
    this.mainGrid = null;
    this.altScreen = false;
    this.appCursor = false;
    this.cursor.x = this.cursor.y = 0;
    this.cursor.visible = true;
    this.title = "";
    this.wrap = false;
    this.autowrap = true;
    this.top = 0;
    this.bottom = this.nrows - 1;
    this.saved = this.altSaved = null;
    this.ps = "ground";
    this.buf = "";
    this.decoder = new TextDecoder("utf-8"); // drop any half-decoded multibyte char
  }

  // ---- public read API ----------------------------------------------------------------------

  visible(): Run[][] {
    return this.grid.map((l) => this.runsOf(l));
  }
  scrollback(): Run[][] {
    return this.sb.map((l) => this.runsOf(l));
  }
  /** Scrollback + visible screen. The alt screen has no scrollback, so only the screen is returned there. */
  rows(): Run[][] {
    return this.altScreen ? this.visible() : [...this.scrollback(), ...this.visible()];
  }

  resize(cols: number, rows: number): void {
    cols = clamp(cols | 0, 1, 1000);
    rows = clamp(rows | 0, 1, 1000);
    // Fix every stored line to the new width (also the stashed main screen while in alt).
    const fit = (l: Line) => {
      const before = l.length;
      if (l.length > cols) {
        const orphaned = l[cols]!.ch === ""; // the cut falls between a wide char and its second half
        l.length = cols;
        if (orphaned) l[cols - 1] = this.blank(); // the first half must not stay without the second
      }
      while (l.length < cols) l.push(this.blank());
      if (l.length !== before) this.invalidateRow(l);
    };
    this.cols = cols;
    for (const l of this.grid) fit(l);
    for (const l of this.sb) fit(l);
    if (this.mainGrid) for (const l of this.mainGrid) fit(l);
    // Shrinking: drop blank lines below the cursor first, otherwise push the top into scrollback so content isn't lost.
    while (this.grid.length > rows) {
      if (this.grid.length - 1 > this.cursor.y) this.grid.pop();
      else {
        const l = this.grid.shift()!;
        if (!this.altScreen) this.pushSb(l);
        this.cursor.y--;
      }
    }
    while (this.grid.length < rows) this.grid.push(this.blankLine());
    if (this.mainGrid) {
      while (this.mainGrid.length > rows) this.mainGrid.pop();
      while (this.mainGrid.length < rows) this.mainGrid.push(this.blankLine());
    }
    this.nrows = rows;
    this.top = 0;
    this.bottom = rows - 1; // a stale region could point outside the new grid
    this.cursor.x = clamp(this.cursor.x, 0, cols - 1);
    this.cursor.y = clamp(this.cursor.y, 0, rows - 1);
    this.wrap = false;
  }

  // ---- input ---------------------------------------------------------------------------------

  write(data: string | Uint8Array): void {
    // A streaming decoder keeps a trailing partial UTF-8 sequence for the next call.
    const s = typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
    try {
      for (const ch of s) this.feed(ch);
    } catch {
      // Last-resort guard: a bug in a handler must not take the UI down. Resync the parser.
      this.ps = "ground";
      this.buf = "";
    }
  }

  private feed(ch: string): void {
    const c = ch.codePointAt(0)!;
    switch (this.ps) {
      case "ground":
        if (c === 0x1b) this.ps = "esc";
        else if (c < 0x20 || c === 0x7f) this.control(c);
        else this.print(ch, c);
        return;
      case "esc":
        return this.escape(ch, c);
      case "escInter": // ESC ( B etc.: charset designation, swallow one final byte
        this.ps = c === 0x1b ? "esc" : "ground";
        return;
      case "csi":
        if (c === 0x1b) this.ps = "esc"; // ESC aborts the sequence and starts a new one
        else if (c === 0x18 || c === 0x1a) this.toGround(); // CAN/SUB cancel
        else if (c < 0x20) this.control(c); // C0 controls execute in the middle of a CSI
        else if (c >= 0x40 && c <= 0x7e) {
          const b = this.buf;
          this.toGround();
          this.csi(b, ch);
        } else if (this.buf.length >= MAX_SEQ) this.toGround();
        else this.buf += ch; // params (0x30-3F) and intermediates (0x20-2F)
        return;
      case "osc":
      case "str":
        // OSC and DCS/APC/PM/SOS share terminator rules: BEL or ST (ESC \). Strings other than OSC are discarded.
        if (c === 0x07 || c === 0x9c) return this.endString();
        if (c === 0x1b) this.ps = this.ps === "osc" ? "oscEsc" : "strEsc";
        else if (c === 0x18 || c === 0x1a) this.toGround();
        else if (this.ps === "osc" && this.buf.length < MAX_SEQ) this.buf += ch;
        return;
      case "oscEsc":
      case "strEsc":
        if (c === 0x5c) return this.endString();
        // ESC followed by anything else: the string was cut off, treat it as a fresh escape.
        this.ps = "esc";
        this.escape(ch, c);
        return;
    }
  }

  private toGround() {
    this.ps = "ground";
    this.buf = "";
  }

  private endString() {
    if (this.ps === "osc" || this.ps === "oscEsc") this.osc(this.buf);
    this.toGround();
  }

  private osc(s: string) {
    const i = s.indexOf(";");
    if (i < 0) return;
    const code = s.slice(0, i);
    if (code === "0" || code === "2") this.title = s.slice(i + 1);
  }

  private escape(ch: string, c: number) {
    this.ps = "ground";
    const cur = this.cursor;
    switch (ch) {
      case "[":
        this.ps = "csi";
        this.buf = "";
        break;
      case "]":
        this.ps = "osc";
        this.buf = "";
        break;
      case "P": case "X": case "^": case "_":
        this.ps = "str";
        this.buf = "";
        break;
      case "(": case ")": case "*": case "+": case "#": case "%":
        this.ps = "escInter";
        break;
      case "7": this.saved = this.saveCursor(); break;
      case "8": if (this.saved) this.restoreCursor(this.saved); break;
      case "D": this.index(); break;
      case "E": cur.x = 0; this.index(); break;
      case "M": this.reverseIndex(); break;
      case "c": this.reset(); break;
      case "\x1b": this.ps = "esc"; break;
      default:
        if (c < 0x20) this.control(c); // control char inside ESC: execute, stay in ground
    }
  }

  private control(c: number) {
    const cur = this.cursor;
    switch (c) {
      case 0x08: if (cur.x > 0) cur.x--; this.wrap = false; break; // BS
      case 0x09: cur.x = Math.min(this.cols - 1, (cur.x & ~7) + 8); this.wrap = false; break; // HT
      case 0x0a: case 0x0b: case 0x0c: this.index(); break; // LF/VT/FF (no implicit CR: ptys do that themselves)
      case 0x0d: cur.x = 0; this.wrap = false; break;
      // BEL and everything else: ignored
    }
  }

  // ---- grid helpers ---------------------------------------------------------------------------

  /** Erased cells keep the current background (BCE), like xterm, so full-width colored bars survive clears. */
  private blank(): Cell {
    return this.pen.bg === undefined ? { ch: " " } : { ch: " ", bg: this.pen.bg };
  }
  private blankLine(): Line {
    return Array.from({ length: this.cols }, () => this.blank());
  }
  private pushSb(l: Line) {
    if (this.limit === 0) return;
    this.sb.push(l);
    if (this.sb.length > this.limit) this.sb.splice(0, this.sb.length - this.limit);
  }

  /** Remove n lines at `at` (within region ending at `bottom`), blank-fill at the bottom. */
  private deleteLines(at: number, n: number, bottom: number, toSb: boolean) {
    n = clamp(n, 0, bottom - at + 1);
    const gone = this.grid.splice(at, n);
    // Only lines leaving the top of the full main screen are history; region scrolls and the alt screen discard.
    if (toSb && at === 0 && !this.altScreen) for (const l of gone) this.pushSb(l);
    this.grid.splice(bottom - n + 1, 0, ...gone.map(() => this.blankLine()));
  }
  private insertLines(at: number, n: number, bottom: number) {
    n = clamp(n, 0, bottom - at + 1);
    this.grid.splice(bottom - n + 1, n);
    this.grid.splice(at, 0, ...Array.from({ length: n }, () => this.blankLine()));
  }

  private index() {
    const cur = this.cursor;
    this.wrap = false;
    if (cur.y === this.bottom) this.deleteLines(this.top, 1, this.bottom, true);
    else if (cur.y < this.nrows - 1) cur.y++;
  }
  private reverseIndex() {
    const cur = this.cursor;
    this.wrap = false;
    if (cur.y === this.top) this.insertLines(this.top, 1, this.bottom);
    else if (cur.y > 0) cur.y--;
  }

  /** Blank cells x0..x1 of a row, repairing any wide char whose other half lies outside the range. */
  private erase(y: number, x0: number, x1: number) {
    const l = this.grid[y]!;
    x0 = Math.max(0, x0);
    x1 = Math.min(this.cols - 1, x1);
    if (x0 > x1) return;
    if (l[x0]!.ch === "" && x0 > 0) l[x0 - 1] = this.blank();
    if (x1 + 1 < this.cols && l[x1 + 1]!.ch === "") l[x1 + 1] = this.blank();
    for (let x = x0; x <= x1; x++) l[x] = this.blank();
    this.invalidateRow(l);
  }
  private cutAt(l: Line, x: number) {
    if (x > 0 && x < l.length && l[x]!.ch === "") { l[x - 1] = this.blank(); this.invalidateRow(l); }
  }

  private print(ch: string, cp: number) {
    const cur = this.cursor;
    const w = cpWidth(cp);
    if (w === 0) {
      // Combining mark / zero-width: attach to the previous glyph instead of taking a cell.
      let x = this.wrap ? cur.x : cur.x - 1;
      const l = this.grid[cur.y]!;
      if (x > 0 && l[x]!.ch === "") x--;
      if (x >= 0 && l[x]!.ch.length < MAX_CELL_TEXT) { l[x]!.ch += ch; this.invalidateRow(l); } // endless marks on one cell must not grow without bound
      return;
    }
    if (w > this.cols) return; // 2-wide char in a 1-col terminal can never fit
    if (this.wrap && this.autowrap) {
      cur.x = 0;
      this.index();
    }
    this.wrap = false;
    if (w === 2 && cur.x === this.cols - 1) {
      // Wide char doesn't fit in the last column: leave it blank and wrap (or drop it without autowrap).
      if (!this.autowrap) return;
      this.erase(cur.y, cur.x, cur.x);
      cur.x = 0;
      this.index();
    }
    this.erase(cur.y, cur.x, cur.x + w - 1);
    const l = this.grid[cur.y]!;
    l[cur.x] = { ch, ...this.pen };
    if (w === 2) l[cur.x + 1] = { ch: "", ...this.pen };
    cur.x += w;
    if (cur.x >= this.cols) {
      cur.x = this.cols - 1;
      this.wrap = this.autowrap; // without autowrap, further text overwrites the last column
    }
  }

  // ---- CSI -----------------------------------------------------------------------------------

  private csi(raw: string, final: string) {
    const priv = raw[0] === "?" ? "?" : "";
    if (!priv && /^[<=>]/.test(raw)) return; // other private markers (e.g. CSI > c, CSI > 4;2 m): not supported
    if (/[\x20-\x2f]/.test(raw)) return; // intermediates (CSI SP q, CSI ! p ...): not supported
    const body = raw.slice(priv.length).replace(/:/g, ";");
    const a = body === "" ? [] : body.split(";").map((s) => clamp(parseInt(s, 10) || 0, 0, MAX_PARAM));
    const n = (i: number, def = 1) => (a[i] ? a[i]! : def); // 0 and missing both mean "default"
    const cur = this.cursor;
    const { cols, nrows } = this;
    if (priv) {
      if (final === "h" || final === "l") for (const m of a) this.mode(m, final === "h");
      return;
    }
    // Cursor movement stops at the scroll region edge when it starts inside the region (like xterm).
    const upLimit = cur.y >= this.top ? this.top : 0;
    const downLimit = cur.y <= this.bottom ? this.bottom : nrows - 1;
    const wrapBefore = this.wrap;
    this.wrap = false;
    switch (final) {
      case "A": cur.y = Math.max(upLimit, cur.y - n(0)); break;
      case "B": cur.y = Math.min(downLimit, cur.y + n(0)); break;
      case "C": cur.x = Math.min(cols - 1, cur.x + n(0)); break;
      case "D": cur.x = Math.max(0, cur.x - n(0)); break;
      case "E": cur.y = Math.min(downLimit, cur.y + n(0)); cur.x = 0; break;
      case "F": cur.y = Math.max(upLimit, cur.y - n(0)); cur.x = 0; break;
      case "G": cur.x = clamp(n(0) - 1, 0, cols - 1); break;
      case "H": case "f":
        cur.y = clamp(n(0) - 1, 0, nrows - 1);
        cur.x = clamp(n(1) - 1, 0, cols - 1);
        break;
      case "d": cur.y = clamp(n(0) - 1, 0, nrows - 1); break;
      case "J": {
        const m = a[0] ?? 0;
        if (m === 0) {
          this.erase(cur.y, cur.x, cols - 1);
          for (let y = cur.y + 1; y < nrows; y++) this.erase(y, 0, cols - 1);
        } else if (m === 1) {
          for (let y = 0; y < cur.y; y++) this.erase(y, 0, cols - 1);
          this.erase(cur.y, 0, cur.x);
        } else if (m === 2) for (let y = 0; y < nrows; y++) this.erase(y, 0, cols - 1);
        else if (m === 3) this.sb = [];
        break;
      }
      case "K": {
        const m = a[0] ?? 0;
        if (m === 0) this.erase(cur.y, cur.x, cols - 1);
        else if (m === 1) this.erase(cur.y, 0, cur.x);
        else if (m === 2) this.erase(cur.y, 0, cols - 1);
        break;
      }
      case "L": if (cur.y >= this.top && cur.y <= this.bottom) { this.insertLines(cur.y, n(0), this.bottom); cur.x = 0; } break;
      case "M": if (cur.y >= this.top && cur.y <= this.bottom) { this.deleteLines(cur.y, n(0), this.bottom, false); cur.x = 0; } break;
      case "P": {
        const l = this.grid[cur.y]!, k = Math.min(n(0), cols - cur.x);
        this.cutAt(l, cur.x);
        l.splice(cur.x, k);
        while (l.length < cols) l.push(this.blank());
        if (cur.x < l.length && l[cur.x]!.ch === "") l[cur.x] = this.blank(); // the second half of a deleted wide char
        this.invalidateRow(l);
        break;
      }
      case "@": {
        const l = this.grid[cur.y]!, k = Math.min(n(0), cols - cur.x);
        this.cutAt(l, cur.x);
        l.splice(cur.x, 0, ...Array.from({ length: k }, () => this.blank()));
        l.length = cols;
        this.invalidateRow(l);
        break;
      }
      case "X": this.erase(cur.y, cur.x, cur.x + n(0) - 1); break;
      case "S": this.deleteLines(this.top, n(0), this.bottom, true); break;
      case "T": this.insertLines(this.top, n(0), this.bottom); break;
      case "r": {
        const t = clamp(n(0) - 1, 0, nrows - 1);
        const b = clamp(n(1, nrows) - 1, 0, nrows - 1);
        if (t < b) { this.top = t; this.bottom = b; } // a region needs >= 2 lines, otherwise ignore
        cur.x = cur.y = 0;
        break;
      }
      case "s": if (a.length === 0) this.saved = this.saveCursor(); break;
      case "u": if (a.length === 0 && this.saved) this.restoreCursor(this.saved); break;
      case "m": this.wrap = wrapBefore; this.sgr(a); break; // styling never cancels pending wrap
      default:
        this.wrap = wrapBefore; // unknown/no-op sequences must not disturb pending wrap
    }
  }

  private saveCursor(): Saved {
    return { x: this.cursor.x, y: this.cursor.y, pen: { ...this.pen }, wrap: this.wrap };
  }
  private restoreCursor(s: Saved) {
    this.cursor.x = clamp(s.x, 0, this.cols - 1);
    this.cursor.y = clamp(s.y, 0, this.nrows - 1);
    this.pen = { ...s.pen };
    this.wrap = s.wrap;
  }

  private mode(m: number, on: boolean) {
    switch (m) {
      case 7: this.autowrap = on; break;
      case 1: this.appCursor = on; break; // DECCKM: arrow keys send ESC O A instead of ESC [ A
      case 25: this.cursor.visible = on; break;
      case 47: case 1047: case 1049: this.setAlt(on, m === 1049); break;
    }
  }

  private setAlt(on: boolean, saveCursor: boolean) {
    if (on === this.altScreen) return; // repeated ?1049h would otherwise lose the stashed main screen
    if (on) {
      if (saveCursor) this.altSaved = this.saveCursor();
      this.mainGrid = this.grid;
      this.altScreen = true;
      this.grid = this.blankLinesNoPen();
    } else {
      this.grid = this.mainGrid ?? this.blankLinesNoPen();
      this.mainGrid = null;
      this.altScreen = false;
      if (saveCursor && this.altSaved) this.restoreCursor(this.altSaved);
      this.altSaved = null;
    }
    this.top = 0;
    this.bottom = this.nrows - 1;
    this.wrap = false;
    this.cursor.x = clamp(this.cursor.x, 0, this.cols - 1);
    this.cursor.y = clamp(this.cursor.y, 0, this.nrows - 1);
  }
  /** A fresh screen is plain: a leftover SGR background must not paint the whole alt screen. */
  private blankLinesNoPen(): Line[] {
    return Array.from({ length: this.nrows }, () => Array.from({ length: this.cols }, () => ({ ch: " " })));
  }

  private sgr(a: number[]) {
    if (a.length === 0) a = [0];
    const p: Pen = { ...this.pen };
    for (let i = 0; i < a.length; i++) {
      const v = a[i]!;
      if (v === 0) for (const k of STYLE_KEYS) delete p[k];
      else if (v === 1) p.bold = true;
      else if (v === 2) p.dim = true;
      else if (v === 3) p.italic = true;
      else if (v === 4) p.underline = true;
      else if (v === 7) p.inverse = true;
      else if (v === 22) { delete p.bold; delete p.dim; }
      else if (v === 23) delete p.italic;
      else if (v === 24) delete p.underline;
      else if (v === 27) delete p.inverse;
      else if (v >= 30 && v <= 37) p.fg = v - 30;
      else if (v >= 90 && v <= 97) p.fg = v - 90 + 8;
      else if (v >= 40 && v <= 47) p.bg = v - 40;
      else if (v >= 100 && v <= 107) p.bg = v - 100 + 8;
      else if (v === 39) delete p.fg;
      else if (v === 49) delete p.bg;
      else if (v === 38 || v === 48) {
        // Extended color: 5;n or 2;r;g;b. On malformed input stop parsing this SGR (can't know where it ends).
        const key = v === 38 ? "fg" : "bg";
        const mode = a[i + 1];
        if (mode === 5 && a[i + 2] !== undefined) {
          if (a[i + 2]! <= 255) p[key] = a[i + 2]!;
          i += 2;
        } else if (mode === 2 && a.length >= i + 5) {
          p[key] = `#${hex2(a[i + 2]!)}${hex2(a[i + 3]!)}${hex2(a[i + 4]!)}`;
          i += 4;
        } else break;
      }
    }
    this.pen = p;
  }
}

/** Merge adjacent cells with identical style into runs; wide-char continuation cells contribute no text. */
function toRuns(line: Line): Run[] {
  const out: Run[] = [];
  let last: Run | null = null;
  for (const c of line) {
    if (c.ch === "") continue;
    if (last && STYLE_KEYS.every((k) => last![k] === c[k])) last.text += c.ch;
    else {
      last = { text: c.ch };
      for (const k of STYLE_KEYS) if (c[k] !== undefined) (last as Record<string, unknown>)[k] = c[k];
      out.push(last);
    }
  }
  return out;
}
