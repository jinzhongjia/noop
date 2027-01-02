import { cleanup, host, Notifications, openUrl, platform, signal, Storage, untracked, type Signal } from "nsh";
import { createSettingsToast } from "../settings-toast";
import { L } from "../i18n";
import { KEYS, hostCall } from "../state/prefs";
import { notifyPatch, notifyPrefsOf, settingsShown, type FallbackRole, type NotifyPrefs, type SettingsView } from "../hub";
import type { Hub } from "../net/hub-client";
import type { TileColor } from "../ui";


/** In an installed app (no page host) NSH shows the system's notifications; they appear while the app runs. */
export const systemNotifications = () => !host.available();
/** The notifications this run showed, by id, to take them back. Ones without an event to open start with `noop:`. */
export type NotifyState = {
  showing: Set<string>;
  close: (id: string) => void;
  closeAll: () => void;
  clear: (ref: string) => void;
  setBadge: (count: number) => void;
};
export function createNotifyState(): NotifyState {
  const showing = new Set<string>();
  const close = (id: string) => {
    if (!showing.delete(id)) return;
    Notifications.close(id).catch(() => {});
  };
  const clear = (ref: string) => {
    if (systemNotifications()) close(ref);
    else hostCall("clearNotifications", { ref });
  };
  const setBadge = (count: number) => {
    if (systemNotifications()) Notifications.setBadge(count).catch(() => {}); // iOS refuses it before the permission
    else hostCall("setBadge", { count });
  };
  const closeAll = () => { for (const id of [...showing]) close(id); };
  return { showing, close, closeAll, clear, setBadge };
}
export const DEVICES: Record<string, string> = { macos: "Mac", ios: "iPhone", android: "Android", windows: "Windows", linux: "Linux" };

export type PushInfo = { supported: boolean; ios: boolean; standalone: boolean; permission: string; subscribed: boolean; endpoint: string | null; device: string };

export async function systemInfo(): Promise<PushInfo | null> {
  try {
    const permission = await Notifications.permission();
    if (permission === "unavailable") return null;
    const off = !!(await Storage.getItem(KEYS.notifyOff));
    return { supported: true, ios: false, standalone: true, permission, subscribed: permission === "granted" && !off, endpoint: null, device: DEVICES[platform.os] ?? L("This device", "本设备") };
  } catch {
    return null;
  }
}

