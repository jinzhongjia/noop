// Per-machine model discovery for the agent CLIs. Runs locally only (no Worker requests); the heartbeat carries the
// cached list so the app's model picker shows real IDs. Import-free of ./core so core can import this without cycles.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { killTree } from "./spawn";

export type ModelOption = { id: string; name?: string };
export type ModelCatalogEntry = { models: ModelOption[]; at: string; fp: string; error?: string };
export type ModelCatalog = Record<string, ModelCatalogEntry>;
export type ModelRefreshResult = { cli: string; count: number; error?: string };

export const MODEL_REFRESH_MS = 30 * 60_000;

const MODEL_CLIS = ["codex", "opencode", "devin", "agy"] as const;

const cleanModels = (models: ModelOption[]): ModelOption[] => {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const m of models) {
    if (!m || typeof m.id !== "string") continue;
    const id = m.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof m.name === "string" ? m.name.trim() : "";
    out.push(name ? { id, name } : { id });
  }
  return out;
};

/** `opencode models` prints one model id per line. */
export function parseOpencodeModels(text: string): ModelOption[] {
  return cleanModels(
    text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((id) => ({ id })),
  );
}

/** One `model/list` page from `codex app-server`: skip hidden entries and carry the next cursor. */
export function parseCodexModelPage(json: unknown): { models: ModelOption[]; nextCursor?: string } {
  let doc: any = json;
  if (typeof json === "string") {
    try { doc = JSON.parse(json); } catch { doc = null; }
  }
  const data = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc?.result?.data) ? doc.result.data : Array.isArray(doc) ? doc : [];
  const models: ModelOption[] = [];
  for (const m of data) {
    if (!m || typeof m !== "object" || m.hidden === true) continue;
    const rawId = typeof m.id === "string" ? m.id : typeof m.model === "string" ? m.model : "";
    const id = rawId.trim();
    if (!id) continue;
    const name = typeof m.displayName === "string" ? m.displayName.trim() : typeof m.name === "string" ? m.name.trim() : "";
    models.push(name ? { id, name } : { id });
  }
  const rawNext = doc?.nextCursor ?? doc?.result?.nextCursor;
  const next = typeof rawNext === "string" && rawNext ? rawNext : undefined;
  return { models: cleanModels(models), ...(next ? { nextCursor: next } : {}) };
}

/** An ACP `session/new` result: the model select's options, then any extra `models.availableModels` ids. */
export function parseAcpSessionModels(sessionNewResult: unknown): ModelOption[] {
  const raw = (sessionNewResult ?? {}) as any;
  const r = raw.result && typeof raw.result === "object" ? raw.result : raw;
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  const add = (id: unknown, name?: unknown) => {
    if (typeof id !== "string") return;
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    const nm = typeof name === "string" ? name.trim() : "";
    out.push(nm ? { id: clean, name: nm } : { id: clean });
  };
  const configs = Array.isArray(r.configOptions) ? r.configOptions : [];
  const model = configs.find((c: any) => c?.category === "model" && c?.type === "select");
  if (model && Array.isArray(model.options)) {
    for (const o of model.options) add(o?.value ?? o?.id, o?.name);
  }
  const available = Array.isArray(r?.models?.availableModels) ? r.models.availableModels : [];
  for (const m of available) add(m?.modelId ?? m?.id ?? m?.value, m?.name ?? m?.displayName);
  return out;
}

type SpawnIo = {
  proc: ReturnType<typeof Bun.spawn>;
  dir: string;
  send: (v: unknown) => void;
  closeStdin: () => void;
  nextLine: () => Promise<string | null>;
  stderr: () => Promise<string>;
};

