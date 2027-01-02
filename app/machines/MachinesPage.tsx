/**
 * Machines: the whole fleet on one page. The map shows how Noop is built (the hub, a line to each machine, and the agents
 * at the machine each works on), made to be looked at and shared, so it names machines and agents but never a task, an
 * address or an account. What is private (task titles, accounts) sits in the two lists under it.
 */
import type { CanvasRenderingContext2D, ImageAsset, JSX, ViewStyle } from "nsh";
import { Canvas, computed, createAnimatedValue, createMotion, Image, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { agentDisplayName, avatarOf } from "../avatars";
import type { HostInfo, Status } from "../hub";
import { L, lang } from "../i18n";
import { cliName } from "../settings/AccountsSettings";
import { alongLine, fleetAccounts, fleetMap, fleetTotals, hardwareLine, type Machine, machineKind, machinesOf, MAP, type Point, usageOf, workingOn } from "../state/machines";
import { Badge, Indicator, statusColor } from "../ui/controls";
import { MachineArt } from "../ui/machine-art";
import { alpha, colors, finish, hovered, isDark, tints } from "../ui/theme";
import { corner, duration, press, touch } from "../ui/tokens";

const ART = 92, FACE = 28, CARD = 222, HUB = 64;
/** From the map's top edge to where the trunk leaves the hub. */
const TRUNK = 146;
const MAX_WIDTH = 1120;
/** Faces shown at a machine before "+3". */
const FACES = 4;

/** A machine's card: the page's own white over the grey ground, and a step up from it in the dark. */
const plate = () => (isDark() ? colors.surface : colors.background);
/** The text color thinned into the ground. Solid, so lines that share a stretch do not add up to a darker one. */
const ink = (share: number) => `color-mix(in srgb, ${colors.text} ${share * 100}%, ${ground()})`;
const ground = () => (isDark() ? colors.inset : colors.sidebar);

const count = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
const nameOf = (agent: string) => agentDisplayName(agent, lang() === "zh");

/** One figure of the fleet, beside the hub. */
function Figure(props: { testID: string; value: string; of?: string; label: string; wide: boolean; live?: boolean }) {
  return (
    <View testID={props.testID} accessibilityLabel={`${props.value}${props.of ?? ""} ${props.label}`} style={{ alignItems: "center", gap: 1, minWidth: props.wide ? 104 : 0 }}>
      <Text style={{ fontSize: props.wide ? 30 : 21, lineHeight: props.wide ? 36 : 26, fontWeight: "600", letterSpacing: -0.6, color: props.live ? colors.info : colors.text, fontVariant: ["tabular-nums"] }}>
        {props.value}
        <If when={props.of}><Text style={{ fontSize: props.wide ? 17 : 14, fontWeight: "500", letterSpacing: 0, color: colors.faint }}>{props.of}</Text></If>
      </Text>
      <Text style={{ fontSize: props.wide ? 12.5 : 11.5, color: colors.muted, numberOfLines: 1 }}>{props.label}</Text>
    </View>
  );
}

/** What travels a line: work going out to a machine, results coming back. */
function Pulse(props: { line: Point[]; back?: boolean; delay: number }) {
  const way = alongLine(props.line);
  const stops = props.back ? way.map((p) => ({ ...p, at: 1 - p.at })).reverse() : way;
  const t = createAnimatedValue(0);
  // the line's two ends fade, so a dot leaves one end and arrives at the other rather than blinking there
  t.keyframes([0, { offset: 0.72, value: 1 }, 1], { duration: 3200, delay: props.delay, iterations: "infinite", easing: "easeInOut", frameRate: 60 });
  const inputRange = stops.map((p) => p.at);
  const dot = props.back ? statusColor("done") : statusColor("running");
  return (
    <View
      style={{
        position: "absolute", left: -4, top: -4, width: 8, height: 8, borderRadius: 4, pointerEvents: "none",
        backgroundColor: dot,
        boxShadow: `0 0 8px ${alpha(dot, 0.7)}`,
        opacity: t.interpolate({ inputRange: [0, 0.06, 0.94, 1], outputRange: [0, 1, 1, 0] }),
        transform: [
          { translateX: t.interpolate({ inputRange, outputRange: stops.map((p) => p.x) }) },
          { translateY: t.interpolate({ inputRange, outputRange: stops.map((p) => p.y) }) },
        ],
      }}
    />
  );
}

/** The agents at work on a machine, side by side in front of it. */
function Faces(props: { machine: Machine }) {
  const agents = () => (props.machine.running ?? []).map((t) => t.agent);
  const extra = () => workingOn(props.machine) - Math.min(FACES, agents().length);
  const ring = (): ViewStyle => ({ width: FACE + 4, height: FACE + 4, borderRadius: (FACE + 4) / 2, alignItems: "center", justifyContent: "center", backgroundColor: plate() });
  return (
    <View testID={`faces-${props.machine.host}`} accessibilityLabel={L(`${workingOn(props.machine)} at work: ${agents().map(nameOf).join(", ")}`, `${workingOn(props.machine)} 个在工作：${agents().map(nameOf).join("、")}`)}
      style={{ flexDirection: "row", justifyContent: "center", paddingLeft: 7 }}>
      <Each of={agents().slice(0, FACES)}>
        {(agent) => <Face agent={agent()} ring={ring()} />}
      </Each>
      <If when={extra() > 0}>
        <View style={{ ...ring(), marginLeft: -7 }}>
          <View style={{ width: FACE, height: FACE, borderRadius: FACE / 2, alignItems: "center", justifyContent: "center", backgroundColor: colors.raised }}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: colors.muted, fontVariant: ["tabular-nums"] }}>{`+${extra()}`}</Text>
          </View>
        </View>
      </If>
    </View>
  );
}

