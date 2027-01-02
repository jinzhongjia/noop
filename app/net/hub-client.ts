import { effect, lifecycle, signal, Storage, untracked } from "nsh";
import { L } from "../i18n";
import { type Attachment, type HubEvent, merge, type SettingsView, type Status, wsUrl } from "../hub";
import { type PrSnapshot } from "../prs";
import { createStars } from "../state/stars";
import { hubFetch, isDemo, openSocket, type Socket } from "../demo";
import { type Config, ipBlocked } from "../state/prefs";

export type Conn = "connecting" | "live" | "offline" | "unauthorized" | "blocked";

/** Failed reconnects in a row before the owner hears about it; anything shorter recovers silently. */
const OFFLINE_AFTER = 5;
/** Heartbeat: a socket can die silently (sleep, network switch, idle NAT timeout) and never fire `close`, leaving the
 * chat "live" but frozen. Ping on this interval; no frame back within STALE_AFTER means the socket is dead. */
const PING_EVERY = 25_000;
const STALE_AFTER = 60_000;

const RETRY_STEPS_MS = [3000, 6000, 12000, 30000, 60000, 120000];
/** Exponential backoff with full jitter, reset on every successful socket open. */
export function reconnectDelay(failures: number): number {
  const base = RETRY_STEPS_MS[Math.min(Math.max(0, failures - 1), RETRY_STEPS_MS.length - 1)]!;
  return Math.floor(Math.random() * base);
}