async function spawnInTemp<T>(argv: string[], timeoutMs: number, drive: (io: SpawnIo) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "noop-models-"));
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
  } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    throw e;
  }
  const lines: string[] = [];
  let waiter: (() => void) | null = null;
  let eof = false;
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  const reader = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        if (parts.length) { lines.push(...parts); wake(); }
      }
      buf += dec.decode();
      if (buf) lines.push(buf);
    } catch {}
    eof = true;
    wake();
  })();
  const stderr = (async () => {
    try { return await new Response(proc.stderr as ReadableStream<Uint8Array>).text(); } catch { return ""; }
  })();
  const nextLine = async (): Promise<string | null> => {
    for (;;) {
      if (lines.length) return lines.shift()!;
      if (eof) return null;
      await new Promise<void>((resolve) => { waiter = resolve; });
    }
  };
  const stdin = proc.stdin as { write?: (s: string) => unknown; flush?: () => void; end?: () => void } | undefined;
  const send = (v: unknown) => {
    try {
      stdin?.write?.((typeof v === "string" ? v : JSON.stringify(v)) + "\n");
      stdin?.flush?.();
    } catch {}
  };
  const closeStdin = () => { try { stdin?.end?.(); } catch {} };
  const kill = (sig: NodeJS.Signals) => { try { killTree(proc, sig); } catch {} };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    return await Promise.race([drive({ proc, dir, send, closeStdin, nextLine, stderr: () => stderr }), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    closeStdin();
    kill("SIGTERM");
    const exited = await Promise.race([
      proc.exited.then(() => true, () => true),
      Bun.sleep(2000).then(() => false),
    ]);
    if (!exited) {
      kill("SIGKILL");
      await Promise.race([proc.exited.then(() => true, () => true), Bun.sleep(2000)]);
    }
    void reader.catch(() => {});
    void stderr.catch(() => {});
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

export async function discoverOpencode(): Promise<ModelOption[]> {
  return spawnInTemp(["opencode", "models"], 20_000, async (io) => {
    const out: string[] = [];
    for (;;) {
      const line = await io.nextLine();
      if (line === null) break;
      out.push(line);
    }
    const code = await io.proc.exited;
    if (code !== 0) {
      const err = (await io.stderr()).trim().split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
      throw new Error(err.slice(0, 200) || `opencode models exited ${code}`);
    }
    return parseOpencodeModels(out.join("\n"));
  });
}

function rpcClient(io: SpawnIo, version?: string) {
  let nextId = 0;
  const waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  const send = (method: string, params: unknown, id?: number) => {
    io.send({ ...(version ? { jsonrpc: version } : {}), ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) });
  };
  const call = (method: string, params?: unknown) => new Promise<any>((ok, fail) => {
    const id = ++nextId;
    waiting.set(id, { ok, fail });
    send(method, params, id);
  });
  const notify = (method: string, params?: unknown) => send(method, params);
  const pump = (async () => {
    for (;;) {
      const line = await io.nextLine();
      if (line === null) break;
      if (!line.trim()) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (!m || m.id === undefined || m.method !== undefined) continue;
      const w = waiting.get(m.id);
      if (!w) continue;
      waiting.delete(m.id);
      if (m.error) w.fail(new Error(String(m.error?.message ?? JSON.stringify(m.error))));
      else w.ok(m.result);
    }
    for (const w of waiting.values()) w.fail(new Error("the CLI exited before answering"));
    waiting.clear();
  })();
  return { call, notify, pump };
}

export async function discoverCodex(): Promise<ModelOption[]> {
  return spawnInTemp(["codex", "app-server"], 20_000, async (io) => {
    const rpc = rpcClient(io);
    await rpc.call("initialize", { clientInfo: { name: "noop", version: "0" } });
    rpc.notify("initialized");
    const all: ModelOption[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await rpc.call("model/list", cursor ? { cursor } : {});
      const parsed = parseCodexModelPage(result);
      all.push(...parsed.models);
      const next = parsed.nextCursor;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    void rpc.pump.catch(() => {});
    return cleanModels(all);
  });
}

export async function discoverAcp(argv: string[]): Promise<ModelOption[]> {
  return spawnInTemp(argv, 30_000, async (io) => {
    const rpc = rpcClient(io, "2.0");
    await rpc.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const session = await rpc.call("session/new", { cwd: io.dir, mcpServers: [] });
    void rpc.pump.catch(() => {});
    return parseAcpSessionModels(session);
  });
}

const DEFAULT_DISCOVER: Record<string, () => Promise<ModelOption[]>> = {
  codex: discoverCodex,
  opencode: discoverOpencode,
  devin: () => discoverAcp(["devin", "acp"]),
  agy: () => discoverAcp(["agy", "acp"]),
};

function readCache(file: string): ModelCatalog {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as ModelCatalog : {};
  } catch {
    return {};
  }
}

/** The cached cli → models map, or {} when the file is missing/unreadable. */
export function loadModelCatalog(file: string): Record<string, ModelOption[]> {
  try {
    const cache = readCache(file);
    const out: Record<string, ModelOption[]> = {};
    for (const [cli, entry] of Object.entries(cache)) {
      if (Array.isArray(entry?.models)) out[cli] = cleanModels(entry.models);
    }
    return out;
  } catch {
    return {};
  }
}

function fingerprint(cli: string, which: (cli: string) => string | null): string | null {
  const found = which(cli);
  if (!found) return null;
  try {
    const real = realpathSync(found);
    const st = statSync(real);
    return `${real}:${st.mtimeMs}:${st.size}`;
  } catch {
    return found;
  }
}

function writeCache(file: string, cache: ModelCatalog): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(cache, null, 2));
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export type RefreshModelCatalogsOptions = {
  force?: boolean;
  maxStale?: number;
  which?: (cli: string) => string | null;
  now?: () => number;
  discover?: Partial<Record<string, () => Promise<ModelOption[]>>>;
};