/** An agent's picture, or its initial when it has none. */
function Portrait(props: { agent: string; size: number }) {
  const round = () => ({ width: props.size, height: props.size, borderRadius: props.size / 2, flexShrink: 0 });
  return (
    <If when={avatarOf(props.agent)} else={
      <View style={{ ...round(), alignItems: "center", justifyContent: "center", backgroundColor: tints.info }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.info }}>{props.agent.slice(0, 1).toUpperCase()}</Text>
      </View>
    }>
      {(src) => <Image src={src()} accessibilityLabel="" style={round()} />}
    </If>
  );
}

function Face(props: { agent: string; ring: ViewStyle }) {
  const pop = createMotion({ enter: "popIn" });
  return <View style={{ ...props.ring, marginLeft: -7, ...pop.style }}><Portrait agent={props.agent} size={FACE} /></View>;
}

function Usage(props: { label: string; pct: number | null; narrow: boolean }) {
  const tone = () => { const p = props.pct ?? 0; return p >= 90 ? colors.danger : p >= 75 ? colors.warn : alpha(colors.text, isDark() ? 0.55 : 0.42); };
  return (
    <View accessibilityLabel={`${props.label} ${props.pct === null ? "-" : `${props.pct}%`}`} style={{ flex: 1, gap: 4 }}>
      <View style={{ height: 3, borderRadius: 1.5, backgroundColor: colors.raised, overflow: "hidden" }}>
        <View style={{ height: 3, borderRadius: 1.5, width: `${props.pct ?? 0}%`, backgroundColor: tone() }} />
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ fontSize: props.narrow ? 9.5 : 10.5, lineHeight: 14, color: colors.faint }}>{props.label}</Text>
        <Text style={{ fontSize: props.narrow ? 9.5 : 10.5, lineHeight: 14, color: colors.muted, fontVariant: ["tabular-nums"] }}>{props.pct === null ? "-" : String(props.pct)}</Text>
      </View>
    </View>
  );
}

