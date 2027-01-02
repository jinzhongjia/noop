// Shared JSON-RPC 2.0 / ACP stdio client framing for acp-run, chat-devin and model discovery.
// One line per JSON message; waiting id map, request/response correlation, timeout and exit error cleanup live here.

export type JsonRpcId = number | string;
export type JsonRpcWaiting = { ok: (v: any) => void; fail: (e: Error) => void };
export type JsonRpcReply = { result?: unknown; error?: { code?: number; message?: string } };

export type JsonRpcChannel = {
  /** Send one JSON-RPC message object (a newline is added). */
  send: (msg: unknown) => void;
  notify: (method: string, params?: unknown) => void;
  call: (method: string, params?: unknown, timeoutMs?: number, timeoutMessage?: string) => Promise<any>;
  waiting: Map<JsonRpcId, JsonRpcWaiting>;
  failAll: (err: Error) => void;
  pump: Promise<void>;
  nextId: () => number;
};

/** Read a byte stream into lines; returns null at EOF (or error). */
export function lineReader(stream: ReadableStream<Uint8Array> | null | undefined): () => Promise<string | null> {
  if (!stream) return async () => null;
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "", done = false;
  const queue: string[] = [];
  return async () => {
    for (;;) {
      if (queue.length) return queue.shift()!;
      if (done) {
        if (buf) { const last = buf; buf = ""; return last; }
        return null;
      }
      let r: { done: boolean; value?: Uint8Array };
      try { r = await reader.read(); } catch { done = true; continue; }
      if (r.done) {
        done = true;
        buf += dec.decode();
        if (buf) {
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          queue.push(...lines);
        }
        continue;
      }
      buf += dec.decode(r.value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      queue.push(...lines);
    }
  };
}

export type JsonRpcChannelOpts = {
  /** Write one serialized line (must append "\n" or use sendRawLine semantics). */
  writeRaw: (line: string) => void;
  read: () => Promise<string | null>;
  jsonrpc?: string;
  /** Notification (a method message without an id: `session/update`, etc). */
  onNotification?: (method: string, params: any, msg: any) => void;
  /** Request from the peer with an id (permission requests, client method calls). Return a reply, or undefined to let the
   *  channel answer -32601 method not found. */
  onRequest?: (method: string, params: any, id: JsonRpcId, msg: any) => JsonRpcReply | undefined | Promise<JsonRpcReply | undefined>;
  /** Called after the read loop ends (EOF or error), before pending calls are failed. */
  onEnd?: (err?: Error) => void;
  /** Default error passed to pending callers at EOF. */
  endError?: string | (() => string);
};

/** Create a single-line JSON-RPC/ACP channel. */
export function createJsonRpcChannel(opts: JsonRpcChannelOpts): JsonRpcChannel {
  let id = 0;
  const waiting = new Map<JsonRpcId, JsonRpcWaiting>();
  const send = (msg: unknown) => {
    const doc = typeof opts.jsonrpc === "string" ? { jsonrpc: opts.jsonrpc, ...(msg as object) } : msg;
    opts.writeRaw(JSON.stringify(doc) + "\n");
  };
  const failAll = (err: Error) => {
    for (const w of waiting.values()) w.fail(err);
    waiting.clear();
  };
  const notify = (method: string, params?: unknown) => send({ method, ...(params === undefined ? {} : { params }) });
  const call = (method: string, params?: unknown, timeoutMs?: number, timeoutMessage = "model timeout") => new Promise<any>((ok, fail) => {
    const i = ++id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wrap = <T>(fn: (v: T) => void) => (v: T) => { if (timer) clearTimeout(timer); fn(v); };
    waiting.set(i, { ok: wrap(ok), fail: wrap(fail) });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => { if (waiting.delete(i)) fail(new Error(timeoutMessage)); }, timeoutMs);
      timer.unref?.();
    }
    try { send({ id: i, method, ...(params === undefined ? {} : { params }) }); }
    catch (err) { waiting.delete(i); if (timer) clearTimeout(timer); fail(err instanceof Error ? err : new Error(String(err))); }
  });
  const pump = (async () => {
    for (;;) {
      const line = await opts.read().catch(() => null);
      if (line === null) break;
      if (!line.trim()) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && m.method === undefined) {
        const w = waiting.get(m.id);
        if (!w) continue;
        waiting.delete(m.id);
        if (m.error) w.fail(new Error(String(m.error.message ?? JSON.stringify(m.error))));
        else w.ok(m.result);
      } else if (m.id !== undefined && m.method !== undefined) {
        let reply: JsonRpcReply | undefined;
        try { reply = await opts.onRequest?.(m.method, m.params, m.id, m); } catch {}
        if (reply) send({ id: m.id, ...(reply.error ? { error: reply.error } : { result: reply.result ?? null }) });
        else if (reply === undefined) send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
      } else if (m.method !== undefined) {
        try { opts.onNotification?.(m.method, m.params, m); } catch {}
      }
    }
    opts.onEnd?.();
    failAll(new Error(typeof opts.endError === "function" ? opts.endError() : opts.endError ?? "the ACP server exited"));
  })();
  return { send, notify, call, waiting, failAll, pump, nextId: () => ++id };
}

export const ACP_CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false } as const;

/** ACP handshake: initialize with the protocol version and the client's capabilities. */
export async function acpInitialize(channel: JsonRpcChannel, opts?: { timeoutMs?: number; protocolVersion?: number; clientCapabilities?: unknown }): Promise<any> {
  return channel.call("initialize", {
    protocolVersion: opts?.protocolVersion ?? 1,
    clientCapabilities: opts?.clientCapabilities ?? ACP_CLIENT_CAPABILITIES,
  }, opts?.timeoutMs);
}

/** ACP session/new: returns the session id and the raw result. */
export async function acpNewSession(channel: JsonRpcChannel, cwd: string, mcpServers: unknown[] = [], opts?: { timeoutMs?: number }): Promise<{ sessionId: string; raw: any }> {
  const raw = await channel.call("session/new", { cwd, mcpServers }, opts?.timeoutMs);
  const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId : "";
  if (!sessionId) throw new Error("the agent did not return a session id");
  return { sessionId, raw };
}

/** ACP session/set_mode. */
export async function acpSetMode(channel: JsonRpcChannel, sessionId: string, modeId: string, opts?: { timeoutMs?: number }): Promise<any> {
  return channel.call("session/set_mode", { sessionId, modeId }, opts?.timeoutMs);
}