/** This device's push state and the steps that change it (the permission prompt needs the press that calls `enable`). */
export function createPush(hub: Hub, success: (message: string) => void, notify: NotifyState) {
  const info = signal<PushInfo | null>(null);
  const busy = signal(false);
  const note = signal<string | null>(null);
  const refresh = async () => info.set(systemNotifications() ? await systemInfo() : await hostCall<PushInfo>("pushState"));
  refresh();

  async function run(work: () => Promise<string>) {
    busy.set(true);
    note.set(null);
    try {
      success(await work());
    } catch (e) {
      note.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
      await refresh();
    }
  }
  const enable = () =>
    run(async () => {
      if (systemNotifications()) {
        const permission = await Notifications.requestPermission();
        if (permission === "denied") throw new Error(L("Notifications are blocked. Allow Noop in System Settings, then come back and turn them on.", "通知被拦截了：请在系统设置里允许 Noop 发通知，再回来开启"));
        if (permission !== "granted") throw new Error(L("Notifications aren’t on", "没有开启通知"));
        await Storage.removeItem(KEYS.notifyOff);
        return L("On. Decisions that need you appear as system notifications.", "已开启：需要你决定的事会发到系统通知");
      }
      // Ask the browser first, while the press still counts as the user's gesture.
      const v = hub.api("GET", "/api/push/vapid");
      const key = (await v).data.publicKey;
      if (typeof key !== "string" || !key) throw new Error(L("The server hasn’t set up push yet, so it can’t be turned on", "服务器还没有配置推送，暂时无法开启"));
      const r = await hostCall<{ permission: string; subscription: unknown; device?: string }>("pushEnable", { publicKey: key });
      if (!r) throw new Error(L("Web push isn’t supported here", "这个环境不支持网页推送"));
      if (r.permission === "denied") throw new Error(L("Notifications are blocked. Allow Noop in your browser or system settings, then come back and turn them on.", "通知被拦截了：请在浏览器或系统设置里允许 Noop 发通知，再回来开启"));
      if (r.permission !== "granted" || !r.subscription) throw new Error(L("Notifications aren’t on", "没有开启通知"));
      const s = await hub.api("POST", "/api/push/subscribe", { subscription: r.subscription, device_label: r.device ?? untracked(info)?.device ?? L("Device", "设备") });
      if (!s.ok) throw new Error(L(`Subscription failed (${s.status || "can’t reach the server"})`, `订阅失败（${s.status || "连不上服务器"}）`));
      return L("On. Decisions that need you are pushed to this device.", "已开启：需要你决定的事会推送到这台设备");
    });
  const disable = () =>
    run(async () => {
      if (systemNotifications()) {
        await Storage.setItem(KEYS.notifyOff, "1");
        notify.closeAll();
        return L("Notifications are off on this device", "已关闭这台设备的通知");
      }
      const r = await hostCall<{ endpoint: string | null }>("pushDisable");
      if (r?.endpoint) await hub.api("POST", "/api/push/unsubscribe", { endpoint: r.endpoint });
      return L("Notifications are off on this device", "已关闭这台设备的通知");
    });
  const test = () =>
    run(async () => {
      if (systemNotifications()) {
        notify.showing.add("noop:test");
        if (!(await Notifications.show({ id: "noop:test", title: "Noop", body: L("Test notification: system notifications are working.", "测试通知：系统通知已开通。"), silent: true }))) throw new Error(L("The system didn’t accept the notification", "系统没有接收这条通知"));
        return L("Test notification sent", "测试通知已发出");
      }
      const r = await hub.api("POST", "/api/push/test");
      if (!r.ok) throw new Error(L(`Couldn’t send the test notification (${r.status || "can’t reach the server"})`, `测试通知发送失败（${r.status || "连不上服务器"}）`));
      return L("Test notification sent. It should arrive in a few seconds.", "测试通知已发出，几秒内会到");
    });
  /** iOS shows web push only to an app added to the home screen. */
  const needsHomeScreen = () => !!info()?.ios && !info()?.standalone;
  const canAsk = () => !!info()?.supported && !needsHomeScreen();
  return { info, busy, note, refresh, enable, disable, test, needsHomeScreen, canAsk };
}
export type Push = ReturnType<typeof createPush>;