function MachineCard(props: { machine: Machine; index: number; at: Point; width: number; seen: string; onPress?: () => void }) {
  const m = () => props.machine;
  const busy = () => workingOn(m()) > 0;
  const use = () => usageOf(m());
  /** Two columns on a small phone: the usage figures need every point. */
  const narrow = () => props.width < 158;
  const spoken = () => [m().host, m().primary ? L("primary", "主控机") : "", title(), (m().running ?? []).map((t) => nameOf(t.agent)).join(", "), hardwareLine(m()),
    m().away ? "" : [["CPU", use().cpu], [L("memory", "内存"), use().mem], [L("disk", "磁盘"), use().disk]].filter(([, pct]) => pct !== null).map(([name, pct]) => `${name} ${pct}%`).join(", ")].filter(Boolean).join(", ");
  const rise = createMotion({ enter: "fadeInUp", delay: Math.min(props.index, 10) * 50, duration: 360 });
  const title = () => m().away ? L("Offline", "离线") : busy() ? L(`${workingOn(m())} at work`, `${workingOn(m())} 个在工作`) : L("Idle", "空闲");
  return (
    <View
      testID={`machine-${m().host}`}
      role={props.onPress ? "button" : undefined}
      accessibilityLabel={spoken()}
      onPress={props.onPress}
      style={{ position: "absolute", left: props.at.x, top: props.at.y, width: props.width, height: CARD, ...rise.style }}
    >
      <View
        hoverStyle={props.onPress ? { borderColor: alpha(colors.text, 0.2) } : undefined}
        activeStyle={props.onPress ? { transform: [{ scale: press.row }] } : undefined}
        style={{
          flex: 1, alignItems: "center", paddingTop: 14, paddingHorizontal: narrow() ? 9 : 12,
          borderRadius: corner.group, borderCurve: "continuous", borderWidth: 1,
          borderColor: m().away ? alpha(colors.text, 0.08) : alpha(colors.text, 0.1),
          backgroundColor: m().away ? alpha(plate(), 0.5) : plate(),
          ...(m().away ? {} : finish.node),
          transitionProperty: "border-color, transform", transitionDuration: duration.settle, transitionTimingFunction: "ease-out",
        }}
      >
        <MachineArt kind={machineKind(m())} mood={m().away ? "offline" : busy() ? "working" : "idle"} height={ART} />
        <View style={{ height: FACE + 4, marginTop: busy() && !m().away ? -8 : -4, marginBottom: busy() && !m().away ? 6 : 2, justifyContent: "center" }}>
          <If when={busy() && !m().away} else={<Text style={{ fontSize: 12, color: colors.faint }}>{title()}</Text>}>
            <Faces machine={m()} />
          </If>
        </View>
        <View style={{ maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 7, height: 7, borderRadius: 3.5, flexShrink: 0, backgroundColor: statusColor(m().away ? "idle" : "online") }} />
          <Text style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, fontSize: 13.5, lineHeight: 18, fontWeight: "600", color: m().away ? colors.muted : colors.text }}>{m().host}</Text>
        </View>
        <Text style={{ maxWidth: "100%", marginTop: 2, numberOfLines: 1, fontSize: 12, lineHeight: 16, color: colors.muted }}>{hardwareLine(m())}</Text>
        <View style={{ flex: 1 }} />
        <View style={{ alignSelf: "stretch", height: 21, marginBottom: 12, justifyContent: "center" }}>
          <If when={!m().away} else={<Text style={{ textAlign: "center", fontSize: 11.5, color: colors.faint }}>{props.seen ? L(`Seen ${props.seen} ago`, `${props.seen}前在线`) : ""}</Text>}>
            <View style={{ flexDirection: "row", gap: narrow() ? 7 : 10 }}>
              <Usage label="CPU" pct={use().cpu} narrow={narrow()} />
              <Usage label={L("Mem", "内存")} pct={use().mem} narrow={narrow()} />
              <Usage label={L("Disk", "磁盘")} pct={use().disk} narrow={narrow()} />
            </View>
          </If>
        </View>
      </View>
      <If when={m().primary}>
        <View style={{ position: "absolute", top: 9, left: 9 }}><Badge label={L("Primary", "主控机")} variant="info" size="sm" /></View>
      </If>
    </View>
  );
}

/** How the app and the hub stand: `away` is a Worker that answers for a primary that does not. */
type HubLink = "live" | "connecting" | "away";

