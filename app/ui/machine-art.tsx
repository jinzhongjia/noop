/**
 * Noop's drawings of computers, for the Machines page: one set, drawn from the same angle with the same light, 160 × 120
 * with the ground at y = 110, so machines of any size stand on one line. Like the agents' avatars they are pictures with
 * their own colors, not icons in the theme's. They carry no maker's mark.
 */
import { Image, View } from "nsh";
import type { MachineKind } from "../state/machines";
import { colors, finish, isDark } from "./theme";
import { corner } from "./tokens";

/** What the machine is doing: its screen or its lamp shows it. */
export type MachineMood = "working" | "idle" | "offline";

const DEFS = `<defs>
<linearGradient id="alu" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f5f7"/><stop offset="0.5" stop-color="#d5d8dd"/><stop offset="1" stop-color="#a9adb5"/></linearGradient>
<linearGradient id="top" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d9dce1"/><stop offset="1" stop-color="#fbfbfc"/></linearGradient>
<linearGradient id="deck" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eceef1"/><stop offset="1" stop-color="#9da2ab"/></linearGradient>
<linearGradient id="dark" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#4a4f59"/><stop offset="0.16" stop-color="#353943"/><stop offset="1" stop-color="#1f2229"/></linearGradient>
<linearGradient id="steel" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#565c67"/><stop offset="1" stop-color="#2b2f37"/></linearGradient>
<linearGradient id="wall" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d3fae"/><stop offset="0.5" stop-color="#3f8cf0"/><stop offset="1" stop-color="#7fd6ee"/></linearGradient>
<linearGradient id="fan" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3f8cf0"/><stop offset="1" stop-color="#7fd6ee"/></linearGradient>
</defs>`;

const ground = (cx: number, rx: number, dark: boolean) =>
  `<ellipse cx="${cx}" cy="111" rx="${rx}" ry="3.4" fill="#0b1020" fill-opacity="${dark ? 0.5 : 0.1}"/><ellipse cx="${cx}" cy="110.4" rx="${rx * 0.86}" ry="1.8" fill="#0b1020" fill-opacity="${dark ? 0.6 : 0.16}"/>`;

const lamp = (x: number, y: number, mood: MachineMood, r = 1.7) =>
  mood === "offline"
    ? `<circle cx="${x}" cy="${y}" r="${r}" fill="#7b818c"/>`
    : `<circle cx="${x}" cy="${y}" r="${r * 2.3}" fill="#3ddc84" fill-opacity="0.28"/><circle cx="${x}" cy="${y}" r="${r}" fill="#3ddc84"/>`;

/** A screen of w × h: dark while offline, its wallpaper while idle, an editor at work over it while an agent runs. */
function screen(x: number, y: number, w: number, h: number, r: number, mood: MachineMood): string {
  if (mood === "offline") return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="#15171c"/>`;
  const wall = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="url(#wall)"/>`
    + `<path d="M${x} ${y + h * 0.72} C ${x + w * 0.3} ${y + h * 0.45}, ${x + w * 0.55} ${y + h * 1.05}, ${x + w} ${y + h * 0.55} L ${x + w} ${y + h - r} Q ${x + w} ${y + h} ${x + w - r} ${y + h} L ${x + r} ${y + h} Q ${x} ${y + h} ${x} ${y + h - r} Z" fill="#ffffff" fill-opacity="0.16"/>`;
  if (mood === "idle") return wall;
  const ex = x + w * 0.13, ey = y + h * 0.16, ew = w * 0.74, eh = h * 0.68;
  const line = (i: number, from: number, len: number, color: string) =>
    `<rect x="${ex + 5 + from * ew}" y="${ey + 10 + i * (eh - 13) / 5}" width="${len * ew}" height="2.3" rx="1.15" fill="${color}"/>`;
  return wall
    + `<rect x="${ex}" y="${ey}" width="${ew}" height="${eh}" rx="3.4" fill="#10131b" fill-opacity="0.94"/>`
    + `<circle cx="${ex + 5}" cy="${ey + 4.6}" r="1.2" fill="#ff6b62"/><circle cx="${ex + 9}" cy="${ey + 4.6}" r="1.2" fill="#f6c04d"/><circle cx="${ex + 13}" cy="${ey + 4.6}" r="1.2" fill="#3ddc84"/>`
    + line(0, 0, 0.22, "#a78bfa") + line(0, 0.26, 0.34, "#e6edf3")
    + line(1, 0.08, 0.3, "#5cb3ff") + line(1, 0.42, 0.2, "#8b949e")
    + line(2, 0.08, 0.16, "#3ddc84") + line(2, 0.28, 0.42, "#e6edf3")
    + line(3, 0.16, 0.36, "#f6c04d")
    + line(4, 0, 0.12, "#a78bfa") + `<rect x="${ex + 5 + 0.16 * ew}" y="${ey + 9 + 4 * (eh - 13) / 5}" width="2.4" height="4.2" rx="0.6" fill="#e6edf3"/>`;
}

