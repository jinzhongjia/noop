// noop's service worker: Web Push notifications for the owner's phone and desktop, plus a basic offline shell.
// Shipped next to the web package's index.html (the build:web task in mise.toml copies it), so its scope is the whole app.
// The page's host (host.js) registers it and keeps the login session in IndexedDB for it.

const DB = "noop";
const STORE = "kv";
const CACHE = "noop-shell-v1";
const SHELL = ["./", "./index.html", "./icons/192.png"];

let dbPromise = null;
function db() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { try { d.close(); } catch {} dbPromise = null; };
      resolve(d);
    };
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error("blocked"));
  }).catch((e) => { dbPromise = null; throw e; });
  return dbPromise;
}
async function get(key) {
  try {
    const d = await db();
    return await new Promise((resolve) => {
      try {
        const r = d.transaction(STORE).objectStore(STORE).get(key);
        r.onsuccess = () => resolve(r.result ?? null);
        r.onerror = () => resolve(null);
      } catch {
        try { d.close(); } catch {}
        dbPromise = null;
        resolve(null);
      }
    });
  } catch {
    dbPromise = null;
    return null;
  }
}

const ASKS = ["decision", "menu", "proposals", "login"];

async function cacheShell() {
  try {
    const c = await caches.open(CACHE);
    await Promise.all(SHELL.map((u) => c.add(u).catch(() => {})));
  } catch {}
}

self.addEventListener("install", (e) => e.waitUntil((async () => { await self.skipWaiting(); await cacheShell(); })()));
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  await self.clients.claim();
  try {
    for (const k of await caches.keys()) if (k.startsWith("noop-shell-") && k !== CACHE) await caches.delete(k);
  } catch {}
})()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  let origin;
  try { origin = new URL(req.url).origin; } catch { return; }
  if (origin !== new URL(self.registration.scope).origin) return;
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const r = await fetch(req);
        if (r.ok) { const c = await caches.open(CACHE); c.put("./index.html", r.clone()).catch(() => {}); }
        return r;
      } catch {
        try {
          const c = await caches.open(CACHE);
          return (await c.match("./index.html")) || (await c.match("./")) || Response.error();
        } catch { return Response.error(); }
      }
    })());
  }
});

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function zh() {
  const picked = await get("lang");
  const tag = typeof picked === "string" && picked ? picked : self.navigator?.language ?? "";
  return /^zh/i.test(tag);
}

self.addEventListener("push", (e) => {
  let p = {};
  try {
    p = e.data ? e.data.json() : {};
  } catch {
    p = { title: "Noop", body: e.data ? e.data.text() : "" };
  }
  e.waitUntil(show(p));
});

async function show(p) {
  const ask = ASKS.includes(p.kind);
  const options = Array.isArray(p.options) ? p.options : [];
  const isZh = await zh();
  // Decisions get one-tap answers up to the platform's action limit (Open counts as one), then "打开".
  const maxActions = typeof self.Notification?.maxActions === "number" ? self.Notification.maxActions : 2;
  const answerSlots = Math.max(0, maxActions - 1);
  const actions = ask && p.ref ? options.slice(0, Math.min(2, answerSlots)).map((o) => ({ action: `answer:${o}`, title: label(o, isZh) })) : [];
  if (maxActions > 0) actions.push({ action: "open", title: isZh ? "打开" : "Open" });
  const scope = self.registration.scope;
  if (typeof p.badge === "number" && self.navigator.setAppBadge) {
    try {
      p.badge > 0 ? await self.navigator.setAppBadge(p.badge) : await self.navigator.clearAppBadge();
    } catch {}
  }
  await self.registration.showNotification(p.title || "Noop", {
    body: p.body || "",
    tag: p.tag || p.ref || undefined,
    renotify: ask && !!(p.tag || p.ref),
    requireInteraction: ask,
    silent: true, // Noop is quiet: no sound or vibration, the notification alone
    icon: `${scope}icons/192.png`,
    badge: `${scope}icons/192.png`,
    data: { ref: p.ref || null, url: p.url || (p.ref ? `${scope}?ref=${encodeURIComponent(p.ref)}` : scope), kind: p.kind || "" },
    actions: actions.slice(0, Math.max(0, maxActions)),
  });
}