/** The hub, the machines and the lines between them. */
function FleetMapView(props: { status: Status | null; link: HubLink; shown: boolean; logo: { dark: ImageAsset; light: ImageAsset }; since: (iso?: string) => string; onMachine: (host: string) => void }) {
  const width = signal(0);
  const machines = computed(() => machinesOf(props.status));
  const total = computed(() => fleetTotals(props.status));
  const wide = () => width() >= 620;
  const pad = () => (wide() ? 20 : 10);
  // by value: the map is laid out again when its width or the number of machines changes, not with every status
  const size = computed(() => `${Math.round(width() - 2 * pad())}:${machines().length}`);
  const map = computed(() => { const [w, n] = size().split(":").map(Number); return fleetMap(Math.max(0, w), n, TRUNK, CARD); });
  const line = () => ink(isDark() ? 0.22 : 0.2);
  const inMap = (p: Point): Point => ({ x: p.x + pad(), y: p.y });
  /** The machines with agents at work, by value: every status brings new objects, and the dots would start again with each. */
  const live = computed(() => (props.link === "live" ? machines().map((m, i) => (!m.away && workingOn(m) > 0 ? i : -1)).filter((i) => i >= 0).join(",") : ""));
  const moving = computed(() => props.shown && !reduceMotion());
  const pulses = computed(() => { const m = map(); return !moving() || live() === "" ? [] : live().split(",").map(Number).filter((i) => m.lines[i]).map((i) => ({ key: `${i}:${size()}`, i, line: m.lines[i].map(inMap) })); });
  const draw = (cx: CanvasRenderingContext2D, area: { width: number; height: number }) => {
    // a field of points, as an engineer's paper
    cx.strokeStyle = alpha(colors.text, isDark() ? 0.085 : 0.075);
    cx.lineWidth = 1.5;
    cx.lineCap = "round";
    cx.setLineDash([0.01, 22]);
    cx.beginPath();
    for (let y = 11; y < area.height; y += 22) { cx.moveTo((area.width / 2) % 22, y); cx.lineTo(area.width, y); }
    cx.stroke();
    const { lines } = map(), all = machines(), on = new Set(live().split(",").filter(Boolean).map(Number));
    // the lines at rest first, so one with work on it stays whole where they share the trunk
    for (const pass of ["away", "idle", "live"] as const) lines.forEach((l, i) => {
      const kind = all[i]?.away ? "away" : on.has(i) ? "live" : "idle";
      if (kind !== pass) return;
      const p = l.map(inMap);
      cx.strokeStyle = pass === "live" ? `color-mix(in srgb, ${colors.info} 55%, ${ground()})` : line();
      cx.lineWidth = pass === "live" ? 1.75 : 1.5;
      cx.setLineDash(pass === "away" ? [0.01, 6] : []);
      cx.beginPath();
      cx.moveTo(p[0].x, p[0].y);
      for (let k = 1; k < p.length - 1; k++) cx.arcTo(p[k].x, p[k].y, p[k + 1].x, p[k + 1].y, Math.min(MAP.radius, Math.abs(p[k + 1].x - p[k].x + p[k + 1].y - p[k].y) / 2));
      cx.lineTo(p[p.length - 1].x, p[p.length - 1].y);
      cx.stroke();
    });
    cx.setLineDash([]);
  };
  return (
    <View
      testID="fleet-map"
      onLayout={({ bounds }) => width.set(bounds.size.width)}
      style={{
        height: map().height + (machines().length ? 22 : 30), borderRadius: 20, borderCurve: "continuous", borderWidth: 1, borderColor: colors.border, overflow: "hidden",
        backgroundColor: ground(),
        ...finish.stage,
      }}
    >
      <If when={width() > 0}>
        <Canvas style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none" }} draw={draw} />
        <Each of={pulses()} key={(p) => p.key}>
          {(p) => (
            <>
              <Pulse line={p().line} delay={(p().i * 430) % 1700} />
              <Pulse line={p().line} delay={1500 + ((p().i * 430) % 1700)} back />
            </>
          )}
        </Each>
        <View style={{ position: "absolute", top: wide() ? 26 : 22, left: 0, right: 0, flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1, flexDirection: wide() ? "row" : "column", justifyContent: "center", gap: wide() ? 20 : 8 }}>
            <Figure testID="fleet-online" wide={wide()} value={count(total().online)} of={total().known > total().online ? `/${total().known}` : undefined} label={L(total().known === 1 ? "machine online" : "machines online", "机器在线")} />
            <Figure testID="fleet-cores" wide={wide()} value={count(total().cores)} label={L("CPU cores", "CPU 核心")} />
          </View>
          <View style={{ width: wide() ? 120 : 96, alignItems: "center" }}>
            <View style={{ width: HUB, height: HUB, borderRadius: 18, borderCurve: "continuous", alignItems: "center", justifyContent: "center", backgroundColor: isDark() ? colors.light : colors.accentFill, ...finish.hub }}>
              <Image src={isDark() ? props.logo.light : props.logo.dark} accessibilityLabel="" style={{ width: 38, height: 38 }} />
            </View>
            <Text style={{ marginTop: 13, fontSize: 15, lineHeight: 19, fontWeight: "600", color: colors.text }}>Noop</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, height: 17 }}>
              <Indicator status={props.link === "live" ? "online" : "waiting"} />
              <Text style={{ fontSize: 12, color: colors.muted }}>{props.link === "live" ? L("Connected", "已连接") : props.link === "away" ? L("Primary offline", "主控机离线") : L("Connecting…", "连接中…")}</Text>
            </View>
          </View>
          <View style={{ flex: 1, flexDirection: wide() ? "row" : "column", justifyContent: "center", gap: wide() ? 20 : 8 }}>
            <Figure testID="fleet-working" wide={wide()} live={total().working > 0} value={count(total().working)} label={L(total().working === 1 ? "agent at work" : "agents at work", "Agent 在工作")} />
            <Figure testID="fleet-done" wide={wide()} value={count(total().done)} label={L("tasks done", "任务已完成")} />
          </View>
        </View>
        <Each of={machines()} key={(m) => m.host}>
          {(m, i) => (
            <MachineCard machine={m()} index={i()} at={inMap(map().cards[i()] ?? { x: 0, y: 0 })} width={map().card.width} seen={props.since(m().seen)} onPress={m().away ? undefined : () => props.onMachine(m().host)} />
          )}
        </Each>
      </If>
    </View>
  );
}