const usb = (x: number, y: number) => `<rect x="${x}" y="${y}" width="8.5" height="3.6" rx="1.8" fill="#3a3e46"/>`;

const DRAW: Record<MachineKind, (mood: MachineMood, dark: boolean) => string> = {
  laptop: (mood, dark) => ground(80, 68, dark)
    + `<rect x="27" y="22" width="106" height="74" rx="6.5" fill="#14161b" stroke="${dark ? "#6a707b" : "#8d929c"}" stroke-width="1"/>`
    + screen(31, 26, 98, 64, 3, mood)
    + `<path d="M71 26h18v2.6q0 1.6-1.6 1.6H72.6Q71 30.2 71 28.6Z" fill="#14161b"/>`
    + `<path d="M12 96H148V99.5Q148 107.5 139 108.5H21Q12 107.5 12 99.5Z" fill="url(#deck)"/><path d="M12 96H148V97.5H12Z" fill="#ffffff" fill-opacity="0.75"/>`
    + `<path d="M66 96h28q0 3.8-4 3.8H70Q66 99.8 66 96Z" fill="#8f949d"/>`,
  mini: (mood, dark) => ground(80, 46, dark)
    + `<path d="M47 66Q49 62 54 62H106Q111 62 113 66L121 78Q122 80 120 82H40Q38 80 39 78Z" fill="url(#top)" stroke="${dark ? "#8f949d" : "#b9bdc5"}" stroke-width="0.8"/>`
    + `<rect x="37" y="74" width="86" height="35" rx="9" fill="url(#alu)"/><rect x="37.5" y="74.5" width="85" height="34" rx="8.5" fill="none" stroke="#ffffff" stroke-opacity="0.7"/>`
    + usb(48, 91) + usb(61, 91) + `<circle cx="75.5" cy="92.8" r="2" fill="#3a3e46"/>` + lamp(112, 92.8, mood),
  studio: (mood, dark) => ground(80, 48, dark)
    + `<path d="M46 42Q48 38 53 38H107Q112 38 114 42L122 53Q123 55 121 57H39Q37 55 38 53Z" fill="url(#top)" stroke="${dark ? "#8f949d" : "#b9bdc5"}" stroke-width="0.8"/>`
    + `<rect x="36" y="49" width="88" height="60" rx="9" fill="url(#alu)"/><rect x="36.5" y="49.5" width="87" height="59" rx="8.5" fill="none" stroke="#ffffff" stroke-opacity="0.7"/>`
    + usb(48, 90) + usb(61, 90) + `<rect x="76" y="90.4" width="20" height="2.8" rx="1.4" fill="#3a3e46"/>` + lamp(113, 91.8, mood),
  imac: (mood, dark) => ground(80, 34, dark)
    + `<path d="M68 90H92L95 107H65Z" fill="url(#alu)"/><rect x="54" y="106" width="52" height="4" rx="2" fill="url(#deck)"/>`
    + `<rect x="18" y="12" width="124" height="80" rx="6" fill="url(#alu)"/><rect x="18.5" y="12.5" width="123" height="79" rx="5.5" fill="none" stroke="${dark ? "#8f949d" : "#b9bdc5"}"/>`
    + screen(22, 16, 116, 62, 2.5, mood),
  tower: (mood, dark) => ground(80, 32, dark)
    + `<rect x="52" y="14" width="56" height="95" rx="6" fill="url(#dark)"/><rect x="52.5" y="14.5" width="55" height="94" rx="5.5" fill="none" stroke="#7b828e" stroke-opacity="${dark ? 0.75 : 0.45}"/>`
    + `<circle cx="62" cy="24" r="3.2" fill="#22252c" stroke="#8b919d" stroke-width="1"/><rect x="78" y="22.6" width="8" height="3" rx="1" fill="#14161b"/><rect x="89" y="22.6" width="8" height="3" rx="1" fill="#14161b"/>` + lamp(71, 24, mood, 1.4)
    + `<rect x="58" y="34" width="44" height="68" rx="4" fill="#14161b"/>`
    + [52, 84].map((cy) => `<circle cx="80" cy="${cy}" r="14" fill="#1b1e25" stroke="${mood === "offline" ? "#3d424c" : "url(#fan)"}" stroke-width="2"/>`
      + [0, 60, 120].map((a) => `<path d="M80 ${cy - 11}Q86 ${cy - 4} 80 ${cy}Q74 ${cy + 4} 80 ${cy + 11}" transform="rotate(${a} 80 ${cy})" fill="none" stroke="#4b515d" stroke-width="2.2"/>`).join("")
      + `<circle cx="80" cy="${cy}" r="3.2" fill="#3a3f4a"/>`).join(""),
  server: (mood, dark) => ground(80, 62, dark)
    + [36, 61, 86].map((y, i) => `<rect x="20" y="${y}" width="120" height="23" rx="3.5" fill="url(#steel)"/><rect x="20.5" y="${y + 0.5}" width="119" height="22" rx="3" fill="none" stroke="#8b919d" stroke-opacity="${dark ? 0.6 : 0.35}"/>`
      + [0, 1, 2, 3, 4].map((n) => `<rect x="${28 + n * 15}" y="${y + 6}" width="12" height="11" rx="1.6" fill="#15171c"/><rect x="${30 + n * 15}" y="${y + 14}" width="5" height="1.4" rx="0.7" fill="${mood === "offline" ? "#4b515d" : (n + i) % 3 ? "#3f8cf0" : "#7fd6ee"}"/>`).join("")
      + `<path d="M108 ${y + 8}h14M108 ${y + 11.5}h14M108 ${y + 15}h14" stroke="#15171c" stroke-width="1.6" stroke-linecap="round"/>` + lamp(131, y + 11.5, mood)).join(""),
};

