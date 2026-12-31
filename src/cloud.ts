// Cloud bridge: connects the fleet to the owner's own Cloudflare Worker (cloud/). Outbound HTTPS only.
//   primary: mirrors every feed event up, pulls the owner's messages/settings down, pushes status + settings snapshots.
//   workers: forward events/media straight to the Worker (cfg.server.url points there).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Cfg, _commitPush, hostName, loadConfig, locked, HOME_DIR } from "./core";
import { currentRev } from "./sync";
import { dpopRefusal, hubFetch, hubWsHeaders } from "./hub";
import { updateChannel } from "./channels";
import { briefFeedback } from "./briefing";
import { checkSlack, slackStatus } from "./slack";
import { discordStatus } from "./discord";
import { refreshAllQuotas } from "./quota";
import { refreshModelCatalogs } from "./models";
import { type Event, MEDIA, appendEvent, applyOp, handleOwnerMessage, saveSettings, setTerminalHost, setScreenHost, setMirror, settingsView, status, cancelTask, requestHostLogin } from "./server";
import { dispatchPrAction, getPrSnapshot, onPrsChanged, ownerEditPrTitle, ownerMergePr, ownerOverridePr, refreshPrSnapshot, shouldAutoRefreshPrs } from "./prs";

const base = (cfg: Cfg) => String(cfg.cloud?.url ?? "").replace(/\/$/, "");

/** A DPoP refusal (bad proof, clock skew) is worth one log line now and then, never the token or the proof. */
let lastRefusal = 0;
async function reportRefusal(r: Response) {
  if (Date.now() - lastRefusal < 5 * 60_000) return;
  const why = await dpopRefusal(r);
  if (why) { lastRefusal = Date.now(); console.error(`cloud bridge: ${why}`); }
}

