import { expect, test } from "bun:test";
import { loginSpawn } from "../src/accounts";

test("codex device login runs without a script wrapper on every platform", () => {
  const cmd = ["codex", "login", "--device-auth"];
  for (const platform of ["darwin", "linux", "win32"]) expect(loginSpawn("codex", cmd, platform, true)).toEqual({ argv: cmd, pty: false });
});

test("claude setup-token gets a real pseudo-terminal on macOS instead of BSD script", () => {
  const cmd = ["claude", "setup-token"];
  expect(loginSpawn("claude", cmd, "darwin", true)).toEqual({ argv: cmd, pty: true });
  expect(loginSpawn("claude", cmd, "linux", true)).toEqual({ argv: ["script", "-qfec", "'claude' 'setup-token'", "/dev/null"], pty: false });
  expect(loginSpawn("claude", cmd, "win32", false)).toEqual({ argv: cmd, pty: false });
});

test.skipIf(process.platform !== "darwin")("a piped child under the macOS plan is not wrapped in script (no tcgetattr exit 1)", async () => {
  const { argv } = loginSpawn("codex", ["sh", "-c", "echo https://example.test/device ABCD-12345"], "darwin");
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const [out, err] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text()];
  expect(await proc.exited).toBe(0);
  expect(err).not.toContain("tcgetattr");
  expect(out).toContain("ABCD-12345");
});

test.skipIf(process.platform === "win32")("the pty plan gives the child a terminal and accepts typed input", async () => {
  let out = "";
  const proc = Bun.spawn(["sh", "-c", "test -t 0 && echo TTY; read x; echo got:$x"], {
    terminal: { cols: 500, rows: 50, data: (_t, d) => { out += new TextDecoder().decode(d); } },
  });
  proc.terminal!.write("abc\r");
  expect(await proc.exited).toBe(0);
  expect(out).toContain("TTY");
  expect(out).toContain("got:abc");
});

test("claude setup-token login is never given --settings (it rejects the flag and exits 1)", async () => {
  const { loginArgv } = await import("../src/accounts");
  for (const auth of ["oauth", "api", undefined] as const) {
    expect(await loginArgv({ cli: "claude", name: "default", dir: "", default: true, auth })).toEqual(["claude", "setup-token"]);
  }
  expect(await loginArgv({ cli: "codex", name: "default", dir: "", default: true })).toEqual(["codex", "login", "--device-auth"]);
});

test("a login code is typed first and Enter is pressed in a separate later write", async () => {
  const { typeLoginCode } = await import("../src/accounts");
  const writes: string[] = [];
  typeLoginCode((s) => writes.push(s), "  abc#def \n", 20);
  expect(writes).toEqual(["abc#def"]);
  await Bun.sleep(60);
  expect(writes).toEqual(["abc#def", "\r"]);
});

test("Antigravity, Devin and OpenCode sign in from a link too: devin in a terminal, the others over pipes", async () => {
  const { loginArgv } = await import("../src/accounts");
  expect(await loginArgv({ cli: "agy", name: "default", dir: "", default: true })).toEqual(["agy", "login", "--no-browser"]);
  expect(await loginArgv({ cli: "devin", name: "default", dir: "", default: true })).toEqual(["devin", "auth", "login", "--force-manual-token-flow"]);
  expect(loginSpawn("agy", ["agy"], "darwin", true)).toEqual({ argv: ["agy"], pty: false });
  expect(loginSpawn("opencode", ["opencode"], "linux", true)).toEqual({ argv: ["opencode"], pty: false });
  expect(loginSpawn("devin", ["devin", "auth"], "darwin", true)).toEqual({ argv: ["devin", "auth"], pty: true });
  expect(loginSpawn("devin", ["devin", "auth"], "linux", true)).toEqual({ argv: ["script", "-qfec", "'devin' 'auth'", "/dev/null"], pty: false });
});

test("OpenCode signs in again with a device code where the provider has one, never by key or browser redirect", async () => {
  const { opencodeLoginTarget } = await import("../src/accounts");
  const ints = [
    { id: "opencode", methods: [{ type: "oauth", id: "device" }, { type: "key" }] },
    { id: "openai", methods: [{ type: "oauth", id: "chatgpt-browser" }, { type: "oauth", id: "chatgpt-headless" }, { type: "key" }] },
    { id: "gitlab", methods: [{ type: "oauth", id: "pkce" }] },
    { id: "anthropic", methods: [{ type: "key" }, { type: "env", names: ["ANTHROPIC_API_KEY"] }] as any },
  ];
  expect(opencodeLoginTarget(ints, ["opencode"])).toEqual(["opencode", "device"]);
  expect(opencodeLoginTarget(ints, [], "openai/gpt-6")).toEqual(["openai", "chatgpt-headless"]);
  expect(opencodeLoginTarget(ints, ["gitlab", "anthropic"])).toBeNull();
  expect(opencodeLoginTarget(ints, ["anthropic"], "opencode/x")).toEqual(["opencode", "device"]);
  expect(opencodeLoginTarget(ints, ["openai", "opencode"], "opencode/x")).toEqual(["opencode", "device"]); // not openai first
  expect(opencodeLoginTarget([], ["opencode"])).toBeNull();
  // the configured model decides: its provider's integration, never an unrelated signed-in one
  const providers = [{ id: "opencode-go", integrationID: "opencode" }, { id: "openai", integrationID: "openai" }];
  const withGo = [...ints, { id: "opencode-go", methods: [{ type: "key" }] }];
  expect(opencodeLoginTarget(withGo, ["openai"], "opencode-go/deepseek-v4.1-flash", providers)).toEqual(["opencode", "device"]);
  expect(opencodeLoginTarget(ints, ["openai"], "gitlab/duo", providers)).toBeNull();
  expect(opencodeLoginTarget(ints, ["openai"], "anthropic/claude-x", providers)).toBeNull();
});

test("terminal escapes are stripped, an OSC 8 link ended by ST included, keeping the link text", async () => {
  const { stripTerminal } = await import("../src/accounts");
  const devin = "Visit \x1b]8;;https://app.devin.ai/auth/cli/continue?state=s\x1b\\https://app.devin.ai/auth/cli/continue?state=s\x1b]8;;\x1b\\ to sign in\r\n\x1b[?2004l";
  expect(stripTerminal(devin)).toBe("Visit https://app.devin.ai/auth/cli/continue?state=s to sign in\r\n");
  expect(stripTerminal("\x1b]0;title\x07\x1b[1mhttps://x.test/a\x1b[0m\n")).toBe("https://x.test/a\n");
});

test("an escape split across output chunks is stripped once it is whole, and an open one waits", async () => {
  const { loginText: open } = await import("../src/accounts");
  const out = "Visit \x1b]8;;https://app.devin.ai/auth?state=s\x1b\\https://app.devin.ai/auth?state=s\x1b]8;;\x1b\\ to sign in\n";
  for (const cut of [3, 8, 18, 40, 50, 60]) {
    expect(open(out.slice(0, cut))).not.toContain("\x1b");
    expect(open(out.slice(0, cut) + out.slice(cut))).toBe("Visit https://app.devin.ai/auth?state=s to sign in\n");
  }
});
