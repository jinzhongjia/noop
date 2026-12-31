import { expect, test } from "bun:test";
import { idleMs, idleMsFrom, ownerActive } from "../src/presence";
import { allowedParallel, heldForOwner } from "../src/resources";

// huacnlee-macbook at 2026-12-29 22:07: two agents building, an iOS simulator starting, the owner scrolling a list.
const mac = { cores: 8, load1: 14, loadRatio: 1.75, cpuBusyPct: 40, memFreePct: 40, diskFreeGB: 101, diskFreePct: 10, memTotalGB: 26 };
const cfg = { host: { max_parallel: 20 } } as any;

test("idle time comes from the HIDIdleTime line, in nanoseconds", () => {
  expect(idleMsFrom('  |   "HIDIdleTime" = 10252963083\n')).toBe(10252);
  expect(idleMsFrom("")).toBeNull();
});

test("a query that times out keeps the last known input, which goes on ageing", () => {
  const t = Date.now() + 86_400_000; // past anything cached
  const line = (ms: number) => () => `"HIDIdleTime" = ${ms * 1e6}`;
  expect(idleMs(t, line(5_000))).toBe(5_000);
  expect(idleMs(t + 10_000, line(0))).toBe(15_000); // cached for 30 s
  expect(idleMs(t + 60_000, () => "")).toBe(65_000);
  expect(idleMs(t + 700_000, () => "")).toBe(705_000);
  expect(idleMs(t + 800_000, line(1_000))).toBe(1_000);
});

test("the owner counts as present for ten minutes after the last input, on a Mac that is not unattended", () => {
  const at = (ms: number | null) => () => ms;
  expect(ownerActive({} as any, "darwin", at(10_000))).toBe(true);
  expect(ownerActive({} as any, "darwin", at(599_000))).toBe(true);
  expect(ownerActive({} as any, "darwin", at(600_000))).toBe(false);
  expect(ownerActive({ host: { unattended: true } } as any, "darwin", at(0))).toBe(false);
});

test("where nobody can tell, the heartbeat has no ownerActive instead of a false one, and nothing is held back", () => {
  const at = (ms: number | null) => () => ms;
  const readings = [ownerActive({} as any, "linux", at(0)), ownerActive({ host: { unattended: true } } as any, "linux", at(0)),
    ownerActive({} as any, "win32", at(0)), ownerActive({} as any, "darwin", at(null))];
  for (const unknown of readings) {
    const s = { ...mac, loadRatio: 29.39, ownerActive: unknown };
    expect(JSON.parse(JSON.stringify(s))).not.toHaveProperty("ownerActive");
    expect(allowedParallel(s, cfg, 0)).toBe(allowedParallel({ ...s, ownerActive: false }, cfg, 0));
    expect(heldForOwner(s, { resources: { owner_hold: ["ios"] } } as any, { requires: "ios" })).toBe(false);
  }
});

test("a fleet-wide max_parallel does not lift the hardware limit while the owner is at the Mac", () => {
  expect(allowedParallel(mac, cfg, 0)).toBe(20);
  expect(allowedParallel({ ...mac, ownerActive: false }, cfg, 0)).toBe(20);
  expect(allowedParallel({ ...mac, ownerActive: true }, cfg, 0)).toBe(4); // half of 8 cores, 26 GB at 6 GB each
  expect(allowedParallel({ ...mac, ownerActive: true }, { host: { max_parallel: 3 } } as any, 0)).toBe(3); // never raises it
  expect(allowedParallel({ ...mac, ownerActive: true }, { ...cfg, resources: { owner_parallel: 6 } } as any, 0)).toBe(6);
  expect(allowedParallel({ ...mac, ownerActive: true }, { host: { max_parallel: 0 } } as any, 0)).toBe(0);
});

test("a load spike stops new tasks only while the owner is at the Mac, and stops nothing that runs", () => {
  const spike = { ...mac, load1: 235.15, loadRatio: 29.39, cpuBusyPct: 65 };
  expect(allowedParallel({ ...spike, ownerActive: true }, cfg, 3)).toBe(3);
  expect(allowedParallel({ ...spike, ownerActive: true }, cfg, 0)).toBe(0);
  expect(allowedParallel(spike, cfg, 3)).toBe(20); // nobody there: CPU decides, as before
  // the usual reading of a Mac with a browser and a chat app open, which must not pin the fleet
  expect(allowedParallel({ ...mac, loadRatio: 3.9, ownerActive: true }, cfg, 1)).toBe(4);
});

test("owner_hold keeps tasks with those tags queued while the owner is there, and is off by default", () => {
  const here = { ...mac, ownerActive: true }, hold = { resources: { owner_hold: ["ios"] } } as any;
  expect(heldForOwner(here, {} as any, { requires: "ios" })).toBe(false);
  expect(heldForOwner(here, hold, { requires: "host:huacnlee-macbook,ios" })).toBe(true);
  expect(heldForOwner(here, hold, { requires: "bench" })).toBe(false);
  expect(heldForOwner(here, hold, {})).toBe(false);
  expect(heldForOwner({ ...mac, ownerActive: false }, hold, { requires: "ios" })).toBe(false);
});