export function createHub(cfg: Config) {
  const events = signal<HubEvent[]>([]);
  const status = signal<Status | null>(null);
  const prs = signal<PrSnapshot>({ items: [], repos: [], updatedAt: "", ops: [] });
  const prsCacheKey = `hub.prs.cache:${cfg.url}`;
  const pendingPrOps = signal<Record<string, { kind: "merge" | "override"; at: number; opId?: string }>>({});
  const prOpSettled = signal<{ prId: string; kind: "merge" | "override"; ok: boolean; gone?: boolean; message: string; at: number } | null>(null);
  const conn = signal<Conn>("connecting");
  const blockedIp = signal("");
  const loaded = signal(false);
  const headers = { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" };
  let disposed = false;
  let socket: Socket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let foregroundTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let lastFrame = 0;
  let statusFetchedAt = 0, prsFetchedAt = 0;
  let statusLoading = false, prsLoading = false;
  const detailInflight = new Set<string>();
  let prsTimer: ReturnType<typeof setTimeout> | undefined;

  /** Presses the host has answered for, or has not in time, no longer hold their PR. */
  function settlePrOps(next: PrSnapshot) {
    const pending = untracked(pendingPrOps);
    const ids = Object.keys(pending);
    if (!ids.length) return;
    const nowMs = Date.now();
    let changed = false;
    const remaining = { ...pending };
    for (const id of ids) {
      const entry = pending[id];
      const op = (next.ops ?? []).find((o) =>
        o.prId === id && o.kind === entry.kind
        && (entry.opId ? o.id === entry.opId : (Date.parse(o.at) || 0) >= entry.at - 5_000),
      );
      const gone = !next.items.some((x) => x.id === id);
      if (op?.state === "error") {
        delete remaining[id];
        changed = true;
        prOpSettled.set({ prId: id, kind: entry.kind, ok: false, message: op.message || L("Operation failed.", "操作失败。"), at: nowMs });
      } else if (op?.state === "done" || (entry.kind === "merge" && gone)) {
        delete remaining[id];
        changed = true;
        prOpSettled.set({
          prId: id,
          kind: entry.kind,
          ok: true,
          gone,
          message: op?.message || (entry.kind === "merge" ? L(`Merged ${id}`, `已合并 ${id}`) : L(`Updated ${id}`, `已更新 ${id}`)),
          at: nowMs,
        });
      } else if (nowMs - entry.at > 90_000 && entry.kind === "merge" && next.items.some((x) => x.id === id && x.merge)) {
        delete remaining[id];
        changed = true;
      } else if (nowMs - entry.at > 90_000) {
        delete remaining[id];
        changed = true;
        prOpSettled.set({
          prId: id,
          kind: entry.kind,
          ok: false,
          message: entry.kind === "merge"
            ? L(`Merge timed out for ${id}. Check host status or refresh.`, `${id} 合并超时，请检查主机状态或刷新确认。`)
            : L(`Review update timed out for ${id}. Check host status or refresh.`, `${id} 状态改判超时，请检查主机状态或刷新确认。`),
          at: nowMs,
        });
      }
    }
    if (changed) pendingPrOps.set(remaining);
  }

  function applyPrs(next: PrSnapshot, fromServer = true) {
    if (prsTimer) { clearTimeout(prsTimer); prsTimer = undefined; }
    if (fromServer) settlePrOps(next);
    prs.set(next);
    if (!isDemo(cfg.url)) {
      try {
        void Storage.setItem(prsCacheKey, JSON.stringify({ ...next, refreshing: false }));
      } catch {
        /* ignore quota / storage errors */
      }
    }
  }

  function markPrOpPending(prId: string, kind: "merge" | "override", opId?: string) {
    const cur = untracked(pendingPrOps);
    const prev = cur[prId];
    const at = prev && prev.kind === kind ? prev.at : Date.now();
    pendingPrOps.set({ ...cur, [prId]: { kind, at, ...(opId ? { opId } : prev?.kind === kind && prev.opId ? { opId: prev.opId } : {}) } });
    setTimeout(() => { if (!disposed) settlePrOps(untracked(prs)); }, 91_000);
  }

  function clearPrOpPending(prId: string) {
    const cur = untracked(pendingPrOps);
    if (!(prId in cur)) return;
    const next = { ...cur };
    delete next[prId];
    pendingPrOps.set(next);
  }

  function patchPrOptimistic(prId: string, patch: Partial<PrSnapshot["items"][number]>) {
    const cur = untracked(prs);
    applyPrs({ ...cur, items: cur.items.map((x) => (x.id === prId ? { ...x, ...patch } : x)) }, false);
  }

  // Local-first offline cache: show the last snapshot before the network answers.
  if (!isDemo(cfg.url)) {
    void Storage.getItem(prsCacheKey).then((raw) => {
      if (disposed || !raw) return;
      try {
        const cached = JSON.parse(raw) as PrSnapshot;
        if (Array.isArray(cached.items) && !untracked(prs).updatedAt) prs.set({ ...cached, refreshing: false });
      } catch {
        /* corrupt cache */
      }
    }).catch(() => {});
  }

  const last = () => {
    const evs = untracked(events);
    return evs.length ? evs[evs.length - 1].ts : "";
  };

  async function loadFeed() {
    const since = last();
    try {
      const r = await hubFetch(`${cfg.url}/api/feed${since ? `?since=${encodeURIComponent(since)}` : ""}`, { headers });
      if (r.status === 401) return conn.set("unauthorized");
      const body = (await r.json()) as { events: HubEvent[] };
      const ip = ipBlocked(r.status, body);
      if (ip) { blockedIp.set(ip); return conn.set("blocked"); } // retried with the socket: the device may change networks
      if (untracked(conn) === "blocked") conn.set("connecting");
      events.update((evs) => merge(evs, body.events));
    } catch {
      /* the socket's retries decide when this counts as offline */
    } finally {
      loaded.set(true);
    }
  }

  async function loadStatus() {
    const now = Date.now();
    if (statusLoading || now - statusFetchedAt < 5000) return;
    statusLoading = true;
    statusFetchedAt = now;
    try {
      const r = await hubFetch(`${cfg.url}/api/status`, { headers });
      if (r.status === 401) { conn.set("unauthorized"); return; }
      if (r.ok) status.set((await r.json()) as Status);
    } catch {
      statusFetchedAt = 0;
      /* the feed reports the connection */
    } finally {
      statusLoading = false;
    }
  }

  // Every write to `prs` (pushed frame, refresh reply, newer GET) bumps this; a GET that finished after a later write is stale.
  let prsEpoch = 0;
  async function loadPrs() {
    const now = Date.now();
    if (prsLoading || now - prsFetchedAt < 5000) return;
    prsLoading = true;
    prsFetchedAt = now;
    const mine = ++prsEpoch;
    try {
      const r = await hubFetch(`${cfg.url}/api/prs`, { headers });
      if (r.status === 401) { conn.set("unauthorized"); return; }
      if (r.ok) {
        const snap = (await r.json()) as PrSnapshot;
        if (mine === prsEpoch && (snap.updatedAt || !untracked(prs).items.length)) applyPrs(snap);
      } else if (r.status === 404) {
        prs.update((p) => ({
          ...p,
          refreshing: false,
          error: L(
            "This hub doesn't support Pull Requests yet. Deploy the updated Worker & restart the primary host.",
            "当前连接的服务端尚未支持 Pull Requests 接口，请部署新版云端 Worker 并更新主机服务。",
          ),
        }));
      }
    } catch {
      prsFetchedAt = 0;
      /* network retry handles offline */
    } finally {
      prsLoading = false;
    }
  }

  async function refreshPrs(force = false, repo?: string) {
    if (prsTimer) clearTimeout(prsTimer);
    prs.update((p) => ({ ...p, refreshing: true, error: undefined }));
    // Safety valve: never leave the UI stuck on a spinner if the primary is offline.
    prsTimer = setTimeout(() => {
      prsTimer = undefined;
      if (!disposed) prs.update((p) => (p.refreshing ? { ...p, refreshing: false } : p));
    }, 20_000);
    try {
      const r = await hubFetch(`${cfg.url}/api/prs/refresh`, {
        method: "POST",
        headers,
        body: JSON.stringify({ force, ...(repo ? { repo } : {}) }),
      });
      if (r.ok) {
        const data = (await r.json()) as PrSnapshot & { queued?: boolean };
        if (Array.isArray(data.items)) { prsEpoch++; applyPrs(data); }
        else if (!data.queued) await loadPrs();
      } else if (r.status === 404) {
        if (prsTimer) { clearTimeout(prsTimer); prsTimer = undefined; }
        prs.update((p) => ({
          ...p,
          refreshing: false,
          error: L(
            "This hub doesn't support Pull Requests yet. Deploy the updated Worker & restart the primary host.",
            "当前连接的服务端尚未支持 Pull Requests 接口，请部署新版云端 Worker 并更新主机服务。",
          ),
        }));
      } else {
        if (prsTimer) { clearTimeout(prsTimer); prsTimer = undefined; }
        const body = (await r.json().catch(() => ({}))) as { error?: string };
        prs.update((p) => ({ ...p, refreshing: false, error: body.error || `HTTP ${r.status}` }));
      }
    } catch (e) {
      if (prsTimer) { clearTimeout(prsTimer); prsTimer = undefined; }
      prs.update((p) => ({ ...p, refreshing: false, error: e instanceof Error ? e.message : String(e) }));
    }
  }

  async function loadPrDetail(repo: string, number: number) {
    const key = `${repo.toLowerCase()}#${number}`;
    if (detailInflight.has(key)) return;
    detailInflight.add(key);
    try {
      const r = await hubFetch(`${cfg.url}/api/prs/detail`, {
        method: "POST",
        headers,
        body: JSON.stringify({ repo, number }),
      });
      if (r.ok) {
        const data = (await r.json()) as { item?: PrSnapshot["items"][number] };
        if (data.item) {
          const cur = untracked(prs);
          applyPrs({ ...cur, items: cur.items.map((x) => (x.id === data.item!.id ? data.item! : x)) });
        }
      }
    } catch {
      /* offline or unsupported hub: keep Tier-1 data */
    } finally {
      setTimeout(() => detailInflight.delete(key), 15_000);
    }
  }

  function setPrRepos(repos: string[]) {
    const clean = [...new Set(repos.map((r) => r.trim().toLowerCase()).filter(Boolean))];
    const allowed = new Set(clean);
    const cur = untracked(prs);
    const nextUpdatedAt: Record<string, string> = {};
    for (const [k, v] of Object.entries(cur.repoUpdatedAt ?? {})) {
      if (allowed.has(k)) nextUpdatedAt[k] = v;
    }
    applyPrs({
      ...cur,
      repos: clean,
      items: cur.items.filter((x) => allowed.has(x.repo.toLowerCase())),
      repoUpdatedAt: nextUpdatedAt,
    }, false);
  }

  const canReconnect = () => {
    const c = untracked(conn);
    return !disposed && c !== "unauthorized" && c !== "blocked" && untracked(lifecycle) === "active";
  };

  function scheduleReconnect() {
    clearTimeout(retry);
    if (!canReconnect()) return;
    const delay = reconnectDelay(failures || 1);
    retry = setTimeout(async () => {
      retry = undefined;
      if (!canReconnect()) return;
      await loadFeed();
      if (!canReconnect()) return;
      stream();
    }, delay);
  }

  function stream() {
    if (disposed || !canReconnect()) return;
    const ws = openSocket(wsUrl(cfg.url, cfg.token));
    socket = ws;
    ws.onopen = () => {
      failures = 0;
      lastFrame = Date.now();
      conn.set("live");
      loadStatus(); // whatever changed while disconnected; from here on the hub pushes it
      loadPrs();
    };
    ws.onmessage = (m: { data: unknown }) => {
      if (ws === socket) lastFrame = Date.now();
      if (m.data === "pong") return;
      try {
        const d = JSON.parse(String(m.data)) as HubEvent & { $status?: Status; $prs?: PrSnapshot };
        if (d.$status) status.set(d.$status);
        else if (d.$prs) { prsEpoch++; applyPrs(d.$prs); }
        else events.update((evs) => merge(evs, [d]));
      } catch {
        /* not JSON */
      }
    };
    ws.onclose = () => {
      if (disposed || ws !== socket) return; // a socket replaced by `revive` already reconnected
      socket = null;
      const c = untracked(conn);
      if (c === "unauthorized" || c === "blocked") return;
      failures++;
      if (failures >= OFFLINE_AFTER) conn.set("offline");
      scheduleReconnect();
    };
  }

  /** Uploads one image the owner attaches; resolves with its media path ("/media/…"). */
  async function upload(a: Attachment): Promise<string> {
    const fd = new FormData();
    fd.append("file", a.file, a.name);
    const r = await hubFetch(`${cfg.url}/api/uploads`, { method: "POST", headers: { Authorization: headers.Authorization }, body: fd });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Image upload failed (${r.status})`, `图片上传失败（${r.status}）`));
    return ((await r.json()) as { url: string }).url;
  }

  async function send(text: string, replyTo: string | null, files: Attachment[] = [], thread = false, clientId?: string, channel?: string, act = false) {
    const attachments: string[] = [];
    for (const f of files) attachments.push(await upload(f));
    const r = await hubFetch(`${cfg.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text, ...(clientId ? { client_id: clientId } : {}), ...(replyTo ? { reply_to: replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(thread ? { thread } : {}), ...(act ? { act } : {}), ...(channel ? { channel } : {}) }),
    });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Send failed (${r.status})`, `发送失败（${r.status}）`));
    const ev = (await r.json()) as HubEvent;
    if (ev?.id) events.update((evs) => merge(evs, [ev]));
    return ev?.id;
  }

  async function settings(patch?: Record<string, unknown>): Promise<SettingsView> {
    const r = await hubFetch(`${cfg.url}/api/settings`, patch ? { method: "PUT", headers, body: JSON.stringify(patch) } : { headers });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Couldn’t ${patch ? "save" : "load"} settings (${r.status})`, `设置${patch ? "保存" : "读取"}失败（${r.status}）`));
    return (await r.json()) as SettingsView;
  }

  /** A JSON call of the hub's API: never throws (status 0 when unreachable); a 401 ends the session. */
  async function api(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    try {
      const r = await hubFetch(`${cfg.url}${path}`, method === "GET" ? { headers } : { method, headers, body: JSON.stringify(body ?? {}) });
      if (r.status === 401) conn.set("unauthorized");
      let data: Record<string, unknown> = {};
      try {
        data = ((await r.json()) ?? {}) as Record<string, unknown>;
      } catch {
        /* no body */
      }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: {} };
    }
  }

  async function logout() {
    try {
      await hubFetch(`${cfg.url}/api/auth/logout`, { method: "POST", headers });
    } catch {
      /* forgotten locally either way */
    }
  }

  /** Drops a silently dead socket and reconnects at once, catching up on what was missed. */
  function revive() {
    if (disposed) return;
    const c = untracked(conn);
    if (c === "unauthorized" || c === "blocked" || untracked(lifecycle) !== "active") return;
    const dead = socket;
    socket = null;
    try { dead?.close(); } catch { /* already gone */ }
    clearTimeout(retry);
    void loadFeed().then(() => { if (canReconnect()) stream(); });
  }

  /** The socket's health: ping it, and replace it when nothing (pong or event) came back in time. */
  function heartbeat() {
    if (disposed || !socket || socket.readyState !== 1) return;
    if (untracked(lifecycle) !== "active") return;
    if (Date.now() - lastFrame > STALE_AFTER) return revive();
    try { socket.send("ping"); } catch { revive(); }
  }

  let startupDone = false;
  void loadFeed().then(() => {
    startupDone = true;
    if (canReconnect()) stream();
  });
  loadStatus();
  loadPrs();
  const pinger = setInterval(heartbeat, PING_EVERY);
  // back from the background (or a sleeping laptop): fetch what was missed and check the socket right away
  effect(() => {
    if (lifecycle() !== "active") return;
    untracked(() => {
      if (disposed) return;
      const c = untracked(conn);
      if (c === "unauthorized" || c === "blocked") return;
      if (!startupDone) return; // the startup load/connect handles this first run
      void loadFeed();
      if (!socket) { if (!retry) scheduleReconnect(); return; }
      if (socket.readyState !== 1 || Date.now() - lastFrame < PING_EVERY) return;
      const sent = Date.now();
      try { socket.send("ping"); } catch { return revive(); }
      clearTimeout(foregroundTimer);
      foregroundTimer = setTimeout(() => { if (!disposed && lastFrame < sent) revive(); }, 10_000); // a live socket answers well within this
    });
  });
  // the socket pushes the dashboard; only without it does the app poll, and slowly (Cloudflare free plan)
  const timer = setInterval(() => {
    const c = untracked(conn);
    if (c === "offline" || c === "connecting") loadStatus();
  }, 120_000);
  const dispose = () => {
    disposed = true;
    clearInterval(timer);
    clearInterval(pinger);
    clearTimeout(retry);
    clearTimeout(foregroundTimer);
    if (prsTimer) clearTimeout(prsTimer);
    socket?.close();
  };
  return { events, status, stars: createStars(status, api), prs, pendingPrOps, prOpSettled, loadPrs, refreshPrs, loadPrDetail, setPrRepos, markPrOpPending, clearPrOpPending, patchPrOptimistic, conn, blockedIp, loaded, send, settings, api, logout, dispose, cfg };
}
export type Hub = ReturnType<typeof createHub>;
