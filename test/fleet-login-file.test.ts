import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGIN_FILE, processLoginRequests } from "../src/accounts";
import { requestHostLogin } from "../src/server";
import { HOME_DIR, P } from "../src/core";

const STATE = join(HOME_DIR, "accounts", "state.json");
const readState = () => JSON.parse(readFileSync(STATE, "utf8"));
const reset = () => {
  mkdirSync(P("journal"), { recursive: true });
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  rmSync(LOGIN_FILE(), { force: true });
  writeFileSync(STATE, JSON.stringify({ seq: 0, accounts: {} }));
};
const setHost = (name: string) => { const old = process.env.HUB_HOST; process.env.HUB_HOST = name; return () => { if (old === undefined) delete process.env.HUB_HOST; else process.env.HUB_HOST = old; }; };

test("primary writes per-host/per-CLI login requests with increasing seq and prunes stale entries", async () => {
  reset();
  const done = setHost("");
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  try {
    const cfg = { host: { name: "pc" } } as any;
    expect(await requestHostLogin(cfg, "box", "claude", "start")).toBe("ok");
    const first = JSON.parse(readFileSync(LOGIN_FILE(), "utf8"));
    expect(first.box.claude).toMatchObject({ action: "start" });
    expect(first.box.claude.seq).toBeGreaterThan(0);
    expect(typeof first.box.claude.at).toBe("string");

    expect(await requestHostLogin(cfg, "box", "claude", "code", "L-0003", "abcd")).toBe("ok");
    const second = JSON.parse(readFileSync(LOGIN_FILE(), "utf8"));
    expect(second.box.claude).toMatchObject({ action: "code", id: "L-0003", code: "abcd" });
    expect(second.box.claude.seq).toBeGreaterThan(first.box.claude.seq);

    // an old entry is pruned on the next write
    const withOld = { ...second, old: { codex: { seq: 1, action: "start", at: new Date(Date.now() - 31 * 60_000).toISOString() } } };
    writeFileSync(LOGIN_FILE(), JSON.stringify(withOld));
    expect(await requestHostLogin(cfg, "box", "codex", "cancel")).toBe("ok");
    const third = JSON.parse(readFileSync(LOGIN_FILE(), "utf8"));
    expect(third.old).toBeUndefined();
    expect(third.box.codex).toMatchObject({ action: "cancel" });

    // requestHostLogin validates its inputs too
    expect(await requestHostLogin(cfg, "bad host", "claude", "start")).toContain("host");
    expect(await requestHostLogin(cfg, "box", "nope", "start")).toContain("cli");
    expect(await requestHostLogin(cfg, "box", "claude", "code", "L-0003")).toContain("code");
  } finally { done(); }
});

test("the target machine acts on each seq once and ignores stale entries", async () => {
  reset();
  const done = setHost("box");
  const home = mkdtempSync(join(tmpdir(), "noop-login-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const which = spyOn(Bun, "which").mockReturnValue(null);
  try {
    const cfg = { host: { name: "box" } } as any;
    writeFileSync(LOGIN_FILE(), JSON.stringify({
      box: {
        claude: { seq: 10, action: "start", at: new Date().toISOString() },
      },
      other: { claude: { seq: 11, action: "start", at: new Date().toISOString() } },
    }));
    await processLoginRequests(cfg);
    const after = readState();
    expect(after.login_seq.claude).toBe(10);
    expect(after.accounts["claude-default"].login_error).toBeTruthy();
    expect(after.accounts["claude-default"].login_error).toMatch(/not installed|没有安装/i);

    // handled seq: clear the error and run again — the same request is not acted on a second time
    after.accounts["claude-default"].login_error = undefined;
    writeFileSync(STATE, JSON.stringify(after));
    await processLoginRequests(cfg);
    expect(readState().accounts["claude-default"].login_error).toBeUndefined();

    // stale entry (older than 30 min) is ignored, even with a newer seq
    writeFileSync(LOGIN_FILE(), JSON.stringify({
      box: { claude: { seq: 20, action: "start", at: new Date(Date.now() - 31 * 60_000).toISOString() } },
    }));
    await processLoginRequests(cfg);
    const stale = readState();
    expect(stale.login_seq.claude).toBe(10);
    expect(stale.accounts["claude-default"].login_error).toBeUndefined();
  } finally {
    which.mockRestore();
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
    done();
  }
});
