// Streaming OSC reader for the remote terminal (T-0134). Pure: no WASM, no I/O, so it works with NOOP_TERM_SNAPSHOT=0 too.
// It watches the pty's bytes for the few sequences a program uses to say "I need you" or "I'm done":
//   OSC 7501 ; state=blocked:app=claude:message=… ST   (working | blocked | done | error | idle)
//   OSC 9 ; <message> ST                               (iTerm2/Ghostty notification; `9;4;…` is a progress bar and is skipped)
//   OSC 777 ; notify ; <title> ; <body> ST             (rxvt/Ghostty/kitty notification)
// ST is ESC \ or BEL. Chunks may split a sequence anywhere. Output text never contains control characters and is capped.

export const MAX_OSC = 4096;
export const MAX_TEXT = 200;
export const OSC_STATES = ["working", "blocked", "done", "error", "idle"] as const;
export type OscState = (typeof OSC_STATES)[number];
export type OscEvent =
  | { kind: "state"; state: OscState; app?: string; message?: string }
  | { kind: "notify"; title?: string; body: string };

/** Strip control characters (C0, DEL, C1), collapse whitespace, cut at `max`. */
export function cleanText(s: string, max = MAX_TEXT): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Parse the payload of one OSC (everything between `ESC ]` and the terminator). null when it is not one we care about. */
export function parseOsc(payload: string): OscEvent | null {
  const i = payload.indexOf(";");
  const code = i < 0 ? payload : payload.slice(0, i), rest = i < 0 ? "" : payload.slice(i + 1);
  if (code === "7501") {
    const kv: Record<string, string> = {};
    let last = "";
    for (const part of rest.split(":")) {
      const eq = part.indexOf("=");
      if (eq > 0 && /^[A-Za-z_][\w-]*$/.test(part.slice(0, eq))) { last = part.slice(0, eq).toLowerCase(); kv[last] = part.slice(eq + 1); }
      else if (last) kv[last] += ":" + part; // a ':' inside a value
    }
    const state = cleanText(kv.state ?? "", 20).toLowerCase() as OscState;
    if (!OSC_STATES.includes(state)) return null;
    const app = cleanText(kv.app ?? ""), message = cleanText(kv.message ?? kv.title ?? "");
    return { kind: "state", state, ...(app ? { app } : {}), ...(message ? { message } : {}) };
  }
  if (code === "9") {
    if (/^4(;|$)/.test(rest)) return null; // ConEmu progress bar
    const body = cleanText(rest);
    return body ? { kind: "notify", body } : null;
  }
  if (code === "777") {
    const p = rest.split(";");
    if (p[0] !== "notify") return null;
    const title = cleanText(p[1] ?? ""), body = cleanText(p.slice(2).join(";"));
    if (!title && !body) return null;
    return { kind: "notify", ...(title ? { title } : {}), body: body || title };
  }
  return null;
}

const ESC = 0x1b, BEL = 0x07, RB = 0x5d, BS = 0x5c, CAN = 0x18, SUB = 0x1a;

/** Feed it the pty's chunks in order; it returns the events completed by each. Memory is bounded by MAX_OSC. */
export class OscParser {
  private mode: 0 | 1 | 2 | 3 = 0; // 0 text, 1 after ESC, 2 inside OSC, 3 inside OSC after ESC
  private buf = new Uint8Array(MAX_OSC);
  private n = 0;

  feed(chunk: Uint8Array): OscEvent[] {
    const out: OscEvent[] = [];
    for (let k = 0; k < chunk.length; k++) {
      const b = chunk[k];
      switch (this.mode) {
        case 0: if (b === ESC) this.mode = 1; break;
        case 1: this.mode = b === RB ? (this.n = 0, 2) : b === ESC ? 1 : 0; break;
        case 2:
          if (b === BEL) this.done(out);
          else if (b === ESC) this.mode = 3;
          else if (b === CAN || b === SUB) this.mode = 0;
          else if (this.n >= MAX_OSC) this.mode = 0; // too long: drop it, the rest reads as plain text
          else this.buf[this.n++] = b;
          break;
        case 3:
          if (b === BS) this.done(out);
          else this.mode = b === RB ? (this.n = 0, 2) : b === ESC ? 1 : 0;
          break;
      }
    }
    return out;
  }

  private done(out: OscEvent[]) {
    this.mode = 0;
    const ev = parseOsc(new TextDecoder().decode(this.buf.subarray(0, this.n)));
    this.n = 0;
    if (ev) out.push(ev);
  }
}
