import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCargoTarget, cargoCacheRoot, hasCargoProject, releaseCargoTarget, sccacheEnv, staleCargoSlots } from "../src/build-cache";

const tmp = () => mkdtempSync(join(tmpdir(), "noop-cargo-"));
const cfg = (home: string) => ({ resources: { cargo_cache_dir: join(home, "cargo") }, host: { max_parallel: 4 } } as any);

test("concurrent slot acquisition gets distinct slots", async () => {
  const home = tmp();
  try {
    const c = cfg(home);
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => acquireCargoTarget("acme/core", "T-1", c, home)),
      Promise.resolve().then(() => acquireCargoTarget("acme/core", "T-2", c, home)),
    ]);
    expect(a?.dir).toBe(join(cargoCacheRoot(c, home), "acme-core", "slot-0"));
    expect(b?.dir).toBe(join(cargoCacheRoot(c, home), "acme-core", "slot-1"));
    expect(readFileSync(`${a!.dir}.lease.json`, "utf8")).toContain('"taskId":"T-1"');
    releaseCargoTarget(a!);
    releaseCargoTarget(b!);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("release allows reuse of slot-0 while preserving files inside", () => {
  const home = tmp();
  try {
    const c = cfg(home);
    const a = acquireCargoTarget("acme/core", "T-1", c, home)!;
    writeFileSync(join(a.dir, "artifact.bin"), "compiled");
    releaseCargoTarget(a);
    expect(existsSync(`${a.dir}.lease.json`)).toBe(false);
    const b = acquireCargoTarget("acme/core", "T-2", c, home)!;
    expect(b.dir).toBe(a.dir);
    expect(readFileSync(join(b.dir, "artifact.bin"), "utf8")).toBe("compiled");
    releaseCargoTarget(b);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("dead PID lease is reclaimed", () => {
  const home = tmp();
  try {
    const c = cfg(home);
    const a = acquireCargoTarget("dead/repo", "T-old", c, home)!;
    writeFileSync(a.leaseFile, JSON.stringify({ pid: 2_147_483_647, taskId: "T-old", acquiredAt: new Date().toISOString() }));
    const b = acquireCargoTarget("dead/repo", "T-new", c, home)!;
    expect(b.dir).toBe(a.dir);
    expect(JSON.parse(readFileSync(b.leaseFile, "utf8")).taskId).toBe("T-new");
    releaseCargoTarget(b);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("sccacheEnv respects opt-out, existing RUSTC_WRAPPER and missing binary", () => {
  const which = () => "/usr/local/bin/sccache";
  expect(sccacheEnv({} as any, {}, which)).toEqual({ RUSTC_WRAPPER: "/usr/local/bin/sccache" });
  expect(sccacheEnv({ resources: { sccache: false } } as any, {}, which)).toEqual({});
  expect(sccacheEnv({} as any, { RUSTC_WRAPPER: "/custom/wrap" }, which)).toEqual({});
  expect(sccacheEnv({} as any, {}, () => null)).toEqual({});
});

test("staleCargoSlots skips active leases", () => {
  const home = tmp();
  try {
    const c = cfg(home);
    const active = acquireCargoTarget("acme/core", "T-active", c, home)!;
    const repoDir = join(cargoCacheRoot(c, home), "acme-core");
    const stale = join(repoDir, "slot-1");
    mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(stale, old, old);
    utimesSync(active.dir, old, old);
    expect(staleCargoSlots(c, 7, home)).toEqual([stale]);
    releaseCargoTarget(active);
    expect(staleCargoSlots(c, 7, home).sort()).toEqual([active.dir, stale].sort());
    expect(statSync(stale).isDirectory()).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("hasCargoProject checks only cwd, cwd/app and cwd/repo", () => {
  const dir = tmp();
  try {
    expect(hasCargoProject(dir)).toBe(false);
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, "app", "Cargo.toml"), "[package]\nname='x'\n");
    expect(hasCargoProject(dir)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
