// Generates the self-contained HTML viewer for WebRTC remote screen control.
// Used identically in both the standalone browser page (`/screen.html`) and native NSH `<WebView>`.
// Zero external dependencies, zero "nsh" imports.

export interface ScreenHtmlOptions {
  embedded?: boolean;
  host?: string;
  lang?: "en" | "zh";
}

export function buildScreenHtml(opts: ScreenHtmlOptions = {}): string {
  const embedded = opts.embedded === true;
  const host = (opts.host ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  const zh = opts.lang === "zh";

  const labels = zh
    ? {
        title: "Noop 远程控制",
        connecting: "连接中…",
        connected: "已连接",
        disconnected: "已断开",
        idle: "未连接",
        fullscreen: "全屏",
        exitFullscreen: "退出全屏",
        clipboard: "同步剪贴板",
        keyframe: "刷新关键帧",
        disconnect: "断开",
        connect: "连接",
        totpPlaceholder: "6 位两步验证码",
        noSession: "未找到登录会话，请先在 Noop 首页登录。",
        clipSent: "已发送剪贴板",
        clipPrompt: "粘贴要发送到远端电脑的文本：",
        timedOut: "请求超时。",
        netError: "无法连接服务器。",
      }
    : {
        title: "Noop Remote Screen",
        connecting: "Connecting…",
        connected: "Connected",
        disconnected: "Disconnected",
        idle: "Idle",
        fullscreen: "Fullscreen",
        exitFullscreen: "Exit fullscreen",
        clipboard: "Clipboard",
        keyframe: "Keyframe",
        disconnect: "Disconnect",
        connect: "Connect",
        totpPlaceholder: "6-digit 2FA code",
        noSession: "No active session found. Sign in from the Noop home page first.",
        clipSent: "Clipboard synced",
        clipPrompt: "Text to send to the remote clipboard:",
        timedOut: "The request timed out.",
        netError: "Could not reach the server.",
      };

  const cfgJson = JSON.stringify({ embedded, host, labels });

  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>${labels.title}${host ? ` · ${host}` : ""}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: #0c0d10; color: #f2f4f8;
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    user-select: none; -webkit-user-select: none;
  }
  #stage {
    position: relative; width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: center;
    background: #0c0d10; outline: none; cursor: default;
  }
  video#v {
    width: 100%; height: 100%; object-fit: contain;
    background: #0c0d10; display: block;
    touch-action: none;
  }
  #hud {
    position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 8px; flex-wrap: nowrap;
    padding: 6px 10px; border-radius: 999px;
    background: rgba(20, 22, 28, 0.82); backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255,255,255,0.12);
    box-shadow: 0 8px 24px rgba(0,0,0,0.45);
    z-index: 20; max-width: calc(100vw - 16px);
    overflow-x: auto; white-space: nowrap;
  }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; background: #8a93a6; flex: 0 0 auto;
  }
  .dot.connecting { background: #f59e0b; animation: pulse 1.2s ease-in-out infinite; }
  .dot.connected { background: #22c55e; }
  .dot.disconnected { background: #ef4444; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
  .meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px; color: #c7ceda; font-variant-numeric: tabular-nums;
  }
  .sep { width: 1px; height: 14px; background: rgba(255,255,255,0.14); flex: 0 0 auto; }
  button, select {
    appearance: none; border: 1px solid rgba(255,255,255,0.14);
    background: rgba(255,255,255,0.06); color: #eef2f7;
    border-radius: 999px; padding: 3px 9px; font-size: 12px; cursor: pointer;
    flex: 0 0 auto;
  }
  button:hover, select:hover { background: rgba(255,255,255,0.14); }
  button.danger { border-color: rgba(239,68,68,0.45); color: #fca5a5; }
  select option { background: #181b22; color: #eef2f7; }
  #overlay {
    position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    background: rgba(12,13,16,0.88); z-index: 30;
  }
  #overlay.hidden { display: none; }
  .card {
    background: #171a21; border: 1px solid rgba(255,255,255,0.12);
    border-radius: 14px; padding: 20px 22px; width: min(360px, calc(100vw - 32px));
    display: flex; flex-direction: column; gap: 12px;
  }
  .card h2 { margin: 0; font-size: 16px; font-weight: 600; }
  .card p { margin: 0; color: #a7b0bf; font-size: 13px; }
  .card input {
    width: 100%; padding: 8px 10px; border-radius: 8px;
    border: 1px solid rgba(255,255,255,0.18); background: #0e1015; color: #fff;
    font: 15px ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.15em;
  }
  #toast {
    position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%);
    padding: 6px 12px; border-radius: 8px; background: rgba(20,22,28,0.92);
    border: 1px solid rgba(255,255,255,0.14); font-size: 12px; color: #e2e8f0;
    opacity: 0; pointer-events: none; transition: opacity 0.2s; z-index: 40;
  }
  #toast.show { opacity: 1; }
</style>
</head>
<body>
<div id="hud">
  <span id="dot" class="dot"></span>
  <span id="status">${labels.idle}</span>
  <span class="sep"></span>
  <span id="metrics" class="meta">—</span>
  <span class="sep"></span>
  <select id="quality" title="Quality">
    <option value="60:8000" selected>60fps · 8M</option>
    <option value="60:4000">60fps · 4M</option>
    <option value="30:2000">30fps · 2M</option>
    <option value="30:1000">30fps · 1M</option>
  </select>
  <button id="btn-kf" type="button">${labels.keyframe}</button>
  <button id="btn-clip" type="button">${labels.clipboard}</button>
  <button id="btn-fs" type="button">${labels.fullscreen}</button>
  <button id="btn-disc" type="button" class="danger">${labels.disconnect}</button>
</div>
<div id="stage" tabindex="0">
  <video id="v" autoplay playsinline muted></video>
</div>
<div id="overlay" class="hidden">
  <form id="auth-form" class="card">
    <h2 id="ov-title">${labels.title}</h2>
    <p id="ov-msg"></p>
    <input id="ov-totp" type="text" inputmode="numeric" maxlength="6" placeholder="${labels.totpPlaceholder}" autocomplete="off" />
    <button type="submit">${labels.connect}</button>
  </form>
</div>
<div id="toast"></div>
<script>
(() => {
  const CFG = ${cfgJson};
  const params = new URLSearchParams(location.search);
  const EMBEDDED = CFG.embedded || params.get("embedded") === "1" || (window.nsh && typeof window.nsh.postMessage === "function");
  const HOST = CFG.host || params.get("host") || "";
  const L = CFG.labels;

  const video = document.getElementById("v");
  const stage = document.getElementById("stage");
  const dotEl = document.getElementById("dot");
  const statusEl = document.getElementById("status");
  const metricsEl = document.getElementById("metrics");
  const qualityEl = document.getElementById("quality");
  const overlayEl = document.getElementById("overlay");
  const ovMsgEl = document.getElementById("ov-msg");
  const ovTotpEl = document.getElementById("ov-totp");
  const toastEl = document.getElementById("toast");

  let pc = null;
  let ws = null;
  let attempt = 0; // bumped on every Connect and Disconnect so a stale ticket request cannot open a socket
  let motionDc = null;
  let inputDc = null;
  let iceServers = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];
  let statsTimer = null;
  let lastBytes = 0;
  let lastStatsAt = 0;
  let lastX = 0;
  let lastY = 0;
  let sessionToken = "";

  const toast = (text) => {
    toastEl.textContent = text;
    toastEl.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove("show"), 1800);
  };

  const toHost = (msg) => {
    if (EMBEDDED && window.nsh && typeof window.nsh.postMessage === "function") {
      window.nsh.postMessage(JSON.stringify(msg));
    } else if (ws && ws.readyState === 1 && msg.type && msg.type.startsWith("rtc.")) {
      ws.send(JSON.stringify(msg));
    }
  };

  const setState = (state, detail) => {
    dotEl.className = "dot " + state;
    statusEl.textContent = detail || (state === "connected" ? L.connected : state === "connecting" ? L.connecting : state === "disconnected" ? L.disconnected : L.idle);
    if (EMBEDDED) toHost({ type: "state", state });
  };

  // Exact video content rectangle inside <video object-fit:contain>
  function contentRect() {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth || r.width || 1;
    const vh = video.videoHeight || r.height || 1;
    const scale = Math.min(r.width / vw, r.height / vh);
    const cw = vw * scale;
    const ch = vh * scale;
    return { left: r.left + (r.width - cw) / 2, top: r.top + (r.height - ch) / 2, width: cw, height: ch };
  }

  function mapPoint(clientX, clientY) {
    const rect = contentRect();
    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / (rect.height || 1)));
    return { x: Math.round(nx * 65535), y: Math.round(ny * 65535) };
  }

  function sendMotion(type, x, y, dx, dy) {
    if (!motionDc || motionDc.readyState !== "open") return;
    const buf = new ArrayBuffer(13);
    const view = new DataView(buf);
    view.setUint8(0, type);
    view.setUint16(1, Math.max(0, Math.min(65535, x)), true);
    view.setUint16(3, Math.max(0, Math.min(65535, y)), true);
    view.setInt16(5, Math.max(-32768, Math.min(32767, dx)), true);
    view.setInt16(7, Math.max(-32768, Math.min(32767, dy)), true);
    view.setUint32(9, Math.floor(performance.now()) >>> 0, true);
    try { motionDc.send(buf); } catch {}
  }

  function sendInput(obj) {
    if (!inputDc || inputDc.readyState !== "open") return;
    try { inputDc.send(JSON.stringify(obj)); } catch {}
  }

  function bindChannel(ch) {
    if (ch.label === "motion") {
      motionDc = ch;
      motionDc.binaryType = "arraybuffer";
    } else if (ch.label === "input") {
      inputDc = ch;
      inputDc.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "clipboard" && typeof msg.text === "string") {
            if (EMBEDDED) toHost({ type: "clipboard", text: msg.text });
            else if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(msg.text).catch(() => {});
            }
          }
        } catch {}
      };
    }
  }

  async function ensurePc() {
    if (pc) return pc;
    pc = new RTCPeerConnection({ iceServers });
    pc.ontrack = (ev) => {
      if (ev.receiver) {
        try { if ("playoutDelayHint" in ev.receiver) ev.receiver.playoutDelayHint = 0; } catch {}
        try { if ("jitterBufferTarget" in ev.receiver) ev.receiver.jitterBufferTarget = 0; } catch {}
      }
      if (ev.streams && ev.streams[0]) {
        video.srcObject = ev.streams[0];
      } else {
        video.srcObject = new MediaStream([ev.track]);
      }
      video.play().catch(() => {});
    };
    pc.ondatachannel = (ev) => bindChannel(ev.channel);
    pc.onicecandidate = (ev) => {
      if (ev.candidate && ev.candidate.candidate) {
        toHost({
          type: "rtc.ice",
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid ?? undefined,
          sdpMLineIndex: ev.candidate.sdpMLineIndex ?? undefined,
        });
      }
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") { setState("connected"); startStats(); }
      else if (s === "connecting" || s === "new") setState("connecting");
      else if (s === "disconnected" || s === "failed" || s === "closed") setState("disconnected");
    };
    return pc;
  }

  function startStats() {
    clearInterval(statsTimer);
    lastBytes = 0;
    lastStatsAt = performance.now();
    statsTimer = setInterval(async () => {
      if (!pc) return;
      try {
        const rep = await pc.getStats();
        let fps = 0, bitrateKbps = 0, rttMs = 0, width = 0, height = 0, iceType = "unknown";
        const now = performance.now();
        rep.forEach((s) => {
          if (s.type === "inbound-rtp" && s.kind === "video") {
            if (typeof s.framesPerSecond === "number") fps = s.framesPerSecond;
            if (typeof s.frameWidth === "number") width = s.frameWidth;
            if (typeof s.frameHeight === "number") height = s.frameHeight;
            if (typeof s.bytesReceived === "number") {
              const dt = (now - lastStatsAt) / 1000;
              if (dt > 0.1 && lastBytes > 0) bitrateKbps = Math.max(0, ((s.bytesReceived - lastBytes) * 8) / dt / 1000);
              lastBytes = s.bytesReceived;
              lastStatsAt = now;
            }
          }
          if (s.type === "candidate-pair" && s.state === "succeeded" && s.nominated) {
            if (typeof s.currentRoundTripTime === "number") rttMs = s.currentRoundTripTime * 1000;
            const local = rep.get(s.localCandidateId);
            const remote = rep.get(s.remoteCandidateId);
            iceType = (local && local.candidateType === "relay") || (remote && remote.candidateType === "relay") ? "turn" : "p2p";
          }
        });
        const parts = [
          iceType === "turn" ? "TURN" : iceType === "p2p" ? "P2P" : "",
          width && height ? (width + "×" + height) : "",
          Math.round(fps) + " fps",
          Math.round(bitrateKbps) + " kbps",
          rttMs > 0 ? Math.round(rttMs) + " ms" : "",
        ].filter(Boolean);
        metricsEl.textContent = parts.join(" · ") || "—";
        if (EMBEDDED) toHost({ type: "stats", fps, bitrateKbps, rttMs, width, height, iceType });
      } catch {}
    }, 1000);
  }

  function cleanup() {
    releaseAll();
    clearInterval(statsTimer);
    statsTimer = null;
    try { motionDc?.close(); } catch {}
    try { inputDc?.close(); } catch {}
    try { pc?.close(); } catch {}
    motionDc = null; inputDc = null; pc = null;
    video.srcObject = null;
  }

  async function handleSignal(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ice_servers" && Array.isArray(msg.ice_servers)) {
      iceServers = msg.ice_servers;
      return;
    }
    if (msg.type === "rtc.offer" && typeof msg.sdp === "string") {
      setState("connecting");
      const p = await ensurePc();
      await p.setRemoteDescription({ type: "offer", sdp: msg.sdp });
      const answer = await p.createAnswer();
      await p.setLocalDescription(answer);
      toHost({ type: "rtc.answer", sdp: answer.sdp });
      return;
    }
    if (msg.type === "rtc.ice" && typeof msg.candidate === "string" && pc) {
      try {
        await pc.addIceCandidate({
          candidate: msg.candidate,
          sdpMid: msg.sdpMid ?? null,
          sdpMLineIndex: msg.sdpMLineIndex ?? null,
        });
      } catch {}
      return;
    }
    if (msg.type === "quality") {
      sendInput({ type: "quality", fps: msg.fps, bitrate_kbps: msg.bitrate_kbps });
      return;
    }
    if (msg.type === "clipboard" && typeof msg.text === "string") {
      sendInput({ type: "clipboard", text: msg.text });
      return;
    }
    if (msg.type === "keyframe") {
      sendInput({ type: "keyframe" });
      return;
    }
    if (msg.type === "rtc.close" || msg.type === "stop") {
      cleanup();
      setState("disconnected");
    }
  }

  // Listen for host/WebView postMessage bridge
  window.addEventListener("message", (ev) => {
    try {
      const msg = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
      void handleSignal(msg);
    } catch {}
  });

  // Pointer & mouse capture
  const BTN = ["left", "middle", "right", "back", "forward"];
  // Inputs forwarded as pressed but not yet released. Flushed on blur, tab hide and teardown so the host never keeps a stuck key or button.
  const heldKeys = new Map();
  const heldButtons = new Map();
  function releaseButtons(pointerId) {
    for (const [k, h] of Array.from(heldButtons)) {
      if (pointerId !== undefined && h.pointerId !== pointerId) continue;
      heldButtons.delete(k);
      sendInput({ type: "mouse_button", action: "up", button: h.button, x: h.x, y: h.y });
    }
  }
  function releaseKeys() {
    for (const [code, h] of Array.from(heldKeys)) {
      heldKeys.delete(code);
      sendInput({ type: "key", action: "up", code, key: h.key, modifiers: h.modifiers });
    }
  }
  function releaseAll() { releaseButtons(); releaseKeys(); }
  window.addEventListener("blur", releaseAll);
  document.addEventListener("visibilitychange", () => { if (document.hidden) releaseAll(); });
  video.addEventListener("pointermove", (ev) => {
    const pt = mapPoint(ev.clientX, ev.clientY);
    for (const h of heldButtons.values()) if (h.pointerId === ev.pointerId) { h.x = pt.x; h.y = pt.y; }
    const dx = ev.movementX || (pt.x - lastX);
    const dy = ev.movementY || (pt.y - lastY);
    lastX = pt.x; lastY = pt.y;
    sendMotion(1, pt.x, pt.y, dx, dy);
  });
  video.addEventListener("pointerdown", (ev) => {
    stage.focus();
    const pt = mapPoint(ev.clientX, ev.clientY);
    const button = BTN[ev.button] || "left";
    try { video.setPointerCapture(ev.pointerId); } catch {}
    heldButtons.set(ev.pointerId + ":" + ev.button, { pointerId: ev.pointerId, button, x: pt.x, y: pt.y });
    sendInput({ type: "mouse_button", action: "down", button, x: pt.x, y: pt.y });
    ev.preventDefault();
  });
  video.addEventListener("pointerup", (ev) => {
    const k = ev.pointerId + ":" + ev.button;
    const h = heldButtons.get(k);
    if (h) {
      const pt = mapPoint(ev.clientX, ev.clientY);
      heldButtons.delete(k);
      sendInput({ type: "mouse_button", action: "up", button: h.button, x: pt.x, y: pt.y });
    }
    ev.preventDefault();
  });
  video.addEventListener("pointercancel", (ev) => releaseButtons(ev.pointerId));
  video.addEventListener("lostpointercapture", (ev) => releaseButtons(ev.pointerId));
  video.addEventListener("contextmenu", (ev) => ev.preventDefault());
  video.addEventListener("wheel", (ev) => {
    const pt = mapPoint(ev.clientX, ev.clientY);
    sendInput({ type: "wheel", dx: ev.deltaX, dy: ev.deltaY, x: pt.x, y: pt.y });
    ev.preventDefault();
  }, { passive: false });

  // Keyboard capture
  const sendKey = (action, ev) => {
    if (action === "up" && heldKeys.has(ev.code)) heldKeys.delete(ev.code);
    else if (document.activeElement === ovTotpEl) return;
    else if (action === "down") heldKeys.set(ev.code, { key: ev.key, modifiers: { ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey, meta: ev.metaKey } });
    sendInput({
      type: "key",
      action,
      code: ev.code,
      key: ev.key,
      modifiers: { ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey, meta: ev.metaKey },
    });
    if (action === "down" && (ev.key === "Tab" || ev.key === "Backspace" || ev.key === " " || ev.key.startsWith("Arrow"))) {
      ev.preventDefault();
    }
  };
  window.addEventListener("keydown", (ev) => sendKey("down", ev));
  window.addEventListener("keyup", (ev) => sendKey("up", ev));

  // HUD controls
  qualityEl.addEventListener("change", () => {
    const [fps, bps] = qualityEl.value.split(":").map(Number);
    sendInput({ type: "quality", fps, bitrate_kbps: bps });
  });
  document.getElementById("btn-kf").addEventListener("click", () => sendInput({ type: "keyframe" }));
  document.getElementById("btn-clip").addEventListener("click", async () => {
    let text = "";
    try { if (navigator.clipboard && navigator.clipboard.readText) text = await navigator.clipboard.readText(); } catch {}
    if (!text) text = window.prompt(L.clipPrompt, "") || "";
    if (text) { sendInput({ type: "clipboard", text }); toast(L.clipSent); }
  });
  document.getElementById("btn-fs").addEventListener("click", async () => {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    else await stage.requestFullscreen?.().catch(() => {});
  });
  document.getElementById("btn-disc").addEventListener("click", () => {
    toHost({ type: "rtc.close", reason: "user disconnected" });
    attempt++;
    const s = ws;
    ws = null;
    cleanup();
    try { s?.close(1000, "closed"); } catch {}
    if (EMBEDDED) setState("disconnected"); else showConnect(L.disconnected, false);
  });

  // Standalone browser mode: read session token from IndexedDB("noop")/"kv" (same as app/host.js)
  function readSessionFromIdb() {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open("noop", 1);
        // Same schema as app/host.js: if this page creates the database first, the home page must still find its kv store.
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains("kv")) req.result.createObjectStore("kv"); };
        req.onerror = () => resolve("");
        req.onsuccess = () => {
          try {
            const tx = req.result.transaction("kv", "readonly");
            const get = tx.objectStore("kv").get("session");
            get.onsuccess = () => resolve(typeof get.result === "string" ? get.result : "");
            get.onerror = () => resolve("");
          } catch { resolve(""); }
        };
      } catch { resolve(""); }
    });
  }

  // The Connect form is the only way back in: show it after every failure, close and disconnect.
  function showConnect(msg, askTotp) {
    ovMsgEl.textContent = msg || "";
    if (askTotp !== undefined) ovTotpEl.style.display = askTotp ? "block" : "none";
    overlayEl.classList.remove("hidden");
    setState("disconnected");
  }

  async function standaloneConnect(totp) {
    const gen = ++attempt;
    overlayEl.classList.add("hidden");
    setState("connecting");
    try {
      if (!sessionToken) sessionToken = await readSessionFromIdb();
      if (gen !== attempt) return;
      if (!sessionToken) { showConnect(L.noSession, false); return; }
      const [fps, bitrate_kbps] = qualityEl.value.split(":").map(Number);
      const ctl = new AbortController();
      const deadline = setTimeout(() => ctl.abort(), 15000);
      let res, data;
      try {
        res = await fetch("/api/screen/ticket", {
          method: "POST",
          signal: ctl.signal,
          headers: { authorization: "Bearer " + sessionToken, "content-type": "application/json" },
          body: JSON.stringify({ host: HOST, ...(totp ? { totp } : {}), fps, bitrate_kbps }),
        });
        data = await res.json().catch(() => ({}));
      } finally { clearTimeout(deadline); }
      if (gen !== attempt) return;
      if (!res.ok) { showConnect(data.error || ("HTTP " + res.status), data.code === "totp"); return; }
      if (Array.isArray(data.ice_servers)) iceServers = data.ice_servers;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(proto + "//" + location.host + "/api/screen?ticket=" + encodeURIComponent(data.ticket) + "&token=" + encodeURIComponent(sessionToken));
      ws = sock;
      sock.onmessage = (ev) => {
        if (ws !== sock || typeof ev.data !== "string") return;
        try { void handleSignal(JSON.parse(ev.data)); } catch {}
      };
      sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        cleanup();
        if (EMBEDDED) setState("disconnected"); else showConnect(L.disconnected, false);
      };
    } catch (err) {
      if (gen !== attempt) return;
      showConnect(err && err.name === "AbortError" ? L.timedOut : L.netError);
    }
  }

  document.getElementById("auth-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void standaloneConnect(ovTotpEl.value.trim());
  });

  if (!EMBEDDED && HOST) {
    void standaloneConnect("");
  }
})();
</script>
</body>
</html>`;
}
