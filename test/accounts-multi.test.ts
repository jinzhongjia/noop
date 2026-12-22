import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimAuthState, releaseAuthState, restoreAuthState } from "../src/acp-run";
import { accountEnv, accountIdentity, classify, loginArgv } from "../src/accounts";
import { accountArgv } from "../src/runner";
import { sharedSecrets } from "../src/security";

const ACP_RUN = join(import.meta.dir, "..", "src", "acp-run.ts");
const tmp = () => mkdtempSync(join(tmpdir(), "noop-accts-"));

test("OpenCode and Devin accounts keep their logins apart under their own XDG_DATA_HOME; Devin runs in-process", async () => {
  const dir = tmp();
  try {
    expect(accountEnv({ cli: "opencode", name: "work", dir })).toEqual({ XDG_DATA_HOME: dir });
    expect(accountEnv({ cli: "devin", name: "work", dir })).toEqual({ XDG_DATA_HOME: dir, NOOP_DEVIN_IN_PROCESS: "1" });
    expect(accountEnv({ cli: "devin", name: "default", dir: "", default: true })).toEqual({});
    expect(await loginArgv({ cli: "devin", name: "work", dir })).toEqual(["devin", "--process-model", "in-process", "auth", "login", "--force-manual-token-flow"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Antigravity keeps one Google login per machine; an API-key account runs in Gemini API mode, at a gateway or not", () => {
  // the Google login account only picks that sign-in (none when the machine's own settings choose the API key)
  const own = accountEnv({ cli: "agy", name: "second", dir: "/nonexistent/never-made", auth: "oauth" });
  expect(own).toEqual({ NOOP_AGY_AUTH: "oauth-personal" });
  expect(existsSync("/nonexistent/never-made")).toBe(false);
  expect(accountEnv({ cli: "agy", name: "key", dir: "", auth: "api", api_key: "AIza-test" })).toEqual({ GEMINI_API_KEY: "AIza-test", NOOP_AGY_PROVIDER: "gemini", NOOP_AGY_AUTH: "gemini-api-key" });
  const gw = { cli: "agy", name: "gw", dir: "", auth: "api" as const, api_key: "k", base_url: "https://llm.example.com/gemini" };
  expect(accountEnv(gw)).toEqual({ GEMINI_API_KEY: "k", NOOP_AGY_PROVIDER: "gemini", NOOP_AGY_AUTH: "gemini-api-key", GOOGLE_GEMINI_BASE_URL: "https://llm.example.com/gemini" });
  expect(accountIdentity(gw)).toBe("llm.example.com");
  expect(accountIdentity({ cli: "agy", name: "key", dir: "", auth: "api", api_key: "AIza-test" })).toBe("generativelanguage.googleapis.com");
});

test("an OpenCode API-key account sets the key in OPENCODE_API_KEY or the variable it names", () => {
  const dir = tmp();
  try {
    expect(accountEnv({ cli: "opencode", name: "zen", dir, auth: "api", api_key: "sk-1" })).toEqual({ OPENCODE_API_KEY: "sk-1", XDG_DATA_HOME: dir });
    expect(accountEnv({ cli: "opencode", name: "or", dir, auth: "api", api_key: "sk-2", key_env: "OPENROUTER_API_KEY" })).toEqual({ OPENROUTER_API_KEY: "sk-2", XDG_DATA_HOME: dir });
    expect(accountEnv({ cli: "opencode", name: "bad", dir, auth: "api", api_key: "sk-3", key_env: "PATH; rm" })).toEqual({ OPENCODE_API_KEY: "sk-3", XDG_DATA_HOME: dir });
    expect(accountIdentity({ cli: "opencode", name: "or", dir, auth: "api", api_key: "sk-2", key_env: "OPENROUTER_API_KEY" })).toBe("OPENROUTER_API_KEY");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the account's command line: modelProvider merged into agy's settings, devin moved in-process, others untouched", () => {
  const agy = ["bun", "acp-run.ts", "--mode", "accept-edits", "--", "agy", "--settings", JSON.stringify({ permissions: { deny: ["x"] } }), "acp"];
  const out = accountArgv(agy, { NOOP_AGY_PROVIDER: "gemini" });
  expect(JSON.parse(out[7]!)).toEqual({ permissions: { deny: ["x"] }, modelProvider: "gemini" });
  expect(accountArgv(["agy", "-p", ""], { NOOP_AGY_PROVIDER: "gemini" })).toEqual(["agy", "--settings", '{"modelProvider":"gemini"}', "-p", ""]);
  expect(accountArgv(["bun", "x", "--", "devin", "--config", "c.json", "acp"], { NOOP_DEVIN_IN_PROCESS: "1" })).toEqual(["bun", "x", "--", "devin", "--process-model", "in-process", "--config", "c.json", "acp"]);
  expect(accountArgv(agy, {})).toEqual(agy);
  // over ACP the sign-in is picked in the session, with Antigravity's saved choice put back afterwards
  const viaAcp = accountArgv([process.execPath, ACP_RUN, "--mode", "accept-edits", "--", "agy", "acp"], { NOOP_AGY_AUTH: "gemini-api-key" });
  expect(viaAcp.slice(2, 5)).toEqual(["--auth", "gemini-api-key", "--auth-state"]);
  expect(viaAcp[5]).toEndWith(join(".gemini", "antigravity-cli", "cache", "acp-auth-state.json"));
  expect(accountArgv(["agy", "-p", ""], { NOOP_AGY_AUTH: "oauth-personal" })).toEqual(["agy", "-p", ""]); // print mode: no ACP sign-in
  expect(accountArgv(["/opt/my-agy-wrapper", "acp"], { NOOP_AGY_PROVIDER: "gemini" })).toEqual(["/opt/my-agy-wrapper", "acp"]);
});

test("an API key in the shared config.toml accounts is flagged", () => {
  expect(sharedSecrets({ accounts: [{ cli: "agy", name: "key", api_key: "AIza" }, { cli: "opencode", name: "w" }] })).toEqual(["[[accounts]] agy/key api_key"]);
});

test("Antigravity's saved ACP sign-in is put back after a run unless another run picked again since", () => {
  const dir = tmp();
  try {
    const f = join(dir, "acp-auth-state.json");
    writeFileSync(f, '{"methodId":"gemini-api-key"}');
    restoreAuthState(f, null, "gemini-api-key");
    expect(existsSync(f)).toBe(false); // there was none before: removed
    writeFileSync(f, '{"methodId":"gemini-api-key"}');
    restoreAuthState(f, '{"methodId":"oauth-personal"}', "gemini-api-key");
    expect(readFileSync(f, "utf8")).toBe('{"methodId":"oauth-personal"}');
    writeFileSync(f, '{"methodId":"oauth-personal"}'); // a later run picked the Google login: its exit restores it
    restoreAuthState(f, null, "gemini-api-key");
    expect(readFileSync(f, "utf8")).toBe('{"methodId":"oauth-personal"}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("acp-run picks the sign-in before the session and fails when the agent offers no such method", async () => {
  const dir = tmp();
  try {
    const server = join(dir, "fake-acp.ts"), state = join(dir, "state.json");
    writeFileSync(server, `
import { writeFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const dec = new TextDecoder(); let buf = "", authed = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true }); const lines = buf.split("\\n"); buf = lines.pop();
  for (const l of lines) {
    const m = JSON.parse(l);
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }] } });
    else if (m.method === "authenticate") { authed = m.params.methodId; writeFileSync(${JSON.stringify(state)}, JSON.stringify({ methodId: authed })); out({ jsonrpc: "2.0", id: m.id, result: {} }); }
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
    else if (m.method === "session/prompt") {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "signed in with " + (authed || "nothing") } } } });
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
}`);
    const run = (auth: string) => Bun.spawnSync([process.execPath, ACP_RUN, "--auth", auth, "--auth-state", state, "--deny-all", "--", process.execPath, server], { cwd: dir, stdin: new Blob(["hi"]), stdout: "pipe", stderr: "pipe" });
    const ok = run("gemini-api-key");
    expect(ok.stdout.toString()).toContain("signed in with gemini-api-key");
    expect(existsSync(state)).toBe(false); // none before the run: none after
    const bad = run("agent-platform");
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString()).toContain("the agent offers no agent-platform sign-in");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Devin's not-signed-in and Gemini's rejected-key errors count as login failures", () => {
  expect(classify("acp: Please log in to use Devin. Use `/login` to authenticate again.")).toBe("auth");
  expect(classify("agent executor error: Error 400, Message: API key not valid. Please pass a valid API key., reason:API_KEY_INVALID")).toBe("auth");
});

test("the machine page can pin an account for every agent CLI, not only Claude and Codex", async () => {
  const { setHostAuth } = await import("../src/server");
  expect(await setHostAuth("box", "gemini", "auto")).toBe("cli must be one of claude, codex, agy, opencode, devin");
  for (const cli of ["agy", "opencode", "devin"]) expect(await setHostAuth("box", cli, "bad mode!")).toBe("mode must be auto, oauth, api or an account name");
});

test.skipIf(process.platform === "win32")("a timed-out ACP call stops the agent too, even one that ignores SIGTERM, and its pipes close", async () => {
  const { callDeadline } = await import("../src/runner");
  const started = Date.now();
  // an agent that never answers and ignores SIGTERM, with stderr inherited from acp-run as the real ones are
  const proc = Bun.spawn([process.execPath, ACP_RUN, "--deny-all", "--", "sh", "-c", "trap '' TERM; echo started >&2; sleep 60"], { stdin: new Blob(["hi"]), stdout: "pipe", stderr: "pipe" });
  const deadline = callDeadline(proc, 500, 5000);
  const [, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  deadline.clear();
  expect(err).toContain("started");
  expect(Date.now() - started).toBeLessThan(8000); // SIGTERM at 0.5 s, acp-run kills the agent 3 s later
  expect(proc.exitCode === 143 || proc.signalCode !== null).toBe(true);
}, 20_000);

test("callDeadline gives up on the pipes once SIGTERM and SIGKILL have had their grace", async () => {
  const { callDeadline } = await import("../src/runner");
  const sent: string[] = [];
  const d = callDeadline({ kill: (s) => void sent.push(String(s)) }, 10, 20);
  await d.gaveUp;
  expect(sent).toEqual(["SIGTERM", "SIGKILL"]);
});

test("overlapping Antigravity runs put the owner's saved sign-in back only when the last one exits", () => {
  const dir = tmp();
  try {
    const f = join(dir, "acp-auth-state.json"), owner = '{"methodId":"oauth-personal"}';
    writeFileSync(f, owner);
    const a = String(process.pid), b = String(process.ppid); // two live processes stand in for two runs
    claimAuthState(f, "gemini-api-key", a); writeFileSync(f, '{"methodId":"gemini-api-key"}');
    claimAuthState(f, "oauth-personal", b); writeFileSync(f, owner);
    releaseAuthState(f, a);
    expect(readFileSync(f, "utf8")).toBe(owner); // B still running: nothing restored yet
    writeFileSync(f, '{"methodId":"gemini-api-key"}'); // B's agent saved something else of ours
    releaseAuthState(f, b);
    expect(readFileSync(f, "utf8")).toBe(owner); // the last exit restores what the first run found
    expect(existsSync(`${f}.noop-runs`)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
