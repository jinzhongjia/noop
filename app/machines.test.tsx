import { describe, expect, open, test } from "nsh/test";
import type { HostAccount, HostInfo, Status } from "./hub";
import { alongLine, chipName, fleetAccounts, fleetMap, fleetTotals, hardwareLine, machineKind, machinesOf, MAP, memoryGB, usageOf } from "./state/machines";
import { machineArt } from "./ui/machine-art";

const host = (name: string, extra: Partial<HostInfo> = {}): HostInfo => ({ host: name, caps: ["os:linux", "arch:x64"], ...extra });
const status = (hosts: HostInfo[], away: Status["away"] = [], done = 0): Status => ({ tasks: { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done }, active: [], decisions: [], hosts, away });

describe("what a machine is", () => {
  test("its reported hardware decides the drawing, then its name, then its system", () => {
    const kind = (name: string, extra: Partial<HostInfo> = {}) => machineKind(host(name, extra));
    expect(kind("a", { hw: { model: "Mac mini" } })).toBe("mini");
    expect(kind("a", { hw: { model: "Mac Studio" } })).toBe("studio");
    expect(kind("a", { hw: { model: "MacBook Air" } })).toBe("laptop");
    expect(kind("a", { hw: { model: "iMac" } })).toBe("imac");
    expect(kind("my-macbook", { hw: { model: "Mac Pro" } })).toBe("tower");
    expect(kind("a", { hw: { chassis: 10 } })).toBe("laptop");
    expect(kind("a", { hw: { model: "PowerEdge R650", chassis: 23 } })).toBe("server");
    expect(kind("mini", { hw: { model: "MS-7D75", chassis: 3 } })).toBe("tower");
    // a machine whose version does not report hardware yet
    expect(kind("jason-macmini-lb", { os: "macos" })).toBe("mini");
    expect(kind("huacnlee-macbook", { os: "macos" })).toBe("laptop");
    expect(kind("office", { os: "macos" })).toBe("mini");
    expect(kind("cloud-1")).toBe("server");
    expect(kind("omarchy")).toBe("tower");
  });

  test("processors and memory read as people say them", () => {
    expect(chipName("Apple M4 Pro")).toBe("M4 Pro");
    expect(chipName("AMD Ryzen 9 7900X 12-Core Processor")).toBe("Ryzen 9 7900X");
    expect(chipName("13th Gen Intel(R) Core(TM) i7-13700K")).toBe("Core i7-13700K");
    expect(chipName("Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz")).toBe("Xeon E5-2680 v4");
    expect(chipName("AMD Ryzen 7 PRO 7840U w/ Radeon 780M Graphics")).toBe("Ryzen 7 PRO 7840U");
    expect([26, 33, 34, 69, 137].map((memTotalGB) => memoryGB({ stats: { memTotalGB } }))).toEqual([24, 32, 32, 64, 128]);
    expect(memoryGB({ stats: {} })).toBe(null);
    expect(hardwareLine(host("a", { hw: { chip: "Apple M4" }, stats: { memTotalGB: 17 } }))).toBe("M4 · 16 GB");
    expect(hardwareLine(host("a", { arch: "x64" }))).toBe("Linux x64");
  });

  test("usage is what is in use, and a figure the machine does not send stays unknown", () => {
    expect(usageOf(host("a", { stats: { cpuBusyPct: 57.4, loadRatio: 3, memFreePct: 50, diskFreePct: 38 } }))).toEqual({ cpu: 57, mem: 50, disk: 62 });
    expect(usageOf(host("a", { stats: { loadRatio: 3 } }))).toEqual({ cpu: 100, mem: null, disk: null });
    expect(usageOf(host("a"))).toEqual({ cpu: null, mem: null, disk: null });
  });

  test("every machine has a drawing, and an offline one looks it", () => {
    for (const kind of ["laptop", "mini", "studio", "imac", "tower", "server"] as const) for (const dark of [true, false]) {
      const [working, idle, offline] = (["working", "idle", "offline"] as const).map((mood) => decodeURIComponent(machineArt(kind, mood, dark)));
      for (const svg of [working, idle, offline]) expect(svg.startsWith("data:image/svg+xml,<svg") && svg.endsWith("</svg>") && !/undefined|NaN/.test(svg)).toBe(true);
      expect(offline === idle).toBe(false);
      expect(working === idle).toBe(!["laptop", "imac"].includes(kind)); // only a screen shows the work
    }
  });
});

describe("the fleet", () => {
  test("machines keep their places: the primary, the others by name, the offline ones last", () => {
    const s = status([host("b10"), host("b2"), host("z", { primary: true })], [host("a"), host("b2")]);
    expect(machinesOf(s).map((m) => [m.host, !!m.away])).toEqual([["z", false], ["b2", false], ["b10", false], ["a", true]]);
    expect(machinesOf(null)).toEqual([]);
    expect(machinesOf({ ...status([host("a")]), away: undefined }).length).toBe(1); // an older hub
  });

  test("totals count what is online and the tasks listed now, not a heartbeat's count from before they ended", () => {
    const run = (id: string) => ({ id, title: id, agent: "lead" });
    const s = status([host("a", { busy: 1, running: [run("T-1"), run("T-2")], stats: { cores: 12 } }), host("b", { busy: 3, stats: { cores: 24 } }), host("d", { busy: 1, running: [] })], [host("c", { stats: { cores: 99 } })], 1234);
    expect(fleetTotals(s)).toEqual({ online: 3, known: 4, cores: 36, working: 5, done: 1234 });
  });

  test("an account shared by machines is one row with its state on each", () => {
    const acc = (state: "ok" | "cooldown") => [{ cli: "claude", name: "default", label: "Max", state } as HostAccount];
    const rows = fleetAccounts([host("a", { accounts: acc("ok") }), host("b", { accounts: acc("cooldown") }), host("c")]);
    expect(rows.map((r) => [r.key, r.label, r.on.map((x) => `${x.host}:${x.state}`)])).toEqual([["claude/default", "Max", ["a:ok", "b:cooldown"]]]);
  });
});