let inFlight: Promise<ModelRefreshResult[]> | null = null;

/** Discover installed CLIs' models sequentially (oldest / never discovered first) and update the cache file. */
export function refreshModelCatalogs(file: string, opts: RefreshModelCatalogsOptions = {}): Promise<ModelRefreshResult[]> {
  if (inFlight) return inFlight;
  const run = doRefresh(file, opts);
  inFlight = run.finally(() => { inFlight = null; });
  return inFlight;
}

async function doRefresh(file: string, opts: RefreshModelCatalogsOptions): Promise<ModelRefreshResult[]> {
  const force = !!opts.force;
  const which = opts.which ?? ((cli: string) => Bun.which(cli));
  const nowMs = (opts.now ?? Date.now)();
  const discover: Record<string, () => Promise<ModelOption[]>> = { ...DEFAULT_DISCOVER };
  for (const [cli, fn] of Object.entries(opts.discover ?? {})) if (fn) discover[cli] = fn;
  const cache = readCache(file);
  const results: ModelRefreshResult[] = [];
  const stale: { cli: string; fp: string; prev?: ModelCatalogEntry; atMs: number }[] = [];

  for (const cli of MODEL_CLIS) {
    const fp = fingerprint(cli, which);
    if (!fp) continue; // not installed on this machine
    const prev = cache[cli];
    const atMs = prev ? Date.parse(prev.at) : NaN;
    const fresh = !force && !!prev && prev.fp === fp && Number.isFinite(atMs) && nowMs - atMs < MODEL_REFRESH_MS;
    if (fresh) {
      results.push({ cli, count: Array.isArray(prev!.models) ? prev!.models.length : 0 });
      continue;
    }
    stale.push({ cli, fp, prev, atMs: Number.isFinite(atMs) ? atMs : 0 }); // never discovered sorts first
  }

  stale.sort((a, b) => a.atMs - b.atMs);
  const limit = opts.maxStale === undefined ? stale.length : Math.max(0, opts.maxStale);
  for (const { cli, fp, prev } of stale.slice(0, limit)) {
    try {
      const models = cleanModels(await discover[cli]!());
      cache[cli] = { models, at: new Date(nowMs).toISOString(), fp };
      results.push({ cli, count: models.length });
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      const models = Array.isArray(prev?.models) ? cleanModels(prev.models) : [];
      cache[cli] = { models, at: new Date(nowMs).toISOString(), fp, error };
      results.push({ cli, count: models.length, error });
    }
  }

  writeCache(file, cache);
  return results;
}
