import { cleanup, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { Input } from "nsh/base";
import { Badge, Button, colors, hovered, Indicator, radius, size, Switch, TaskMark } from "../ui";
import { linkColor } from "../ui/chrome";
import { L } from "../i18n";
import { activityLine, loadOf, osOf, type HostInfo } from "../hub";
import type { Hub } from "../net/hub-client";
import type { Prefs } from "../state/prefs";
import type { Settings } from "../settings/settings-store";
import { MachineAccounts } from "../settings/AccountsSettings";
import { PrimaryBadge } from "../settings/Controls";
import { hardwareLine, machineKind, workingOn } from "../state/machines";
import { MachinePortrait } from "../ui/machine-art";
import { ago, since } from "../tasks/task-meta";
import { displayName } from "../identity";

const MONO = "monospace";

/** A short horizontal meter: how full something is, 0..100. */
export function Meter(props: { pct: number; tone?: "up" | "warn" | "danger" }) {
  const fill = () => ({ up: colors.up, warn: colors.warn, danger: colors.danger })[props.tone ?? "up"];
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.raised, overflow: "hidden" }}>
      <View style={{ width: `${Math.max(0, Math.min(100, props.pct))}%`, height: 6, borderRadius: 3, backgroundColor: fill() }} />
    </View>
  );
}

/** A row of a section, at least 48 pt tall: a label (and a line under it), then a value, a control or a chevron. */
/** The code a machine runs: the short commit, a link to it on GitHub. */
export function RevLink(props: { host: HostInfo }) {
  const short = () => [props.host.release, (props.host.rev ?? "").slice(0, 7)].filter(Boolean).join(" · ");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={{ fontSize: 14, color: colors.muted }}>{L("Version", "版本")}</Text>
      <Text
        role={props.host.rev_url ? "link" : undefined}
        testID={`rev-${props.host.host}`}
        accessibilityLabel={L(`Version ${short()}`, `版本 ${short()}`)}
        onPress={props.host.rev_url ? () => void openUrl(props.host.rev_url!).catch(() => {}) : undefined}
        style={{ fontFamily: MONO, fontSize: 13, color: props.host.rev_url ? linkColor() : colors.muted }}
      >
        {short()}
      </Text>
    </View>
  );
}

/**
 * Settings → Machines → one machine: switch its remote terminal on or off. Turning it on asks for a fresh 2FA code (the Worker
 * checks it, cloud/src/index.ts) and the machine picks the change up from its settings within about a minute; turning it off
 * needs nothing. A machine that was set to offer a terminal in its own config.local.toml shows as on and can only be changed there.
 */