function Panel(props: { title: string; note?: string; testID: string; children: JSX.Element }) {
  return (
    <View testID={props.testID} style={{ flex: 1, minWidth: 0, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, paddingHorizontal: 4 }}>
        <Text role="header" style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{props.title}</Text>
        <Text style={{ fontSize: 12.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.note ?? ""}</Text>
      </View>
      <View style={{ paddingVertical: 4, borderRadius: corner.group, borderCurve: "continuous", borderWidth: 1, borderColor: colors.border, backgroundColor: plate(), overflow: "hidden" }}>{props.children}</View>
    </View>
  );
}

const ACCOUNT_TONE = (state: string, active?: boolean) => state === "login" ? colors.danger : state === "cooldown" ? colors.pending : state === "off" ? alpha(colors.text, 0.16) : active ? colors.up : alpha(colors.up, 0.35);

export function MachinesPage(props: {
  status: Status | null;
  connected: boolean;
  /** On screen now: under another page, or with the app in the background, the dots rest. */
  shown: boolean;
  wide: boolean;
  logo: { dark: ImageAsset; light: ImageAsset };
  /** "5 min", "2 h" since a moment. */
  since: (iso?: string) => string;
  /** An AI account's name as the settings show it. */
  accountTitle: (a: { cli: string; name: string; label?: string }) => string;
  onMachine: (host: string) => void;
  onTask: (id: string) => void;
}) {
  const hosts = (): HostInfo[] => props.status?.hosts ?? [];
  const working = computed(() => hosts().flatMap((h) => (h.running ?? []).map((t) => ({ ...t, host: h.host }))).sort((a, b) => (b.started ?? "").localeCompare(a.started ?? "")));
  const accounts = computed(() => fleetAccounts(hosts()));
  const accountNote = (a: ReturnType<typeof fleetAccounts>[number]) => {
    const n = (state: string) => a.on.filter((x) => x.state === state).length, used = a.on.filter((x) => x.active).length;
    return [
      n("login") ? L(`sign in on ${n("login")}`, `${n("login")} 台需登录`) : "",
      n("cooldown") ? L(`cooling down on ${n("cooldown")}`, `${n("cooldown")} 台冷却中`) : "",
      used ? L(`in use on ${used}`, `${used} 台在用`) : n("ok") ? L("ready", "可用") : "",
      n("off") === a.on.length ? L("paused", "已暂停") : "",
    ].filter(Boolean).join(" · ");
  };
  const row = { minHeight: touch ? 52 : 44, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, marginHorizontal: 4, borderRadius: corner.item } as const;
  return (
    <Scroll testID="machines" style={{ flex: 1 }}>
      <View style={{ width: "100%", maxWidth: MAX_WIDTH, alignSelf: "center", paddingHorizontal: props.wide ? 28 : 12, paddingTop: props.wide ? 24 : 12, paddingBottom: 32, gap: 24 }}>
        <FleetMapView status={props.status} link={props.status?.hub?.online === false ? "away" : props.connected ? "live" : "connecting"} shown={props.shown} logo={props.logo} since={props.since} onMachine={props.onMachine} />
        <View style={{ flexDirection: props.wide ? "row" : "column", alignItems: props.wide ? "flex-start" : "stretch", gap: props.wide ? 16 : 24 }}>
          <View style={props.wide ? { flex: 3, minWidth: 0 } : undefined}>
            <Panel testID="fleet-tasks" title={L("Working now", "正在工作")} note={working().length ? String(working().length) : undefined}>
              <If when={working().length} else={<Text style={{ paddingHorizontal: 16, paddingVertical: 12, fontSize: 13.5, color: colors.faint }}>{L("Everyone is free", "大家都空着")}</Text>}>
                <Each of={working()} key={(t) => t.id}>
                  {(t) => (
                    <View role="button" testID={`working-${t().id}`} accessibilityLabel={`${t().id} ${t().title}`} onPress={() => props.onTask(t().id)} hoverStyle={hovered()} style={row}>
                      <Portrait agent={t().agent} size={26} />
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text style={{ fontSize: 13.5, lineHeight: 18, color: colors.text, numberOfLines: 1 }}>{t().title}</Text>
                        <Text style={{ fontSize: 12, lineHeight: 16, color: colors.faint, numberOfLines: 1 }}>{[nameOf(t().agent), t().host].join(" · ")}</Text>
                      </View>
                      <Text style={{ flexShrink: 0, fontSize: 12, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.since(t().started)}</Text>
                    </View>
                  )}
                </Each>
              </If>
            </Panel>
          </View>
          <If when={accounts().length}>
            <View style={props.wide ? { flex: 2, minWidth: 0 } : undefined}>
              <Panel testID="fleet-accounts" title={L("AI accounts", "AI 账号")} note={String(accounts().length)}>
                <Each of={accounts()} key={(a) => a.key}>
                  {(a) => {
                    const title = () => props.accountTitle(a());
                    const note = () => accountNote(a());
                    const sub = () => (title() === cliName(a().cli) ? note() : [cliName(a().cli), note()].filter(Boolean).join(" · "));
                    return (
                      <View testID={`fleet-account-${a().key}`} accessibilityLabel={`${title()}: ${note()}`} style={row}>
                        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                          <Text style={{ fontSize: 13.5, lineHeight: 18, color: colors.text, numberOfLines: 1 }}>{title()}</Text>
                          <Text style={{ fontSize: 12, lineHeight: 16, color: colors.faint, numberOfLines: 1 }}>{sub()}</Text>
                        </View>
                        {/* a mark per machine, so an account that runs out somewhere shows where the row's text only counts */}
                        <View style={{ flexShrink: 0, flexDirection: "row", gap: 3 }}>
                          <Each of={a().on}>{(x) => <View style={{ width: 6, height: 16, borderRadius: 3, backgroundColor: ACCOUNT_TONE(x().state, x().active) }} />}</Each>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </Panel>
            </View>
          </If>
        </View>
      </View>
    </Scroll>
  );
}