function label(o, isZh) {
  const s = String(o);
  if (/^all$/i.test(s)) return isZh ? "全部批准" : "Approve all";
  if (/^none$/i.test(s)) return isZh ? "都不要" : "None";
  return s.length > 24 ? `${s.slice(0, 23)}…` : s;
}
/** "B: 升级" → "B"; "1 写测试" → "1". */
function choice(o) {
  const m = String(o).match(/^\s*([A-Z]|\d+|all|none)\b/i);
  return m ? m[1] : String(o);
}

self.addEventListener("notificationclick", (e) => {
  const n = e.notification;
  const data = n.data || {};
  n.close();
  if (e.action && e.action.startsWith("answer:") && data.ref) {
    e.waitUntil(answer(data.ref, choice(e.action.slice(7))));
    return;
  }
  e.waitUntil(open(data));
});

async function answer(ref, value) {
  const session = await get("session");
  const origin = new URL(self.registration.scope).origin;
  const isZh = await zh();
  let ok = false;
  if (session) {
    try {
      const r = await fetch(`${origin}/api/push/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` },
        body: JSON.stringify({ ref, answer: value }),
      });
      ok = r.ok;
    } catch {}
  }
  await self.registration.showNotification(ok ? (isZh ? `已回复 ${ref}` : `Replied to ${ref}`) : (isZh ? `回复 ${ref} 失败` : `Reply to ${ref} failed`), {
    body: ok ? (isZh ? `你选了 ${value}` : `You chose ${value}`) : (isZh ? "点这里打开 Noop 再试一次" : "Tap to open Noop and try again"),
    tag: `answered:${ref}`,
    silent: true,
    icon: `${self.registration.scope}icons/192.png`,
    data: { ref, url: `${self.registration.scope}?ref=${encodeURIComponent(ref)}` },
  });
  if (ok) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    await clearTag(`answered:${ref}`);
  }
}

async function clearTag(tag) {
  try {
    for (const n of await self.registration.getNotifications({ tag })) n.close();
  } catch {}
}

self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const session = await get("session");
    if (!session) return;
    const origin = new URL(self.registration.scope).origin;
    try {
      if (e.oldSubscription?.endpoint) {
        await fetch(`${origin}/api/push/unsubscribe`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` },
          body: JSON.stringify({ endpoint: e.oldSubscription.endpoint }),
        }).catch(() => {});
      }
      const r = await fetch(`${origin}/api/push/vapid`, { headers: { Authorization: `Bearer ${session}` } });
      if (!r.ok) return;
      const { publicKey } = await r.json();
      if (typeof publicKey !== "string" || !publicKey) return;
      const subscription = e.newSubscription || await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      await fetch(`${origin}/api/push/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` },
        body: JSON.stringify({ subscription: subscription.toJSON ? subscription.toJSON() : subscription, device_label: (await zh()) ? "设备" : "Device" }),
      });
    } catch {}
  })());
});

async function open(data) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const client = all.find((c) => c.url.startsWith(self.registration.scope)) || all[0];
  if (client) {
    await client.focus();
    client.postMessage({ type: "open", ref: data.ref || null });
    return;
  }
  await self.clients.openWindow(data.url || self.registration.scope);
}

// The page asks to clear what is shown for a ref (answered or viewed), or every notification.
self.addEventListener("message", (e) => {
  const m = e.data || {};
  if (m.type !== "clear") return;
  e.waitUntil(
    self.registration.getNotifications().then((ns) => {
      for (const n of ns) if (!m.ref || n.tag === m.ref || (n.data && n.data.ref === m.ref)) n.close();
    }),
  );
});