/** The team's settings, shared by the settings page and the pages it pushes on phones. */
export function createSettings(hub: Hub) {
  const view = signal<SettingsView | null>(null);
  const error = signal("");
  const toast = createSettingsToast();
  const saving = signal(0);
  let alive = true;
  let signInSeq = 0;
  cleanup(() => { alive = false; signInSeq++; });
  let writes = Promise.resolve();
  let revision = 0;
  let confirmed: SettingsView | null = null;
  const pending: { patch: Record<string, unknown> }[] = [];
  function merge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const result = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      const previous = result[key];
      result[key] = value && typeof value === "object" && !Array.isArray(value)
        ? merge(previous && typeof previous === "object" && !Array.isArray(previous) ? previous as Record<string, unknown> : {}, value as Record<string, unknown>)
        : value;
    }
    return result;
  }
  function refresh() {
    if (!confirmed) return;
    const current = pending.reduce((state, item) => merge(state, item.patch), confirmed.current);
    view.set(settingsShown({ ...confirmed, current }));
  }
  let loading = false;
  const load = () => {
    if (loading) return;
    loading = true;
    error.set("");
    const started = revision;
    hub.settings()
      .then((v) => {
        if (started === revision && !saving()) {
          const prev = confirmed;
          confirmed = v;
          try {
            refresh();
          } catch (e) {
            confirmed = prev;
            throw e;
          }
        }
      })
      .catch((e) => {
        if (started === revision && !saving()) error.set(String((e as { message?: unknown })?.message ?? e));
      })
      .finally(() => {
        loading = false;
      });
  };
  /** Whether it was saved. What a control was editing must stay in it until this says so. */
  async function save(patch: Record<string, unknown>): Promise<boolean> {
    revision++;
    error.set("");
    toast.dismiss();
    saving.update((n) => n + 1);
    const item = { patch };
    pending.push(item);
    refresh();
    try {
      const request = writes.then(() => hub.settings(patch));
      writes = request.then(() => {}, () => {});
      confirmed = await request;
      return true;
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
      toast.show(error(), "danger");
      return false;
    } finally {
      pending.splice(pending.indexOf(item), 1);
      refresh();
      saving.update((n) => n - 1);
      if (!saving() && !error()) {
        toast.show(L("Saved", "已保存"));
      }
    }
  }
  // the command being added in 常用指令 (kept here: the settings page may be laid out again while typing)
  /** The command editor: `editing` is undefined when closed, "" for a new command, else the name being edited. */
  const commandDraft = { name: signal(""), text: signal(""), editing: signal<string | undefined>(undefined), note: signal("") };
  /** The section the wide settings page shows (its sidebar picks it). */
  const tab = signal<SettingsTab>("notify");
  /** The MCP server editor: `editing` as for commands. */
  const mcpDraft = { editing: signal<string | undefined>(undefined), name: signal(""), type: signal<"stdio" | "http">("stdio"), command: signal(""), env: signal(""), url: signal(""), headers: signal(""), note: signal("") };
  /** The team's shared keys (names only: values never come back to the app) and the key editor. */
  const secrets = signal<{ name: string; updated: string }[] | null>(null);
  const loadSecrets = async () => {
    const r = await hub.api("GET", "/api/secrets");
    if (r.ok && Array.isArray(r.data.secrets)) secrets.set(r.data.secrets as { name: string; updated: string }[]);
  };
  const putSecret = async (name: string, value: string | null) => {
    saving.update((n) => n + 1);
    const r = await hub.api("PUT", "/api/secrets", { name, value });
    saving.update((n) => n - 1);
    if (r.ok && Array.isArray(r.data.secrets)) { secrets.set(r.data.secrets as { name: string; updated: string }[]); toast.show(L("Saved", "已保存")); return true; }
    error.set(String(r.data.error ?? L(`Couldn’t save the key (${r.status})`, `密钥保存失败（${r.status}）`)));
    return false;
  };
  /** Every online machine as the hub reports it. */
  const hosts = () => hub.status()?.hosts ?? [];
  /** Every online machine's AI accounts as it last reported them (state, cooldown, which one is in use). */
  const hostAccounts = () => hosts().flatMap((h) => (h.accounts ?? []).map((a) => ({ ...a, host: h.host })));
  /** Whether any online machine reports a CLI, in its capabilities or its accounts. */
  const hostHasCli = (cli: string) => hosts().some((h) => (h.caps ?? []).includes(`cli:${cli}`) || (h.accounts ?? []).some((a) => a.cli === cli));
  const secretDraft = { editing: signal<string | undefined>(undefined), name: signal(""), value: signal(""), note: signal("") };
  /** Remote MCP servers signed in once for every machine (the Worker keeps and renews the tokens; none come here). */
  const oauth = signal<{ name: string; signed_in: boolean; expires_at?: number; renewable: boolean }[] | null>(null);
  const oauthBusy = signal("");
  const loadOAuth = async () => {
    const r = await hub.api("GET", "/api/mcp-oauth");
    if (r.ok && Array.isArray(r.data.servers)) oauth.set(r.data.servers as never);
  };
  const signIn = async (name: string) => {
    const mine = ++signInSeq;
    oauthBusy.set(name);
    const r = await hub.api("POST", "/api/mcp-oauth/start", { name });
    if (!alive || mine !== signInSeq) return;
    oauthBusy.set("");
    if (!r.ok || typeof r.data.url !== "string") return error.set(String(r.data.error ?? L(`Couldn’t start signing in (${r.status})`, `无法开始登录（${r.status}）`)));
    if (!(await openUrl(r.data.url).catch(() => ({ opened: false }))).opened) {
      if (!alive || mine !== signInSeq) return;
      return error.set(L("Could not open the sign-in page", "无法打开登录页面"));
    }
    if (!alive || mine !== signInSeq) return;
    toast.show(L("Finish signing in in the browser, then come back", "在浏览器里完成登录后回到这里"));
    // the browser finishes it with the Worker: look until it shows up (up to the sign-in link's 10 minutes)
    for (let i = 0; i < 200; i++) {
      await new Promise((ok) => setTimeout(ok, 3000));
      if (!alive || mine !== signInSeq) return;
      await loadOAuth();
      if (!alive || mine !== signInSeq) return;
      if ((oauth() ?? []).some((o) => o.name === name && o.signed_in)) return;
    }
  };
  const signOut = async (name: string) => {
    const r = await hub.api("DELETE", `/api/mcp-oauth?name=${encodeURIComponent(name)}`);
    if (r.ok && Array.isArray(r.data.servers)) { oauth.set(r.data.servers as never); toast.show(L("Signed out", "已退出登录")); }
  };
  const quotaBusy = signal(false);
  const refreshQuota = async () => {
    if (quotaBusy()) return;
    quotaBusy.set(true);
    error.set("");
    const r = await hub.api("POST", "/api/fleet/quota").catch(() => null);
    if (!r?.ok) {
      quotaBusy.set(false);
      error.set(String(r?.data?.error ?? L(`Couldn’t refresh quota (${r?.status || "offline"})`, `无法刷新额度（${r?.status || "离线"}）`)));
      return;
    }
    if (Array.isArray(r.data?.results)) {
      quotaBusy.set(false);
      toast.show(L("Quota updated", "额度已更新"));
      return;
    }
    toast.show(L("Refreshing remaining quota…", "正在刷新剩余额度…"));
    setTimeout(() => quotaBusy.set(false), 3000);
  };
  /** Unsaved edits kept across settings tab switches. */
  const drafts = {
    hostPriority: signal<Record<string, number>>({}),
    hostTags: signal<Record<string, string>>({}),
    discordSignature: signal<string | undefined>(undefined),
    discordKeywords: signal<string | undefined>(undefined),
    slackSignature: signal<string | undefined>(undefined),
    githubRepo: signal(""),
    fallback: { editor: signal<{ role: FallbackRole; index: number } | null>(null), cli: signal<string>("claude"), model: signal(""), note: signal("") },
  };
  return { view, error, toast, saving, load, save, commandDraft, mcpDraft, tab, secrets, loadSecrets, putSecret, hosts, hostAccounts, hostHasCli, secretDraft, oauth, oauthBusy, loadOAuth, signIn, signOut, quotaBusy, refreshQuota, drafts };
}
export type Settings = ReturnType<typeof createSettings>;

