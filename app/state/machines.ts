// noop: the Machines page's pure logic (no UI, no I/O): what each machine is, the fleet's figures, and where the map draws
// the machines and the lines to them.
import { loadOf, osOf, type HostInfo, type Status } from "../hub";

/** The computers the app can draw (app/ui/machine-art.tsx). */
export type MachineKind = "laptop" | "mini" | "studio" | "imac" | "tower" | "server";

/** What a machine says about its hardware (src/hardware.ts). */
export type Hardware = {
  /** The maker's name for it: "Mac mini", "ThinkPad X1 Carbon Gen 11". */
  model?: string;
  /** "Apple M4 Pro", "AMD Ryzen 9 7900X 12-Core Processor". */
  chip?: string;
  /** SMBIOS chassis type (3 desktop, 10 notebook, 23 rack mount …). */
  chassis?: number;
};

/** A machine the hub knows but has not heard from lately. */
export type AwayHost = Pick<HostInfo, "host" | "caps" | "seen" | "os" | "arch" | "hw">;

/** A machine on the map, online or away. */
export type Machine = HostInfo & { away?: boolean };

const LAPTOP_CHASSIS = [8, 9, 10, 14, 30, 31, 32];
const SERVER_CHASSIS = [1, 17, 23, 28, 29];

/** Which drawing stands for a machine: its reported hardware first, then what its name says, then its system. */
export function machineKind(h: Pick<HostInfo, "host" | "caps" | "os" | "hw">): MachineKind {
  const byName = (s: string): MachineKind | null =>
    /macbook|laptop|notebook|thinkpad|book\b/i.test(s) ? "laptop" : /studio/i.test(s) ? "studio" : /imac/i.test(s) ? "imac" : /mini/i.test(s) ? "mini" : null;
  const model = h.hw?.model ?? "", chassis = h.hw?.chassis;
  if (chassis && LAPTOP_CHASSIS.includes(chassis)) return "laptop";
  if (chassis && SERVER_CHASSIS.includes(chassis)) return "server";
  if (chassis === 13) return "imac";
  const known = byName(model);
  if (known) return known;
  if (/mac pro/i.test(model)) return "tower";
  if (model || chassis) return "tower";
  return byName(h.host) ?? (/server|cloud|vps|ec2|node/i.test(h.host) ? "server" : (h.os ?? osOf(h as HostInfo)) === "macos" ? "mini" : "tower");
}

/** A processor's name as people say it: "13th Gen Intel(R) Core(TM) i7-13700K" → "Core i7-13700K". */
export function chipName(chip: string | undefined): string {
  return (chip ?? "")
    .replace(/\((R|TM)\)/gi, "").replace(/@.*$/, "").replace(/\b\d+th Gen\b/i, "").replace(/\b(\w+-Core )?Processor\b.*$/i, "").replace(/\bw(ith|\/) .*$/i, "").replace(/\bCPU\b/, "")
    .replace(/^\s*(Apple|AMD|Intel)\s+/i, "").replace(/\s+/g, " ").trim();
}

const SOLD_GB = [4, 8, 16, 18, 24, 32, 36, 48, 64, 96, 128, 192, 256, 384, 512];
/** The memory a machine was sold with: it reports decimal gigabytes, less what its firmware keeps ("34" is a 32 GB machine). */
export function memoryGB(h: Pick<HostInfo, "stats">): number | null {
  const gb = Number(h.stats?.memTotalGB);
  if (!(gb > 0)) return null;
  const real = (gb * 1e9) / 2 ** 30;
  return SOLD_GB.find((s) => Math.abs(s - real) / s < 0.07) ?? Math.round(real);
}

const OS_NAME: Record<string, string> = { macos: "macOS", linux: "Linux", windows: "Windows" };
export const osName = (h: Pick<HostInfo, "os" | "caps">) => { const os = h.os ?? osOf(h as HostInfo); return OS_NAME[os] ?? os; };

/** One line on what a machine is: "M4 Pro · 64 GB", or its system while it has not said. */
export function hardwareLine(h: HostInfo): string {
  const gb = memoryGB(h);
  return [chipName(h.hw?.chip) || [osName(h), h.arch].filter(Boolean).join(" "), gb ? `${gb} GB` : ""].filter(Boolean).join(" · ");
}

/** CPU, memory and disk in use, in percent; null where the machine does not say. */
export function usageOf(h: HostInfo): { cpu: number | null; mem: number | null; disk: number | null } {
  const pct = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.max(0, Math.min(100, Math.round(x))) : null);
  const free = (x: unknown) => { const p = pct(x); return p === null ? null : 100 - p; };
  return { cpu: pct(h.stats?.cpuBusyPct) ?? (h.stats?.loadRatio === undefined ? null : loadOf(h)), mem: free(h.stats?.memFreePct), disk: free(h.stats?.diskFreePct) };
}

/** Every machine in a lasting order, so none moves as work comes and goes: the primary, the others by name, then the away ones. */
export function machinesOf(s: Status | null): Machine[] {
  const byName = (a: { host: string }, b: { host: string }) => a.host.localeCompare(b.host, "en", { numeric: true });
  const online = [...(s?.hosts ?? [])].sort((a, b) => Number(!!b.primary) - Number(!!a.primary) || byName(a, b));
  const away = (s?.away ?? []).filter((a) => !online.some((h) => h.host === a.host)).sort(byName);
  return [...online, ...away.map((h) => ({ ...h, away: true }))];
}

