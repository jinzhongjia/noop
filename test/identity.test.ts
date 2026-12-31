import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountIdentity, defaultAccount, opencodeCredentials, parseAgyLoginStatus, parseClaudeAuthStatus, parseDevinAuthStatus, refreshIdentities, resetIdentityCache } from "../src/accounts";
import { HOME_DIR } from "../src/core";

const dirs: string[] = [];
const old = { home: process.env.HOME, xdg: process.env.XDG_DATA_HOME };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "noop-identity-"));
  dirs.push(root);
  process.env.HOME = join(root, "home");
  process.env.XDG_DATA_HOME = join(root, "xdg");
  mkdirSync(process.env.HOME, { recursive: true });
  mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  resetIdentityCache();
  return root;
}
afterEach(() => {
  if (old.home === undefined) delete process.env.HOME; else process.env.HOME = old.home;
  if (old.xdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old.xdg;
  resetIdentityCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("opencode identity lists signed-in provider ids and never the credential value", () => {
  fixture();
  mkdirSync(join(process.env.XDG_DATA_HOME!, "opencode"), { recursive: true });
  const db = new Database(join(process.env.XDG_DATA_HOME!, "opencode", "opencode.db"));
  db.exec("CREATE TABLE credential (integration_id TEXT, active INTEGER, time_updated INTEGER, value TEXT)");
  db.exec("INSERT INTO credential VALUES ('opencode-go', 1, 1, 'super-secret-token'), ('anthropic', 1, 2, 'another-secret'), ('mcp_github', 1, 3, 'mcp-secret'), ('off', 0, 4, 'off-secret')");
  db.close();
  expect(opencodeCredentials().providers).toEqual(["anthropic", "opencode-go"]);
  const id = accountIdentity({ cli: "opencode", name: "default", dir: "", default: true })!;
  expect(id).toBe("anthropic, opencode-go");
  for (const secret of ["super-secret-token", "another-secret", "mcp-secret", "off-secret"]) expect(id).not.toContain(secret);
});

test("devin identity reads an email/user field from credentials.toml and never a token", () => {
  const root = fixture();
  const dir = join(process.env.XDG_DATA_HOME!, "devin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "credentials.toml"), `windsurf_api_key = "devin-secret-token"\nemail = "dev@example.com"\napi_server_url = "https://api.devin.example"\n`);
  const id = accountIdentity({ cli: "devin", name: "default", dir: "", default: true })!;
  expect(id).toBe("dev@example.com");
  expect(id).not.toContain("devin-secret-token");
  expect(id).not.toContain(root);
  // only a token is present: no identity rather than leaking it
  writeFileSync(join(dir, "credentials.toml"), `windsurf_api_key = "devin-secret-token"\n`);
  expect(accountIdentity({ cli: "devin", name: "default", dir: "", default: true })).toBeUndefined();
});

test("agy identity finds a non-secret account email, or says Gemini API key in API mode", () => {
  fixture();
  const dir = join(process.env.HOME!, ".gemini", "antigravity-cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "google_accounts.json"), JSON.stringify({ active: "agy@example.com", tokens: { refresh: "agy-secret" } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "gemini-3-pro" }));
  const id = accountIdentity({ cli: "agy", name: "default", dir: "", default: true })!;
  expect(id).toBe("agy@example.com");
  expect(id).not.toContain("agy-secret");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
  const api = accountIdentity({ cli: "agy", name: "default", dir: "", default: true, auth: "api" })!;
  expect(api).toMatch(/Gemini API/);
  expect(api).not.toContain("agy-secret");
});

test("auth status parsers return only non-secret identities", () => {
  expect(parseDevinAuthStatus("User:\n  Name: Alice Example\n  Email: alice@example.com\n  ID: user_secret_123\n")).toBe("alice@example.com");
  expect(parseDevinAuthStatus("User:\n  Name: Alice Example\n  Email: not-an-email\n")).toBe("Alice Example");
  expect(parseDevinAuthStatus("Name: /Users/alice/.config\n")).toBeUndefined();
  expect(parseDevinAuthStatus("User ID: alice-secret-token\n")).toBeUndefined();
  expect(parseDevinAuthStatus("Name: " + "a".repeat(200))!.length).toBe(120);
  expect(parseAgyLoginStatus("Signed in as user@example.com (Google OAuth).\n")).toBe("user@example.com");
  expect(parseAgyLoginStatus("Logged in with token secret@not-email")).toBeUndefined();
  expect(parseAgyLoginStatus("Signed in as not-an-email (Google OAuth)")).toBeUndefined();
  expect(parseClaudeAuthStatus(JSON.stringify({ authMethod: "oauth_token", email: "claude@example.com" }))).toBe("claude@example.com");
  expect(parseClaudeAuthStatus(JSON.stringify({ authMethod: "oauth_token", email: "" }))).toBeUndefined();
  expect(parseClaudeAuthStatus(JSON.stringify({ authMethod: "oauth_token" }))).toBeUndefined();
  expect(parseClaudeAuthStatus("not json")).toBeUndefined();
});

test("refreshIdentities probes in parallel once, caches results, and passes the setup-token to claude auth status", async () => {
  fixture();
  const stateFile = join(HOME_DIR, "accounts", "state.json");
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  const prevState = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : null;
  writeFileSync(stateFile, JSON.stringify({ seq: 0, accounts: { "claude-default": { token: "sk-ant-oat-refresh-secret" } } }));
  mkdirSync(join(process.env.XDG_DATA_HOME!, "devin"), { recursive: true });
  writeFileSync(join(process.env.XDG_DATA_HOME!, "devin", "credentials.toml"), `windsurf_api_key = "devin-refresh-secret"\n`);
  const oldToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const calls: { argv: string[]; env?: Record<string, string | undefined> }[] = [];
  const spawn = ((argv: string[], opts?: any) => {
    calls.push({ argv, env: opts?.env });
    const out = argv[0] === "claude" ? JSON.stringify({ authMethod: "oauth_token", email: "setup@example.com" })
      : argv[0] === "devin" ? "User:\n  Name: Devin User\n  Email: devin@example.com\n"
      : "Signed in as agy@example.com (Google OAuth).\n";
    return { stdout: new Response(out).body!, stderr: new Response("").body!, exited: Promise.resolve(0), kill() {} } as any;
  }) as unknown as typeof Bun.spawn;
  const which = () => "/fake";
  try {
    await Promise.all([
      refreshIdentities({} as any, { spawn, which }),
      refreshIdentities({} as any, { spawn, which }),
    ]);
    expect(calls.length).toBe(3);
    const byCli = new Map(calls.map((c) => [c.argv[0], c]));
    expect(byCli.get("claude")!.argv).toEqual(["claude", "auth", "status"]);
    expect(byCli.get("claude")!.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-refresh-secret");
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(oldToken);
    expect(byCli.get("devin")!.argv).toEqual(["devin", "auth", "status"]);
    expect(byCli.get("devin")!.env?.XDG_DATA_HOME).toBe(process.env.XDG_DATA_HOME);
    expect(byCli.get("agy")!.argv).toEqual(["agy", "login", "--status"]);

    const ids = ["claude", "devin", "agy"].map((cli) => accountIdentity(defaultAccount(cli)));
    expect(ids).toEqual(["setup@example.com", "devin@example.com", "agy@example.com"]);
    for (const id of ids) {
      expect(id).not.toContain("refresh-secret");
      expect(id).not.toContain("sk-ant-oat");
    }
    await refreshIdentities({} as any, { spawn, which });
    expect(calls.length).toBe(3); // cached for 10 minutes
  } finally {
    if (prevState === null) rmSync(stateFile, { force: true }); else writeFileSync(stateFile, prevState);
  }
});

test("refreshIdentities does not probe Claude without a Noop setup-token", async () => {
  fixture();
  const stateFile = join(HOME_DIR, "accounts", "state.json");
  mkdirSync(join(HOME_DIR, "accounts"), { recursive: true });
  const prevState = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : null;
  writeFileSync(stateFile, JSON.stringify({ seq: 0, accounts: {} }));
  const calls: string[][] = [];
  const spawn = ((argv: string[]) => {
    calls.push(argv);
    return { stdout: new Response("").body!, stderr: new Response("").body!, exited: Promise.resolve(0), kill() {} } as any;
  }) as unknown as typeof Bun.spawn;
  try {
    await refreshIdentities({} as any, { spawn, which: (c) => c === "claude" });
    expect(calls).toEqual([]);
  } finally {
    if (prevState === null) rmSync(stateFile, { force: true }); else writeFileSync(stateFile, prevState);
  }
});
