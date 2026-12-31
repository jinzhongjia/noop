import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accounts, accountsInfo, pendingLoginIds, startLogin } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";
import * as notifications from "../src/notify";

const STATE = join(HOME_DIR, "accounts", "state.json");
const readState = () => JSON.parse(readFileSync(STATE, "utf8"));
const waitFor = async (fn: () => boolean) => { for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); };

function withHome(fn: (home: string) => Promise<void> | void) {
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prevState = existsSync(STATE) ? readFileSync(STATE, "utf8") : null;
  writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
  const home = mkdtempSync(join(tmpdir(), "noop-login-state-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const restore = () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
    if (prevState === null) writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
    else writeFileSync(STATE, prevState);
  };
  try {
    const out = fn(home);
    if (out instanceof Promise) return out.finally(restore);
    restore();
  } catch (e) { restore(); throw e; }
}

test("startLogin refuses a gateway/API-key account with a journal line and login_error, without spawning", async () => {
  await withHome(async (home) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "gateway-token-for-test" } }));
    const a = accounts({}, "claude")[0];
    expect(a.auth).toBe("api");
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("must not spawn"); });
    const notify = spyOn(notifications, "notify").mockResolvedValue([]);
    try {
      await startLogin(a, { host: { name: "box" } } as any);
      expect(spawn).not.toHaveBeenCalled();
      const st = readState().accounts["claude-default"];
      expect(st.login_error).toBeTruthy();
      expect(st.login).toBeUndefined();
      expect(pendingLoginIds().size).toBe(0);
      const journal = readFileSync(P("journal", `${new Date().toLocaleDateString("sv-SE")}.md`), "utf8");
      expect(journal).toMatch(/gateway\/API-key/);
    } finally {
      spawn.mockRestore();
      notify.mockRestore();
    }
  });
});

test("a failed manual Login again keeps a working/cooling account un-parked", async () => {
  await withHome(async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: { "codex-default": {
      needs_login: false, cooldown_until: future, login_fails: 2,
    } } }));
    const empty = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { finish = resolve; });
    const proc = { stdout: empty(), stderr: empty(), exited, kill() {}, terminal: undefined, stdin: { write() {}, flush() {} } } as any;
    const which = spyOn(Bun, "which").mockImplementation((cli) => cli === "codex" ? "/fake/codex" : null);
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => proc);
    const notify = spyOn(notifications, "notify").mockResolvedValue([]);
    try {
      const a = accounts({}, "codex")[0];
      await startLogin(a, { host: { name: "box" } } as any, { manual: true });
      expect(spawn).toHaveBeenCalledTimes(1);
      finish(1);
      await waitFor(() => readState().accounts["codex-default"].login === undefined && !!readState().accounts["codex-default"].login_error);
      const st = readState().accounts["codex-default"];
      expect(st.needs_login).toBeFalsy();
      expect(st.cooldown_until).toBe(future);
      expect(st.login_error).toBeTruthy();
      expect(st.login).toBeUndefined();
      expect(st.login_fails).toBe(2);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      which.mockRestore();
      spawn.mockRestore();
      notify.mockRestore();
    }
  });
});

test("a live login is recorded in AccountInfo with its link and code, then cleared when it finishes", async () => {
  await withHome(async () => {
    let outCtl!: ReadableStreamDefaultController<Uint8Array>;
    const out = new ReadableStream<Uint8Array>({ start(c) { outCtl = c; } });
    const empty = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { finish = resolve; });
    const proc = { stdout: out, stderr: empty(), exited, kill() {}, terminal: undefined, stdin: { write() {}, flush() {} } } as any;
    const which = spyOn(Bun, "which").mockImplementation((cli) => cli === "codex" ? "/fake/codex" : null);
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => proc);
    const notify = spyOn(notifications, "notify").mockResolvedValue([]);
    try {
      const a = accounts({}, "codex")[0];
      await startLogin(a, { host: { name: "box" } } as any);
      expect(spawn).toHaveBeenCalledTimes(1);
      outCtl.enqueue(new TextEncoder().encode("Open https://login.example/auth and enter code ABCD-1234\n"));
      outCtl.close();
      await waitFor(() => readState().accounts["codex-default"].login?.url === "https://login.example/auth");
      const live = accountsInfo({ host: { name: "box" } } as any)[0].login;
      expect(live).toMatchObject({ url: "https://login.example/auth", code: "ABCD-1234", needs_code: false });
      expect(typeof live!.id).toBe("string");
      expect(live!.started).toBeGreaterThan(0);
      finish(0);
      await waitFor(() => readState().accounts["codex-default"].login === undefined);
      expect(accountsInfo({ host: { name: "box" } } as any)[0].login).toBeUndefined();
      expect(readState().accounts["codex-default"].needs_login).toBe(false);
    } finally {
      which.mockRestore();
      spawn.mockRestore();
      notify.mockRestore();
    }
  });
});
