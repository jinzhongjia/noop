import { colorScheme, host, platform, setColorScheme, signal, Storage } from "nsh";
import { L, lang, LANG_KEY, systemLang } from "../i18n";
import { normalizeUrl } from "../hub";
import { DEMO_TOKEN, DEMO_URL, isDemo } from "../demo";

export type Config = { url: string; token: string };
/** `token` holds the login session (sent as `Bearer`, and `?token=` on the WebSocket and media URLs). */
export const KEYS = { url: "hub.url", token: "hub.token", email: "hub.email", theme: "hub.theme", seen: "hub.lastSeen", notifyOff: "hub.notifyOff", draft: "hub.draft", channelsOpen: "hub.channelsOpen" };
/** iOS and Android draw the pages' headers (title, back, swipe back); the desktops and the web show the app's. */
export const systemHeader = platform.os === "ios" || platform.os === "android";
export const MONO = "monospace";

export type Page = { origin?: string; theme?: string | null; ref?: string | null };

/** A function of the page's host (host.js on the web: push, badge, ...); null where there is none or it failed. */
export async function hostCall<T>(name: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    if (!host.available()) return null;
    return ((await host.call(name, args ?? {})) ?? null) as T | null;
  } catch {
    return null;
  }
}

/** Where the app was served from on the web (nsh.json `web.host`); nothing elsewhere. */
export async function pageInfo(): Promise<Page> {
  try {
    if (!host.available()) return {};
    return ((await host.call("page")) ?? {}) as Page;
  } catch {
    return {};
  }
}

/** The Worker's IP allow-list (HUB_ALLOW_IPS) turned this device away; `ip` is its address as the Worker saw it. */
export const ipBlocked = (status: number, data: unknown): string | null =>
  status === 403 && (data as { error?: unknown })?.error === "ip_blocked" ? String((data as { ip?: unknown }).ip ?? "?") : null;

export type ThemePref = "system" | "light" | "dark";
/** The appearance the user chose: the system's (the default), or one of its own. */
export function createPrefs() {
  const themePref = signal<ThemePref>("system");
  const revealed = signal(false);
  const setTheme = (pref: ThemePref) => {
    themePref.set(pref);
    setColorScheme(pref);
    if (pref === "system") Storage.removeItem(KEYS.theme);
    else Storage.setItem(KEYS.theme, pref);
  };
  const toggleTheme = () => {
    setTheme(colorScheme() === "dark" ? "light" : "dark");
  };
  const setRevealed = (on: boolean) => { revealed.set(on); void Storage.setItem(PRIVATE_KEY, on ? "1" : "0"); };
  /** `value` as it is while private info is shown, else `****`. */
  const priv = (value: string) => revealed() ? value : MASK;
  /** The server as a title: its host without the scheme, `****` while hidden (the public demo hub stays readable). */
  const hostText = (url: string) => revealed() || isDemo(url) ? url.replace(/^https?:\/\//, "") : MASK;
  return { themePref, revealed, setTheme, toggleTheme, setRevealed, priv, hostText };
}
export type Prefs = ReturnType<typeof createPrefs>;

/** The three appearances, for the segmented controls (Auto first, as the system's own). */
export const THEME_PREFS: ThemePref[] = ["system", "light", "dark"];
export const themeTitle = (pref: ThemePref) => pref === "system" ? L("Auto", "自动") : pref === "light" ? L("Light", "浅色") : L("Dark", "深色");

/**
 * The server address, the sign-in email, account emails and IP addresses show as `****` while private info is hidden, so a
 * screenshot or someone looking over the shoulder does not leak them. One switch on the Account page shows or hides all of
 * them; hidden is the default and the choice is kept on this device.
 */
export const PRIVATE_KEY = "hub.showPrivate";
export const MASK = "****";

export function pickLang(id: string) {
  if (id !== "en" && id !== "zh") return;
  lang.set(id);
  Storage.setItem(LANG_KEY, id);
}

export type Boot = { config: Config | null; suggested: string; served: boolean; email: string; ref: string | null };

export async function loadConfig(prefs: Prefs): Promise<Boot> {
  const page = await pageInfo();
  if (page.theme === "light" || page.theme === "dark") setColorScheme(page.theme);
  else {
    const saved = await Storage.getItem(KEYS.theme);
    if (saved === "light" || saved === "dark") { setColorScheme(saved); prefs.themePref.set(saved); }
  }
  const saved = await Storage.getItem(LANG_KEY);
  lang.set(saved === "en" || saved === "zh" ? saved : systemLang());
  prefs.revealed.set((await Storage.getItem(PRIVATE_KEY)) === "1");
  let url = (await Storage.getItem(KEYS.url)) ?? "";
  const token = (await Storage.getItem(KEYS.token)) ?? "";
  if (!url && page.origin) url = page.origin;
  const suggested = url || page.origin || "";
  const email = (await Storage.getItem(KEYS.email)) ?? "";
  return { config: url && token ? { url: normalizeUrl(url), token } : null, suggested, served: !!page.origin, email, ref: page.ref ?? null };
}

/** Where the real session waits while the owner looks around the demo, so one tap brings it back. */
export const REAL = { url: "hub.real.url", token: "hub.real.token" };
/** Signed in: park the real session and open the on-device demo. In the demo: restore the parked session. */
export async function toggleDemo(cur: Config, switchHub: (c: Config) => void) {
  if (isDemo(cur.url)) {
    const url = await Storage.getItem(REAL.url);
    const token = await Storage.getItem(REAL.token);
    if (!url || !token) return;
    await Storage.removeItem(REAL.url);
    await Storage.removeItem(REAL.token);
    await Storage.setItem(KEYS.url, url);
    await Storage.setItem(KEYS.token, token);
    switchHub({ url, token });
  } else {
    await Storage.setItem(REAL.url, cur.url);
    await Storage.setItem(REAL.token, cur.token);
    await Storage.setItem(KEYS.url, DEMO_URL);
    await Storage.setItem(KEYS.token, DEMO_TOKEN);
    switchHub({ url: DEMO_URL, token: DEMO_TOKEN });
  }
}

export const demoLabel = (cur: Config) => (isDemo(cur.url) ? L("Back to my hub", "回到我的服务器") : L("Switch to demo", "切换到演示"));
