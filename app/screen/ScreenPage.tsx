import { cleanup, Clipboard, openUrl, signal, Text, untracked, View, WebView } from "nsh";
import type { WebViewRef } from "nsh";
import { Input } from "nsh/base";
import { Button, colors, Indicator } from "../ui";
import { L, lang } from "../i18n";
import { openSocket } from "../demo";
import type { Hub } from "../net/hub-client";
import { ScreenSession, type ScreenSocket } from "../screen-client";
import { buildScreenHtml } from "../screen-html";

const MONO = "monospace";

/**
 * WebRTC remote screen control page (cloud/src/screen.ts, src/screen.ts, sidecar/noop-screen).
 * Uses the exact same signaling (`rtc.offer`/`rtc.answer`/`rtc.ice`/`rtc.close`) and dual DataChannels
 * (`motion` binary + `input` JSON) inside an embedded `<WebView>` across desktop, mobile, and web.
 */
export function ScreenPage(props: { hub: Hub; host: string; wide: boolean }) {
  const tick = signal(0);
  const totp = signal("");
  let webview: WebViewRef | null = null;
  const postToWeb = (msg: Record<string, unknown>) => {
    try { webview?.postMessage(JSON.stringify(msg)); } catch {}
  };
  const session = new ScreenSession({
    api: (m, p, b) => props.hub.api(m, p, b),
    wsBase: props.hub.cfg.url,
    token: props.hub.cfg.token,
    open: (u) => openSocket(u) as unknown as ScreenSocket,
    changed: () => tick.update((n) => n + 1),
  });
  session.attachPeer({
    setIceServers: (ice_servers) => postToWeb({ type: "ice_servers", ice_servers }),
    handleOffer: (sdp) => postToWeb({ type: "rtc.offer", sdp }),
    handleIce: (candidate, sdpMid, sdpMLineIndex) => postToWeb({ type: "rtc.ice", candidate, sdpMid, sdpMLineIndex }),
    setQuality: (fps, bitrate_kbps) => postToWeb({ type: "quality", fps, bitrate_kbps }),
    sendClipboard: (text) => postToWeb({ type: "clipboard", text }),
    requestKeyframe: () => postToWeb({ type: "keyframe" }),
    close: () => postToWeb({ type: "stop" }),
  });
  cleanup(() => session.close());

  const st = () => (tick(), session.state);
  const start = () => { const c = untracked(totp).trim(); totp.set(""); void session.start(props.host, c); };
  void session.start(props.host, "");

  const onWebMessage = (e: { data: string }) => {
    let d: any;
    try { d = JSON.parse(e.data); } catch { return; }
    if (!d || typeof d !== "object") return;
    if (d.type === "rtc.answer" && typeof d.sdp === "string") {
      session.sendSignal({ type: "rtc.answer", sdp: d.sdp });
    } else if (d.type === "rtc.ice" && typeof d.candidate === "string") {
      session.sendSignal({ type: "rtc.ice", candidate: d.candidate, sdpMid: d.sdpMid, sdpMLineIndex: d.sdpMLineIndex });
    } else if (d.type === "rtc.close") {
      session.sendSignal({ type: "rtc.close", reason: typeof d.reason === "string" ? d.reason : undefined });
    } else if (d.type === "state" && (d.state === "connecting" || d.state === "connected" || d.state === "disconnected")) {
      session.onPeerState(d.state);
    } else if (d.type === "stats") {
      session.onPeerStats({ fps: Number(d.fps) || 0, bitrateKbps: Number(d.bitrateKbps) || 0, rttMs: Number(d.rttMs) || 0, width: Number(d.width) || undefined, height: Number(d.height) || undefined, iceType: d.iceType });
    } else if (d.type === "clipboard" && typeof d.text === "string") {
      void Clipboard.writeText(d.text).catch(() => {});
    }
  };

  const browserUrl = `${props.hub.cfg.url.replace(/\/$/, "")}/screen.html?host=${encodeURIComponent(props.host)}`;
  return (
    <View style={{ flex: 1, gap: 8, padding: props.wide ? 12 : 6 }}>
      <If when={st() === "closed" || st() === "idle"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", paddingHorizontal: 4 }}>
          <Input
            autoComplete="off" autoCorrect={false} testID="screen-totp" keyboardType="number-pad" maxLength={6}
            accessibilityLabel={L("2FA code", "两步验证码")} placeholder={L("2FA code", "两步验证码")}
            value={totp()} onChange={({ value }) => totp.set(value)} onSubmit={start}
            style={{ width: 140, fontFamily: MONO, fontSize: 15, color: colors.text }}
          />
          <Button testID="screen-connect" label={st() === "closed" && session.error ? L("Reconnect", "重新连接") : L("Connect", "连接")} variant="primary" onPress={start} />
          <Button testID="screen-open-browser" label={L("Open in browser", "在浏览器打开")} variant="secondary" onPress={() => void openUrl(browserUrl).catch(() => {})} />
          <If when={(tick(), session.error)}>
            <Text style={{ fontSize: 13, color: colors.muted, flexShrink: 1 }}>{session.error}</Text>
          </If>
        </View>
      </If>
      <If when={st() === "connected" || st() === "connecting"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <Indicator status={st() === "connected" ? "online" : "busy"} />
          <Text style={{ flex: 1, fontSize: 13, color: colors.muted, numberOfLines: 1 }}>
            {(tick(), [props.host, session.stats.iceType && session.stats.iceType !== "unknown" ? session.stats.iceType.toUpperCase() : "", session.stats.fps ? `${Math.round(session.stats.fps)} fps` : "", session.stats.rttMs ? `${Math.round(session.stats.rttMs)} ms` : ""].filter(Boolean).join(" · "))}
          </Text>
          <Button testID="screen-open-browser-live" label={L("Browser", "浏览器")} variant="ghost" size="sm" onPress={() => void openUrl(browserUrl).catch(() => {})} />
          <Button testID="screen-disconnect" label={L("Disconnect", "断开")} variant="ghost" size="sm" onPress={() => session.close()} />
        </View>
      </If>
      <View style={{ flex: 1, borderRadius: 12, overflow: "hidden", backgroundColor: "#0c0d10" }}>
        <WebView
          ref={(el) => { webview = el; }}
          html={buildScreenHtml({ embedded: true, host: props.host, lang: lang() })}
          onMessage={onWebMessage}
          style={{ flex: 1 }}
        />
      </View>
    </View>
  );
}