const drawn = new Map<string, string>();
/** The picture as a data URI, drawn once per machine, mood and appearance. */
export function machineArt(kind: MachineKind, mood: MachineMood, dark: boolean): string {
  const key = `${kind}:${mood}:${dark}`;
  let uri = drawn.get(key);
  if (!uri) {
    uri = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 160 120">${DEFS}${DRAW[kind](mood, dark)}</svg>`)}`;
    drawn.set(key, uri);
  }
  return uri;
}

/** A machine, `height` points tall and 4:3; decoration beside its name, so it says nothing to a screen reader. */
export function MachineArt(props: { kind: MachineKind; mood: MachineMood; height: number }) {
  return (
    <Image
      src={machineArt(props.kind, props.mood, isDark())}
      accessibilityLabel=""
      style={{ width: (props.height * 4) / 3, height: props.height, opacity: props.mood === "offline" ? 0.55 : 1 }}
    />
  );
}

/** A machine by itself, at the head of its page: on a piece of the map's ground. */
export function MachinePortrait(props: { kind: MachineKind; mood: MachineMood; wide: boolean }) {
  return (
    <View style={{ flexShrink: 0, paddingHorizontal: props.wide ? 22 : 8, paddingTop: props.wide ? 10 : 6, paddingBottom: props.wide ? 14 : 8, borderRadius: corner.group, borderCurve: "continuous", borderWidth: 1, borderColor: colors.border, backgroundColor: isDark() ? colors.inset : colors.sidebar, ...finish.stage }}>
      <MachineArt kind={props.kind} mood={props.mood} height={props.wide ? 102 : 72} />
    </View>
  );
}
