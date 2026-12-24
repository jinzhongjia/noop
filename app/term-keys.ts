// Map DOM KeyboardEvent-style key names to the bytes a terminal application expects on stdin.

type KeyEvent = { key: string; ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean };

const ESC = "\x1b";
// Pure modifier / IME / dead keys never produce input on their own.
const IGNORED = new Set([
  "Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock",
  "Fn", "FnLock", "Hyper", "Super", "OS", "Dead", "Process", "Compose", "Unidentified",
]);

// Final byte for CSI/SS3 cursor-style keys.
const CURSOR: Record<string, string> = {
  ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
  F1: "P", F2: "Q", F3: "R", F4: "S",
};
// Keys encoded as CSI <n> ~.
const TILDE: Record<string, number> = {
  Insert: 2, Delete: 3, PageUp: 5, PageDown: 6,
  F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24,
};
// Ctrl+punctuation that maps onto C0 codes (letters are handled arithmetically).
const CTRL_PUNCT: Record<string, number> = {
  "@": 0, " ": 0, "2": 0, "[": 0x1b, "3": 0x1b, "\\": 0x1c, "4": 0x1c, "]": 0x1d, "5": 0x1d,
  "^": 0x1e, "6": 0x1e, "_": 0x1f, "-": 0x1f, "7": 0x1f, "?": 0x7f, "8": 0x7f,
};

export function keyToBytes(e: KeyEvent, appCursor = false): string | null {
  const { key } = e;
  if (!key || IGNORED.has(key)) return null;
  // Cmd/Win combos are browser/OS shortcuts (copy, paste, reload); the terminal never sees them.
  if (e.meta) return null;

  // xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4). Plain keys use no parameter.
  const mod = 1 + (e.shift ? 1 : 0) + (e.alt ? 2 : 0) + (e.ctrl ? 4 : 0);

  const fin = CURSOR[key];
  if (fin) {
    if (mod > 1) return `${ESC}[1;${mod}${fin}`;
    // Application cursor mode (DECCKM) switches to SS3; F1-F4 are always SS3.
    return key.startsWith("F") || appCursor ? `${ESC}O${fin}` : `${ESC}[${fin}`;
  }
  const tilde = TILDE[key];
  if (tilde !== undefined) return mod > 1 ? `${ESC}[${tilde};${mod}~` : `${ESC}[${tilde}~`;

  switch (key) {
    case "Enter": return e.alt ? `${ESC}\r` : "\r";
    case "Backspace": return (e.alt ? ESC : "") + (e.ctrl ? "\x08" : "\x7f");
    case "Tab": return e.shift ? `${ESC}[Z` : e.alt ? `${ESC}\t` : "\t";
    case "Escape": return e.alt ? `${ESC}${ESC}` : ESC;
  }

  // Remaining: a single printable character (by code point, so emoji count as one). Named keys we don't know → null.
  if ([...key].length !== 1) return null;
  let out = key;
  if (e.ctrl) {
    const c = key.charCodeAt(0);
    if (/^[a-zA-Z]$/.test(key)) out = String.fromCharCode(c & 0x1f);
    else if (key in CTRL_PUNCT) out = String.fromCharCode(CTRL_PUNCT[key]!);
    else return null;
  }
  return e.alt ? ESC + out : out;
}