/** Send a field's draft. It leaves the field only once it was saved, and only if nothing was typed meanwhile. */
export async function saveDraft(draft: Signal<string | undefined>, send: (value: string) => Promise<boolean>) {
  const sent = untracked(draft);
  if (sent !== undefined && (await send(sent)) && untracked(draft) === sent) draft.set(undefined);
}
/** The same for a table of drafts, one per machine. */
export function dropSaved<T>(draft: Signal<Record<string, T>>, sent: Record<string, T>) {
  draft.update((d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => !(k in sent) || v !== sent[k])));
}
/** One machine's draft changed. Put back to the saved value it is no edit any more, so it must not hide a later change made elsewhere. */
export function setDraft<T>(draft: Signal<Record<string, T>>, key: string, value: T, saved: T) {
  draft.update((d) => { const { [key]: _, ...rest } = d; return value === saved ? rest : { ...rest, [key]: value }; });
}

/** The sections of the wide settings page, in its sidebar's order. */
export const SETTINGS_TABS = () => [
  ["notify", L("Notifications", "通知"), "bell"],
  ["members", L("Members", "成员"), "chat"],
  ["routines", L("Routines", "例行任务"), "play"],
  ["parallel", L("Parallelism", "并行"), "layers"],
  ["commands", L("Commands", "常用指令"), "terminal"],
  ["mcp", "MCP", "components"],
  ["claude", L("AI accounts", "AI 账号"), "lock"],
  ["models", L("Models & fallback", "模型与回退"), "sliders"],
  ["slack", "Slack", "reply"],
  ["discord", "Discord", "chat"],
  ["terminal", L("Terminal", "终端"), "terminal"],
  ["github", "GitHub", "github"],
  ["storage", L("Storage", "存储"), "photos"],
  ["version", L("Version", "版本"), "github"],
  ["rules", L("Rules & memory", "规则与记忆"), "scroll"],
  ["account", L("Account", "账号与连接"), "lock"],
] as const;
export type SettingsTab = ReturnType<typeof SETTINGS_TABS>[number][0];