describe("the map", () => {
  test("cards never overlap or leave the map, whatever its width and the number of machines", () => {
    for (const width of [300, 334, 480, 620, 840, 1080]) for (let n = 1; n <= 13; n++) {
      const m = fleetMap(width, n, 140, 220);
      expect(m.cards.length).toBe(n);
      for (const [i, c] of m.cards.entries()) {
        expect(c.x >= -0.5 && c.x + m.card.width <= width + 0.5 && c.y + 220 <= m.height).toBe(true);
        for (const d of m.cards.slice(i + 1)) expect(Math.abs(c.x - d.x) >= m.card.width || Math.abs(c.y - d.y) >= 220).toBe(true);
      }
    }
  });

  test("no line runs through a card", () => {
    for (const width of [300, 334, 620, 840]) for (let n = 1; n <= 13; n++) {
      const m = fleetMap(width, n, 140, 220);
      for (const line of m.lines) for (let k = 1; k < line.length; k++) for (const c of m.cards) {
        const [a, b] = [line[k - 1], line[k]];
        const inX = Math.max(a.x, b.x) > c.x + 1 && Math.min(a.x, b.x) < c.x + m.card.width - 1;
        const inY = Math.max(a.y, b.y) > c.y + 1 && Math.min(a.y, b.y) < c.y + 219;
        expect([width, n, inX && inY]).toEqual([width, n, false]);
      }
    }
  });

  test("a dot follows the whole line at an even pace, around its corners", () => {
    const way = alongLine([{ x: 0, y: 0 }, { x: 0, y: 26 }, { x: 100, y: 26 }, { x: 100, y: 52 }]);
    expect([way[0].at, way[way.length - 1].at]).toEqual([0, 1]);
    expect(way[way.length - 1].y).toBe(52);
    for (let i = 1; i < way.length; i++) expect(way[i].at).toBeGreaterThan(way[i - 1].at);
    expect(way.some((p) => p.x === 0 && p.y === 26)).toBe(false); // the corner is cut round
    expect(alongLine([{ x: 5, y: 0 }, { x: 5, y: 40 }]).map((p) => p.at)).toEqual([0, 1]);
    expect(MAP.row / 2).toBeGreaterThan(MAP.radius);
  });
});

describe("the Machines page", () => {
  const demo = { storage: { "hub.url": "http://demo", "hub.token": "demo", "hub.notifyAsked": "1", "hub.lang": "en" }, network: {} };

  test("one sidebar entry opens the map; it names machines and agents, and the private things stay under it", async () => {
    const app = await open("./App.tsx", { ...demo, width: 1280, height: 860, platform: "macos" });
    await app.waitFor("id:sidebar-machines");
    expect(app.shows("id:sidebar-scroll >> text:studio")).toBe(false);
    await app.press("id:sidebar-machines");
    await app.waitFor("id:machine-studio");
    for (const id of ["linux-box", "mac-mini", "macbook", "rack-01"]) expect(app.shows(`id:machine-${id}`)).toBe(true);
    expect(app.shows("id:fleet-online >> text:4/5")).toBe(true);
    for (const secret of ["Weekly dependency audit", "Draft the launch blog post", "Review the open pull requests", "/192\\.168/", "/claude|codex|opencode/i"]) expect([secret, app.shows(`id:fleet-map >> text:${secret}`)]).toEqual([secret, false]);
    expect(app.shows("id:fleet-tasks >> text:Weekly dependency audit")).toBe(true);
    await app.press("id:working-T-0118");
    await app.waitFor("Task T-0118");
  });

  test("while the primary is offline the map says so and nothing moves on it", async () => {
    const URL = "https://noop.example.io", beat = { ...host("box", { running: [{ id: "T-1", title: "x", agent: "lead" }] }) };
    const at = (hub: Status["hub"]) => open("./App.tsx", { storage: { ...demo.storage, "hub.url": URL }, network: { [`GET ${URL}/api/status`]: { body: { ...status([beat]), hub } }, [`GET ${URL}/api/feed*`]: { body: { events: [] } } }, width: 1280, height: 860, platform: "macos" });
    const app = await at({ online: false });
    await app.press("id:sidebar-machines");
    await app.waitFor("id:fleet-map >> text:Primary offline");
    const up = await at({ online: true });
    await up.press("id:sidebar-machines");
    await up.waitFor("id:machine-box");
    expect(up.shows("Primary offline")).toBe(false);
  });

  test("a machine opens its page, an offline one does not, and back returns to the map", async () => {
    const app = await open("./App.tsx", { ...demo, width: 1280, height: 860, platform: "macos" });
    await app.press("id:sidebar-machines");
    await app.waitFor("id:machine-mac-mini");
    expect(app.shows("Seen 7 h ago")).toBe(true);
    await app.press("id:machine-mac-mini");
    await app.waitFor("Mac mini · M4 Pro · 48 GB");
    await app.press("label:Back to Machines");
    await app.waitFor("id:fleet-map");
  });
});