/** How many agents work on a machine: the tasks listed for it. Its own count comes with a heartbeat, minutes late, so it
 *  only stands in for a list an older hub does not send. */
export const workingOn = (h: HostInfo) => h.running?.length ?? h.busy ?? 0;

/** The fleet in four numbers. */
export function fleetTotals(s: Status | null): { online: number; known: number; cores: number; working: number; done: number } {
  const all = machinesOf(s), on = all.filter((m) => !m.away);
  return {
    online: on.length, known: all.length,
    cores: on.reduce((n, h) => n + (h.stats?.cores ?? 0), 0),
    working: on.reduce((n, h) => n + workingOn(h), 0),
    done: s?.tasks.done ?? 0,
  };
}

type Account = NonNullable<HostInfo["accounts"]>[number];
/** An AI account and how it is on each machine that has it. */
export type FleetAccount = { key: string; cli: string; name: string; label?: string; auth?: string; on: { host: string; state: Account["state"]; until?: string; active?: boolean }[] };
/** The accounts of all machines, each once. */
export function fleetAccounts(hosts: HostInfo[]): FleetAccount[] {
  const out = new Map<string, FleetAccount>();
  for (const h of hosts) for (const a of h.accounts ?? []) {
    const name = a.name ?? "default";
    const key = `${a.cli}/${name}`;
    const label = (a as { label?: string }).label;
    const row = out.get(key) ?? { key, cli: a.cli, name, label, auth: a.auth, on: [] };
    row.label ??= label;
    row.on.push({ host: h.host, state: a.state, until: a.until, active: a.active });
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => a.cli.localeCompare(b.cli));
}

// ---------------------------------------------------------------- the map

export type Point = { x: number; y: number };
export type FleetMap = {
  height: number;
  card: { width: number; height: number };
  /** Where each machine's card stands, in order. */
  cards: Point[];
  /** The line from the hub to the top of each card, as corner points. */
  lines: Point[][];
};

/** The map's measures (points): a card's least and largest width, the gap between cards, and the room a line needs above a row. */
export const MAP = { minCard: 144, maxCard: 212, gap: 14, row: 52, radius: 14 } as const;

/**
 * Places `count` cards under a hub whose bottom is at (`width` / 2, `top`). One row while they fit; else rows of an even
 * number, never one, so the trunk to the lower rows runs down the gap in the middle. A short last row stands in the middle, and
 * when it has an odd number of cards the trunk meets its middle card from above.
 */
export function fleetMap(width: number, count: number, top: number, cardHeight: number): FleetMap {
  const fit = Math.max(1, Math.floor((width + MAP.gap) / (MAP.minCard + MAP.gap)));
  const cols = count <= fit ? Math.max(1, count) : Math.max(2, fit - (fit % 2));
  const cardWidth = Math.floor(Math.min(MAP.maxCard, (width - (cols - 1) * MAP.gap) / cols));
  const mid = width / 2, cards: Point[] = [], lines: Point[][] = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / cols), inRow = Math.min(cols, count - row * cols);
    const left = mid - (inRow * cardWidth + (inRow - 1) * MAP.gap) / 2;
    const x = left + (i % cols) * (cardWidth + MAP.gap), y = top + MAP.row + row * (cardHeight + MAP.row);
    const end = { x: x + cardWidth / 2, y }, bus = y - MAP.row / 2;
    cards.push({ x, y });
    lines.push(Math.abs(end.x - mid) < 1 ? [{ x: mid, y: top }, { x: mid, y }] : [{ x: mid, y: top }, { x: mid, y: bus }, { x: end.x, y: bus }, end]);
  }
  const rows = Math.ceil(count / cols) || 0;
  return { height: top + rows * (cardHeight + MAP.row), card: { width: cardWidth, height: cardHeight }, cards, lines };
}

/** A line with its corners rounded, as points close enough to move along, each with its share of the way (0 to 1). */
export function alongLine(line: Point[], radius: number = MAP.radius): { at: number; x: number; y: number }[] {
  const pts: Point[] = [line[0]];
  for (let i = 1; i < line.length - 1; i++) {
    const [a, b, c] = [line[i - 1], line[i], line[i + 1]];
    const len = (p: Point, q: Point) => Math.hypot(q.x - p.x, q.y - p.y);
    const r = Math.min(radius, len(a, b) / 2, len(b, c) / 2);
    const toward = (to: Point) => ({ x: b.x + ((to.x - b.x) / len(b, to)) * r, y: b.y + ((to.y - b.y) / len(b, to)) * r });
    const from = toward(a), till = toward(c);
    for (let k = 0; k <= 4; k++) { // the corner's quadratic curve, as the map draws it
      const t = k / 4, u = 1 - t;
      pts.push({ x: u * u * from.x + 2 * u * t * b.x + t * t * till.x, y: u * u * from.y + 2 * u * t * b.y + t * t * till.y });
    }
  }
  pts.push(line[line.length - 1]);
  const way = [0];
  for (let i = 1; i < pts.length; i++) way.push(way[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const total = way[way.length - 1] || 1;
  return pts.map((p, i) => ({ at: way[i] / total, ...p })).filter((p, i, all) => i === 0 || p.at > all[i - 1].at);
}