/** Each section's icon tile color, as the system's Settings colors its sections. */
export const TAB_TILE: Record<SettingsTab | "general", TileColor> = {
  notify: "red", members: "purple", routines: "orange", parallel: "teal", commands: "gray", mcp: "indigo",
  claude: "clay", models: "indigo", slack: "blue", discord: "indigo", terminal: "gray", github: "gray", storage: "pink", version: "green", rules: "brown", account: "blue", general: "blue",
};

/** The sidebar's groups of sections (the account sits above them, as the connection card). */
export const SETTINGS_GROUPS: SettingsTab[][] = [["notify"], ["members", "routines", "parallel"], ["commands", "mcp", "claude", "models", "slack", "discord", "github"], ["terminal", "storage", "version", "rules"]];

/** Words that find a section in the settings search besides its name (what is on its page), in both languages. */
export const TAB_WORDS: Record<SettingsTab, string> = {
  notify: "push quiet hours alerts 推送 免打扰 提醒",
  members: "agents model autonomy roles cli 角色 模型 自主",
  routines: "schedule cron timer 定时 计划",
  parallel: "machines priority tags concurrency hosts android ios 机器 优先级 标签 并发",
  commands: "slash prompts 指令 斜杠",
  mcp: "servers tools keys secrets oauth 服务 工具 密钥",
  claude: "token api key subscription account codex opencode devin antigravity agy 令牌 订阅 账号",
  models: "fallback chain order model chat brain planner judge execution claude codex agy antigravity opencode devin 回退 顺序 模型 聊天助手 执行 规划 裁判",
  slack: "messages reply mentions dm token workspace 消息 回复 提及 私信 令牌 工作区",
  github: "pull requests pr repos repositories merge squash 仓库 合并 评审 项目",
  discord: "community server bot channels forum digest questions 社区 服务器 机器人 频道 论坛 汇总 问题",
  terminal: "terminal font size family monospace shell 终端 字体 字号 大小",
  storage: "images media retention 图片 保留 媒体",
  version: "update upgrade machines code 更新 升级 代码",
  rules: "memory preferences decisions 记忆 偏好 决策",
  account: "sign out logout server connection language ip allow privacy hide show email 退出 登录 服务器 连接 语言 白名单 隐私 隐藏 显示 邮箱",
};

/** The settings sections whose name or contents match the sidebar's search. */
export const matchTabs = (q: string): Set<SettingsTab> => {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return new Set(SETTINGS_TABS().filter(([k, label]) => {
    const hay = `${label} ${k} ${TAB_WORDS[k]}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }).map((t) => t[0]));
};

/** What the notification settings show and change, for both layouts. */
export function notifyModel(push: Push, view: () => SettingsView | null, save: (patch: Record<string, unknown>) => void) {
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();
  const prefs = () => notifyPrefsOf(view(), tz);
  const setPrefs = (change: Partial<NotifyPrefs>) => save(notifyPatch({ ...prefs(), ...change }));
  const state = () => {
    const i = push.info();
    if (!i) return systemNotifications() ? L("System notifications aren’t available here (open the hub’s web page in a phone browser to get push)", "这个环境还不能发系统通知（可以在手机浏览器打开 hub 的网页接收推送）") : L("Web push isn’t supported here (open the hub’s web page in a phone browser)", "这个环境不支持网页推送（请用手机浏览器打开 hub 的网页）");
    if (push.needsHomeScreen()) return L("On iPhone, add Noop to the Home Screen first", "iPhone 需要先把 Noop 添加到主屏幕");
    if (!i.supported) return L("This browser doesn’t support web push", "这个浏览器不支持网页推送");
    if (i.permission === "denied") return systemNotifications() ? L("Blocked by the system", "通知被系统拦截了") : L("Blocked by the browser", "通知被浏览器拦截了");
    return i.subscribed ? L("On", "已开启") : L("Off", "未开启");
  };
  /** The short form for a row's value. */
  const short = () => {
    const i = push.info();
    if (!i || !i.supported || push.needsHomeScreen()) return L("Unavailable", "不可用");
    if (i.permission === "denied") return L("Blocked", "已拦截");
    return i.subscribed ? L("On", "已开启") : L("Off", "未开启");
  };
  return { prefs, setPrefs, state, short };
}

/** The pages the phone's settings index pushes: the wide page's tabs, plus 通用 (appearance and language). */
export type PhoneSection = SettingsTab | "general";