async function call(cfg: Cfg, path: string, init: RequestInit = {}, timeoutMs = 15_000) {
  const r = await hubFetch(cfg, path, { ...init, headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  if (!r?.ok) { if (r?.status === 401) void reportRefusal(r); return null; }
  return r.json() as Promise<any>;
}

/** One of the Worker's media files ("/media/<id>": the owner's uploaded images), as bytes. */
export async function cloudMedia(cfg: Cfg, path: string): Promise<Uint8Array | null> {
  if (!/^\/media\/[\w.\-]+$/.test(path)) return null;
  const r = await hubFetch(cfg, path, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  return r?.ok ? new Uint8Array(await r.arrayBuffer()) : null;
}

/** Primary: run the bridge loop. */
export function startCloudBridge(cfg: Cfg) {
  if (!base(cfg) || !cfg.server?.token) return;
  const pending: Event[] = [];
  // an event's images live in this machine's media folder ("/media/<name>"): upload them first, then point the event at the copies
  const upload = async (url: string): Promise<string | null> => {
    const f = join(MEDIA, basename(url));
    if (!url.startsWith("/media/") || !existsSync(f)) return url;
    const fd = new FormData();
    fd.append("file", Bun.file(f), basename(f));
    const r = await hubFetch(cfg, "/api/media", { method: "POST", body: fd, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    return r?.ok ? ((await r.json()) as { url: string }).url : null;
  };
  // One flush at a time: the mirror hook and the 3s loop both call this, and two overlapping runs post the same
  // pending[0] twice (the same message shows up twice in the chat) and shift() past an event that never went up.
  // The reset hangs off .finally (a microtask), never off the body: an empty queue drains synchronously, so a
  // try/finally inside would clear the flag before the assignment below stores it and the queue would stall — and an
  // event appended in that same tick would then wait for the next 3s poll. A failed upload sets `stalled` so the
  // re-kick below does not spin on a dead Worker; the poll retries it, as before.
  let flushing: Promise<void> | null = null, stalled = false;
  const flush = (): Promise<void> => {
    if (flushing) return flushing;
    return (flushing = (async () => {
      stalled = false;
      while (pending.length) {
        const e = pending[0];
        if (e.attachments?.length) {
          const urls = await Promise.all(e.attachments.map(upload));
          if (urls.some((u) => !u)) { stalled = true; return; } // retry on the next poll
          pending[0] = { ...e, attachments: urls as string[] };
        }
        if (!(await call(cfg, "/api/events", { method: "POST", body: JSON.stringify(pending[0]) }))) { stalled = true; return; }
        pending.shift();
      }
    })().finally(() => { flushing = null; if (!stalled && pending.length) void flush(); }));
  };
  setMirror((e) => { pending.push(e); void flush(); });

  // the inbox cursor and the ids already handled survive restarts: the Worker only drops a message once a later poll
  // acks it, so a daemon restarting mid-batch got the same owner messages again and made duplicate tasks (T-0641)
  const cursorFile = join(HOME_DIR, "cloud-inbox.json");
  const saved = (() => { try { return JSON.parse(readFileSync(cursorFile, "utf8")); } catch { return {}; } })();
  const sameHub = saved.url === base(cfg);
  const seen: string[] = Array.isArray(saved.seen) ? saved.seen : [];
  const saveCursor = () => { try { writeFileSync(cursorFile, JSON.stringify({ url: base(cfg), after, seen: seen.slice(-500) })); } catch {} };
  let after = sameHub ? Number(saved.after) || 0 : 0, n = 0, busy = false, lastStatus = "", lastShape = "", lastPush = 0, lastSlack = "", lastPrs = "";
  let watchers = 1; // owner clients connected (the Worker reports it); until it says otherwise, assume someone looks
  // One snapshot upload in flight: overlapping PUTs can land out of order and the Worker keeps whichever arrives last.
  // A push requested meanwhile is remembered and sent (with the then-latest snapshot) once the running one finishes.
  let prsUploading: Promise<void> | null = null, prsAgain = false, prsForce = false;
  const pushPrs = (force = false): Promise<void> => {
    prsAgain = true; prsForce ||= force;
    if (prsUploading) return prsUploading;
    return (prsUploading = (async () => {
      while (prsAgain) {
        const f = prsForce; prsAgain = false; prsForce = false;
        const raw = JSON.stringify(getPrSnapshot());
        if (!f && raw === lastPrs) continue;
        const r = await call(cfg, "/api/host/prs", { method: "PUT", body: raw });
        if (r) lastPrs = raw;
        else break; // Worker unreachable: the next change or refresh retries
      }
    })().finally(() => { prsUploading = null; }));
  };
  onPrsChanged(() => { if (watchers > 0) void pushPrs(); });
  // push the dashboard at once when its shape changes (an answered decision must leave "待你决定" at once); live agent
  // activity alone is pushed at most once a minute and only while an owner client is open; an unchanged dashboard
  // every ~15 min (Cloudflare free plan: cloud/src/budget.ts)
  const pushStatus = async (force = false) => {
    const s = status();
    const st = JSON.stringify(s);
    const shape = JSON.stringify({
      ...s,
      active: s.active.map(({ activity: _, ...t }) => t),
      hosts: s.hosts.map((h) => ({ ...h, accounts: h.accounts?.map(({ quota: _q, cooling_models: _m, ...a }) => a) })),
    });
    const due = shape !== lastShape || (watchers > 0 && st !== lastStatus && Date.now() - lastPush > 60_000) || force;
    if (!due) return;
    const r = await call(cfg, "/api/host/state", { method: "PUT", body: JSON.stringify({ status: s, settings: settingsView() }) });
    if (r) { lastStatus = st; lastShape = shape; lastPush = Date.now(); if (typeof r.watchers === "number") watchers = r.watchers; }
  };
  // housekeeping every few seconds: mirror events up, push the dashboard (both cost nothing when nothing changed)
  const loop = async () => {
    if (busy) return; busy = true;
    try {
      await flush();
      // the Slack connection's state is in the settings view: push it when it changes (connect/disconnect, a batch)
      const sk = JSON.stringify([slackStatus(), discordStatus()]);
      await pushStatus(n++ % 300 === 0 || sk !== lastSlack); // a forced re-push every ~15 min; the Worker skips unchanged writes
      lastSlack = sk;
      // Keep PR snapshot fresh only while an owner client is watching (0 requests/day when nobody is looking)
      if (watchers > 0 && shouldAutoRefreshPrs()) void refreshPrSnapshot(loadConfig()).then(() => pushPrs()).catch(() => {});
      if (!live && Date.now() - lastDrain > 60_000) void drain(); // no socket: poll the inbox once a minute
    } catch (err) { console.error(`cloud bridge: ${err}`); }
    busy = false;
  };
  // the owner→fleet inbox. A hibernating WebSocket carries a nudge per item (the Durable Object sleeps in between, and
  // pings are answered without waking it), then the items come over plain GETs, so the chat brain here gets an owner
  // message within milliseconds (the owner's model login never leaves this machine; only the message and the reply travel)
  let live = false, lastDrain = 0, draining = false, again = false;
  const handle = async (it: any) => {
    if (it.type === "message") {
      const e = it.event as Event;
      const fresh = claimInboxMessage(seen, e.id); // redelivered (restart, Worker switch): already handled
      after = it.seq; saveCursor(); // before handling, so a restart mid-message doesn't replay it
      if (!fresh) return;
      appendEvent(e, { mirror: false }); // keep the local record (learning reads it); the cloud already has it
      await handleOwnerMessage(e.text, e.ref, false, { paths: e.attachments, key: e.id, fetch: (p) => cloudMedia(cfg, p), sentAt: e.ts, thread: e.thread, channel: e.channel });
    } else if (it.type === "op" && it.op) {
      await applyOp(it.op);
    } else if (it.type === "cancel" && typeof it.id === "string") {
      await cancelTask(it.id, it.done === true);
    } else if (it.type === "channel" && typeof it.slug === "string") {
      await locked(async () => { if (typeof updateChannel(it.slug, it) !== "string") await _commitPush(`channel ${it.slug}`); });
    } else if (it.type === "login") {
      const r = await requestHostLogin(loadConfig(), it.host, it.cli, it.action, it.id, it.code);
      if (r !== "ok") console.error(`login request: ${r}`);
    } else if (it.type === "quota") {
      const [quota, models] = await Promise.allSettled([
        refreshAllQuotas(loadConfig()),
        refreshModelCatalogs(join(HOME_DIR, "run", "models.json"), { force: true }),
      ]);
      if (quota.status === "rejected") console.error(`quota refresh: ${quota.reason}`);
      if (models.status === "rejected") console.error(`model refresh: ${models.reason}`);
      await pushStatus(true);
    } else if (it.type === "brief" && typeof it.agent === "string") {
      await locked(async () => { briefFeedback(it.agent, it.useful === true); await _commitPush(`briefing feedback ${it.agent}`); });
    } else if (it.type === "slack_check") { // Settings → Slack → Check: the result rides on the Slack status, pushed when it changes
      await checkSlack(loadConfig()).catch((e) => console.error(`slack check: ${e}`));
    } else if (it.type === "terminal" && typeof it.host === "string") { // Settings → Machines → Terminal, 2FA already checked by the Worker
      await setTerminalHost(it.host, it.enabled === true);
      await call(cfg, "/api/host/state", { method: "PUT", body: JSON.stringify({ settings: settingsView() }) });
    } else if (it.type === "screen" && typeof it.host === "string") { // Settings → Machines → Remote screen, 2FA already checked by the Worker
      await setScreenHost(it.host, it.enabled === true);
      await call(cfg, "/api/host/state", { method: "PUT", body: JSON.stringify({ settings: settingsView() }) });
    } else if (it.type === "pr_refresh") {
      await refreshPrSnapshot(loadConfig(), { force: it.force === true }).catch((e) => console.error(`pr refresh: ${e}`));
      await pushPrs(true);
    } else if (it.type === "pr_merge") {
      await ownerMergePr(loadConfig(), it, { onNotice: (text) => appendEvent({ from: "hub", kind: "notice", text }) }).catch((e) => console.error(`pr merge: ${e}`));
      await pushPrs(true);
      await pushStatus(true);
    } else if (it.type === "pr_title") {
      await ownerEditPrTitle(loadConfig(), it).catch((e) => console.error(`pr title: ${e}`));
      await pushPrs(true);
      await pushStatus(true);
    } else if (it.type === "pr_override") {
      await ownerOverridePr(loadConfig(), it).catch((e) => console.error(`pr override: ${e}`));
      await pushPrs(true);
      await pushStatus(true);
    } else if (it.type === "pr_action") {
      await dispatchPrAction(loadConfig(), { ...it, opId: it.opId || `cloud-inbox:${base(cfg)}:${it.seq}` }).catch((e) => console.error(`pr action: ${e}`));
      await pushPrs(true);
      await pushStatus(true);
    } else if (it.type === "settings") {
      await saveSettings(it.patch);
      await call(cfg, "/api/host/state", { method: "PUT", body: JSON.stringify({ settings: settingsView() }) });
    }
    after = it.seq; saveCursor();
  };
  /** Fetch and handle inbox items until none are left (each call also acks what came before `after`). */
  const drain = async () => {
    if (draining) { again = true; return; }
    draining = true; lastDrain = Date.now();
    try {
      do {
        again = false;
        for (let page = 0; page < 20; page++) {
          const r = await call(cfg, `/api/host/inbox?after=${after}`);
          const items = r?.items ?? [];
          for (const it of items) await handle(it);
          if (!items.length) break;
          await pushStatus();
        }
      } while (again);
    } catch (err) { console.error(`cloud bridge inbox: ${err}`); }
    draining = false;
  };
  let backoff = 5_000;
  const connect = () => {
    const wsUrl = base(cfg).replace(/^http/i, "ws") + "/api/host/stream";
    const ws = new WebSocket(wsUrl, { headers: hubWsHeaders(cfg, wsUrl) } as any);
    let ping: ReturnType<typeof setInterval> | undefined, pong = Date.now();
    ws.onopen = () => {
      live = true; backoff = 5_000; pong = Date.now();
      // keep NAT paths open and notice a dead link; the Worker answers "ping" without waking up
      ping = setInterval(() => { if (Date.now() - pong > 150_000) ws.close(); else try { ws.send("ping"); } catch {} }, 60_000);
      void drain(); // whatever arrived while disconnected
    };
    ws.onmessage = (m) => {
      pong = Date.now();
      let d: any; try { d = JSON.parse(String(m.data)); } catch { return; } // "pong"
      if (d?.type === "inbox") void drain();
      else if (d?.type === "watchers" && typeof d.n === "number") { const was = watchers; watchers = d.n; if (d.n > was) void pushStatus(true); }
    };
    ws.onclose = () => {
      live = false; clearInterval(ping);
      setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 5 * 60_000);
    };
    ws.onerror = () => {};
  };
  void loop();
  connect();
  setInterval(loop, (cfg.cloud?.poll_seconds ?? 3) * 1000);
  console.log(`cloud bridge → ${base(cfg)}`);
}

export const WORKER_WAKE_DEBOUNCE_MS = 300;
export const WORKER_WAKE_MIN_MS = 2_000;

/** Non-primary daemon: a hibernating socket that wakes the sync loop when the Worker sees changes worth pulling. */
export function startWorkerBridge(
  cfg: Cfg,
  onWake: (info: { rev?: number; paths?: string[] }) => void,
  opts: {
    debounceMs?: number;
    minIntervalMs?: number;
    localRev?: () => number;
    connectSocket?: (url: string, headers: Record<string, string>) => WebSocket;
    buildHeaders?: () => Record<string, string>;
    reconnectInitialMs?: number;
    pingMs?: number;
    pongTimeoutMs?: number;
  } = {},
): () => void {
  if (!base(cfg) || !cfg.server?.token) return () => {};
  const host = hostName(cfg);
  const wsUrl = `${base(cfg).replace(/^http/i, "ws")}/api/host/stream?role=worker&host=${encodeURIComponent(host)}`;
  const buildHeaders = opts.buildHeaders ?? (() => hubWsHeaders(cfg, wsUrl, { "x-noop-host": host }));
  const reconnectInitialMs = opts.reconnectInitialMs ?? 5_000;
  const debounceMs = opts.debounceMs ?? WORKER_WAKE_DEBOUNCE_MS;
  const minIntervalMs = opts.minIntervalMs ?? WORKER_WAKE_MIN_MS;
  const localRev = opts.localRev ?? currentRev;
  const pingMs = opts.pingMs ?? 60_000;
  const pongTimeoutMs = opts.pongTimeoutMs ?? 150_000;
  const connect = opts.connectSocket ?? ((url: string, h: Record<string, string>) => new WebSocket(url, { headers: h } as any));

  let stopped = false, ws: WebSocket | null = null;
  let backoff = reconnectInitialMs;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastFire = 0, pong = Date.now();
  let pending: { rev?: number; paths?: string[] } | null = null;

  const fire = () => {
    timer = undefined;
    if (stopped) return;
    lastFire = Date.now();
    const info = pending;
    pending = null;
    if (info) onWake(info);
  };
  const schedule = () => {
    const now = Date.now();
    const due = Math.max(now + debounceMs, lastFire + minIntervalMs);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(fire, Math.max(0, due - now));
  };
  const open = () => {
    if (stopped) return;
    const sock = connect(wsUrl, buildHeaders());
    ws = sock;
    pong = Date.now();
    sock.onopen = () => {
      if (stopped) return;
      backoff = reconnectInitialMs;
      pong = Date.now();
      clearInterval(ping);
      ping = setInterval(() => {
        if (Date.now() - pong > pongTimeoutMs) { try { sock.close(); } catch {} return; }
        try { sock.send("ping"); } catch {}
      }, pingMs);
    };
    sock.onmessage = (m) => {
      pong = Date.now();
      let d: any; try { d = JSON.parse(String(m.data)); } catch { return; }
      if (d?.type !== "wake") return;
      const rev = typeof d.rev === "number" ? d.rev : undefined;
      if (rev !== undefined && rev > 0 && rev <= localRev()) return;
      pending = {
        ...(rev !== undefined ? { rev } : {}),
        ...(Array.isArray(d.paths) ? { paths: d.paths.map(String) } : {}),
      };
      schedule();
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      clearInterval(ping); ping = undefined;
      ws = null;
      if (stopped) return;
      clearTimeout(reconnect);
      reconnect = setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 5 * 60_000);
    };
    sock.onerror = () => {};
  };
  open();
  return () => {
    stopped = true;
    clearTimeout(reconnect); reconnect = undefined;
    clearTimeout(timer); timer = undefined;
    clearInterval(ping); ping = undefined;
    pending = null;
    const sock = ws;
    ws = null;
    try { sock?.close(1000, "stopping"); } catch {}
  };
}

/** Record an owner message id as handled; false when it was already handled (a replay after a restart or Worker switch). */
export function claimInboxMessage(seen: string[], id?: string): boolean {
  if (!id) return true;
  if (seen.includes(id)) return false;
  seen.push(id);
  return true;
}