export function TerminalSwitch(props: { hub: Hub; host: string; onOpen: () => void }) {
  const on = signal(false), online = signal(false), asking = signal(false), busy = signal(false), loaded = signal(false);
  const totp = signal(""), error = signal("");
  const load = async () => {
    const r = await props.hub.api("GET", "/api/term/hosts").catch(() => null);
    if (!r?.ok) return;
    const d = r.data as { hosts?: string[]; enabled?: string[] };
    on.set((d.enabled ?? []).includes(props.host)); online.set((d.hosts ?? []).includes(props.host)); loaded.set(true);
  };
  void load();
  // while the machine has not taken the change yet, look again every few seconds
  const poll = setInterval(() => { if (untracked(on) !== untracked(online)) void load(); }, 5000);
  cleanup(() => clearInterval(poll));
  const set = async (enabled: boolean, code = "") => {
    busy.set(true); error.set("");
    try {
      const r = await props.hub.api("POST", "/api/term/enable", { host: props.host, enabled, ...(code ? { totp: code } : {}) });
      if (!r.ok) { error.set(String(r.data.error ?? `HTTP ${r.status}`)); totp.set(""); return; } // each code works once: type a new one
      on.set(enabled); asking.set(false); totp.set("");
      if (!enabled) online.set(false);
    } finally { busy.set(false); }
  };
  const toggle = (next: boolean) => { if (next) { asking.set(true); error.set(""); } else { asking.set(false); void set(false); } };
  const config = () => online() && !on(); // on from the machine's own config: nothing to switch here
  return (
    <If when={loaded()}>
      <View style={{ gap: 8, marginTop: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 14, color: colors.muted }}>{L("Remote terminal", "远程终端")}</Text>
          <If when={!config()}>
            <Switch testID={`term-enabled-${props.host}`} label={L("Remote terminal", "远程终端")} checked={on() || asking()} disabled={busy()} onChange={toggle} />
          </If>
          <If when={config()}>
            <Text testID={`term-config-${props.host}`} style={{ fontSize: 13, color: colors.faint }}>{L("On in this machine's config.local.toml", "已在这台机器的 config.local.toml 开启")}</Text>
          </If>
          <If when={online()}>
            <Button testID={`terminal-${props.host}`} label={L("Open terminal", "打开终端")} variant="secondary" onPress={props.onOpen} />
          </If>
          <If when={on() && !online()}>
            <Text testID={`term-waiting-${props.host}`} style={{ fontSize: 13, color: colors.faint }}>{L("Waiting for the machine to pick it up (about a minute)", "等这台机器读到设置（约一分钟）")}</Text>
          </If>
        </View>
        <If when={asking()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Input
              autoComplete="off" autoCorrect={false} testID="term-enable-totp" keyboardType="number-pad" maxLength={6}
              accessibilityLabel={L("2FA code", "两步验证码")} placeholder={L("2FA code", "两步验证码")}
              value={totp()} onChange={({ value }) => totp.set(value)} onSubmit={() => { void set(true, untracked(totp).trim()); }}
              style={{ width: 140, fontFamily: MONO, fontSize: 15, color: colors.text }}
            />
            <Button testID="term-enable-confirm" label={L("Turn on", "开启")} variant="primary" disabled={busy()} onPress={() => { void set(true, untracked(totp).trim()); }} />
            <Button testID="term-enable-cancel" label={L("Cancel", "取消")} variant="secondary" onPress={() => { asking.set(false); error.set(""); totp.set(""); }} />
          </View>
        </If>
        <If when={error()}>
          <Text testID="term-enable-error" style={{ fontSize: 13, color: colors.muted }}>{error()}</Text>
        </If>
      </View>
    </If>
  );
}

/**
 * Settings → Machines → one machine: switch its remote screen control on or off (WebRTC P2P H.264 + dual DataChannels).
 * Stays completely hidden when the backend does not expose `/api/screen/hosts`.
 */
export function ScreenSwitch(props: { hub: Hub; host: string; onOpen: () => void }) {
  const on = signal(false), online = signal(false), asking = signal(false), busy = signal(false), loaded = signal(false);
  const totp = signal(""), error = signal("");
  const load = async () => {
    const r = await props.hub.api("GET", "/api/screen/hosts").catch(() => null);
    if (!r?.ok) return;
    const d = r.data as { hosts?: string[]; enabled?: string[] };
    on.set((d.enabled ?? []).includes(props.host)); online.set((d.hosts ?? []).includes(props.host)); loaded.set(true);
  };
  // Poll only inside a bounded window (page open or a toggle just made): a host enabled by its own config is
  // legitimately online && !on forever and must not cost a Worker request every few seconds.
  let pollUntil = Date.now() + 60_000;
  void load();
  const poll = setInterval(() => { if (Date.now() < pollUntil && untracked(on) !== untracked(online)) void load(); }, 5000);
  cleanup(() => clearInterval(poll));
  const set = async (enabled: boolean, code = "") => {
    busy.set(true); error.set("");
    try {
      const r = await props.hub.api("POST", "/api/screen/enable", { host: props.host, enabled, ...(code ? { totp: code } : {}) });
      if (!r.ok) { error.set(String(r.data.error ?? `HTTP ${r.status}`)); totp.set(""); return; }
      on.set(enabled); asking.set(false); totp.set("");
      pollUntil = Date.now() + 60_000;
      if (!enabled) online.set(false);
    } finally { busy.set(false); }
  };
  const toggle = (next: boolean) => { if (next) { asking.set(true); error.set(""); } else { asking.set(false); void set(false); } };
  const config = () => online() && !on();
  return (
    <If when={loaded()}>
      <View style={{ gap: 8, marginTop: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 14, color: colors.muted }}>{L("Remote screen", "远程桌面")}</Text>
          <If when={!config()}>
            <Switch testID={`screen-enabled-${props.host}`} label={L("Remote screen", "远程桌面")} checked={on() || asking()} disabled={busy()} onChange={toggle} />
          </If>
          <If when={config()}>
            <Text testID={`screen-config-${props.host}`} style={{ fontSize: 13, color: colors.faint }}>{L("On in this machine's config.local.toml", "已在这台机器的 config.local.toml 开启")}</Text>
          </If>
          <If when={online()}>
            <Button testID={`screen-${props.host}`} label={L("Remote screen", "打开远程桌面")} variant="secondary" onPress={props.onOpen} />
          </If>
          <If when={on() && !online()}>
            <Text testID={`screen-waiting-${props.host}`} style={{ fontSize: 13, color: colors.faint }}>{L("Waiting for the machine to pick it up", "等待这台机器启动远程桌面")}</Text>
          </If>
        </View>
        <If when={asking()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Input
              autoComplete="off" autoCorrect={false} testID="screen-enable-totp" keyboardType="number-pad" maxLength={6}
              accessibilityLabel={L("2FA code", "两步验证码")} placeholder={L("2FA code", "两步验证码")}
              value={totp()} onChange={({ value }) => totp.set(value)} onSubmit={() => { void set(true, untracked(totp).trim()); }}
              style={{ width: 140, fontFamily: MONO, fontSize: 15, color: colors.text }}
            />
            <Button testID="screen-enable-confirm" label={L("Turn on", "开启")} variant="primary" disabled={busy()} onPress={() => { void set(true, untracked(totp).trim()); }} />
            <Button testID="screen-enable-cancel" label={L("Cancel", "取消")} variant="secondary" onPress={() => { asking.set(false); error.set(""); totp.set(""); }} />
          </View>
        </If>
        <If when={error()}>
          <Text testID="screen-enable-error" style={{ fontSize: 13, color: colors.muted }}>{error()}</Text>
        </If>
      </View>
    </If>
  );
}

export function MachineDetail(props: { hub: Hub; host: string; wide: boolean; settings: Settings; prefs: Prefs; onTask: (id: string) => void; onTerminal: () => void; onScreen: () => void }) {
  const h = () => props.hub.status()?.hosts.find((x) => x.host === props.host);
  if (!props.settings.view()) void props.settings.load();
  const section = (title: string) => (
    <Text role="header" style={{ fontSize: 13, fontWeight: "600", color: colors.muted, marginTop: 24, marginBottom: 8 }}>{title}</Text>
  );
  const stat = (label: string, value: string, pct: number, tone: "up" | "warn" | "danger") => (
    <View style={{ flex: 1, minWidth: 140, gap: 6, padding: 12, borderRadius: radius.control, borderWidth: 1, borderColor: colors.line }}>
      <Text style={{ fontSize: 13, color: colors.muted }}>{label}</Text>
      <Text style={{ fontSize: 17, fontWeight: "600", color: colors.text, fontVariant: ["tabular-nums"] }}>{value}</Text>
      <Meter pct={pct} tone={tone} />
    </View>
  );
  const load = () => loadOf(h()!);
  const memUsed = () => 100 - (h()!.stats?.memFreePct ?? 100);
  const diskUsed = () => 100 - (h()!.stats?.diskFreePct ?? 100);
  const toneOf = (pct: number): "up" | "warn" | "danger" => (pct >= 90 ? "danger" : pct >= 70 ? "warn" : "up");
  const row = (id: string, title: string, right: string, mark?: JSX.Element) => (
    <View
      role="button"
      accessibilityLabel={`${id} ${title}`}
      onPress={() => props.onTask(id)}
      hoverStyle={hovered()}
      style={{ minHeight: size.row, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, marginHorizontal: -10, borderRadius: 7 }}
    >
      {mark}
      <Text style={{ fontFamily: MONO, fontSize: 12.5, color: colors.faint }}>{id}</Text>
      <Text style={{ flex: 1, minWidth: 0, fontSize: 14.5, color: colors.text, numberOfLines: 1 }}>{title}</Text>
      <Text style={{ maxWidth: "50%", minWidth: 0, flexShrink: 1, numberOfLines: 1, fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{right}</Text>
    </View>
  );
  return (
    <Scroll style={{ flex: 1 }}>
      <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", paddingHorizontal: props.wide ? 32 : 16, paddingVertical: 24 }}>
        <If when={h()} else={<Text style={{ fontSize: 15, color: colors.muted }}>{L(`${props.host} is offline.`, `${props.host} 现在不在线。`)}</Text>}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: props.wide ? 28 : 16 }}>
          <MachinePortrait kind={machineKind(h()!)} mood={workingOn(h()!) ? "working" : "idle"} wide={props.wide} />
          <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Indicator status="online" />
              <Text style={{ flexShrink: 1, minWidth: 0, userSelect: "text", fontSize: 20, fontWeight: "600", color: colors.text }}>{h()!.host}</Text>
              <If when={h()!.primary}><PrimaryBadge host={h()!.host} /></If>
            </View>
            <Text style={{ fontSize: 14, color: colors.muted }}>
              {[L("Online", "在线"), [h()!.os ?? osOf(h()!), h()!.arch].filter(Boolean).join(" "), h()!.seen ? L(`Seen ${ago(h()!.seen)}`, `心跳 ${ago(h()!.seen)}`) : "", L(`${h()!.busy ?? 0} running`, `${h()!.busy ?? 0} 个运行中`)].filter(Boolean).join(" · ")}
            </Text>
            <If when={h()!.hw?.model || h()!.hw?.chip}>
              <Text testID={`hw-${h()!.host}`} style={{ fontSize: 14, color: colors.muted }}>{[h()!.hw?.model, hardwareLine(h()!)].filter(Boolean).join(" · ")}</Text>
            </If>
            <If when={h()!.rev}>
              <RevLink host={h()!} />
            </If>
            <TerminalSwitch hub={props.hub} host={props.host} onOpen={props.onTerminal} />
            <ScreenSwitch hub={props.hub} host={props.host} onOpen={props.onScreen} />
            <If when={h()!.lan}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text style={{ fontSize: 14, color: colors.muted }}>{L("LAN IP", "局域网 IP")}</Text>
                <Text testID={`lan-${h()!.host}`} style={{ userSelect: "text", fontFamily: MONO, fontSize: 13, color: colors.text }}>{props.prefs.priv(h()!.lan!)}</Text>
              </View>
            </If>
          </View>
          </View>
          {section(L("Resources", "资源"))}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {stat(L("Load", "负载"), `${load()}%${h()!.stats?.cores ? L(` · ${h()!.stats!.cores} cores`, ` · ${h()!.stats!.cores} 核`) : ""}`, load(), toneOf(load()))}
            {stat(L("Memory", "内存"), h()!.stats?.memFreePct != null ? L(`${memUsed()}% used`, `已用 ${memUsed()}%`) : L("Unknown", "未知"), memUsed(), toneOf(memUsed()))}
            {stat(L("Disk", "磁盘"), L(`${h()!.stats?.diskFreeGB ?? "?"} GB free`, `剩余 ${h()!.stats?.diskFreeGB ?? "?"} GB`), diskUsed(), toneOf(diskUsed()))}
          </View>
          <If when={h()!.clis?.length || h()!.accounts?.length}>
            {section(L("Tools & accounts", "工具与账号"))}
            <View style={{ gap: 8 }}>
              <If when={h()!.clis?.length}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Each of={h()!.clis ?? []}>{(c) => <Badge label={c()} />}</Each>
                </View>
              </If>
              <MachineAccounts hub={props.hub} prefs={props.prefs} hosts={() => (h() ? [h()!] : [])} settings={props.settings} showHost={false} />
            </View>
          </If>
          {section(L("Running", "运行中"))}
          <If when={h()!.running?.length} else={<Text style={{ fontSize: 14, color: colors.faint }}>{L("Idle", "空闲")}</Text>}>
            <View>
              <Each of={h()!.running ?? []} key={(t) => t.id}>
                {(t) => row(t().id, t().title, [displayName(t().agent), t().activity?.model, since(t().started), activityLine(t().activity)?.text].filter(Boolean).join(" · "), <Indicator status="running" />)}
              </Each>
            </View>
          </If>
          {section(L("Recent", "最近"))}
          <If when={h()!.recent?.length} else={<Text style={{ fontSize: 14, color: colors.faint }}>{L("No finished tasks yet", "还没有完成的任务")}</Text>}>
            <View>
              <Each of={h()!.recent ?? []} key={(t) => t.id}>
                {(t) => row(t().id, t().title, t().finished ? ago(t().finished) : "",
                  <TaskMark state={t().state} />)}
              </Each>
            </View>
          </If>
        </If>
      </View>
    </Scroll>
  );
}
