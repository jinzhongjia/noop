// noop chat client: one TSX app for the web (served by the hub), macOS, Linux and phones.
// Design: the NSH gallery's (~/work/nsh/examples/gallery): its theme tokens (theme.json is the
// gallery's), its shared UI layer (nsh-gallery-ui: palette, icons, tooltips, scroll bars), its
// sidebar + toolbar layout; sized up for reading a chat all day (16 pt text, 40 pt controls).
import { cleanup, effect, mount, openUrl, platform, safeArea, signal, Storage, untracked, View } from "nsh";
import { Scrollbar } from "nsh/base";
import { currentWindow, isAvailable as hasWindow } from "nsh/desktop";
import { useNsMetry, useScreenTracking } from "nsmetry";
import { chatScreen, nsmetry } from "./analytics";
import { followLang } from "./interface-locale";
import { L, lang } from "./i18n";
import { colors, scrollbarTheme, size, touch } from "./ui";
import { hostCall, KEYS, loadConfig, pickLang, REAL, systemHeader, type Config, type Prefs, createPrefs } from "./state/prefs";
import { createHub } from "./net/hub-client";
import { Chat } from "./chat/ChatShell";
import { Login } from "./auth/Login";
import { createNotifyState } from "./settings/settings-store";
import { keepMainWindow, setupTray, type TrayChat } from "./tray";
import { setupAppMenu, type MenuChat } from "./app-menu";
import { windowMaterial } from "./ui/chrome";

function Connected(props: {
  config: Config;
  prefs: Prefs;
  openRef: string | null;
  onSwitchHub: (c: Config) => void;
  onExpired: () => void;
  onLogout: () => void;
  onTray: (chat: TrayChat | null) => void;
  onMenu: (chat: MenuChat | null) => void;
}) {
  const hub = createHub(props.config);
  cleanup(hub.dispose);
  const notify = createNotifyState();
  // The service worker answers decisions from notifications with the session.
  hostCall("setSession", { session: props.config.token, origin: props.config.url, lang: lang() });
  // A 401 on any call: the session is gone, back to the login.
  effect(() => {
    if (hub.conn() === "unauthorized") props.onExpired();
  });
  return (
    <Chat
      hub={hub}
      prefs={props.prefs}
      notify={notify}
      onSwitchHub={props.onSwitchHub}
      openRef={props.openRef}
      onConnection={props.onExpired}
      onTray={props.onTray}
      onMenu={props.onMenu}
      onDisconnect={async () => {
        const off = await hostCall<{ endpoint: string | null }>("pushDisable");
        if (off?.endpoint) await hub.api("POST", "/api/push/unsubscribe", { endpoint: off.endpoint });
        await hostCall("setSession", { session: null });
        notify.closeAll();
        notify.setBadge(0);
        await hub.logout();
        props.onLogout();
      }}
    />
  );
}

function App() {
  if (hasWindow) {
    // macOS: the traffic lights in line with the sidebar rows' icons (a row's 10 pt margin and 10 pt padding), shown or
    // folded sidebar alike, so they also sit inside the chat card's corner when it is folded; centred on the header
    // row (26 pt down).
    currentWindow().set({ title: "Noop", titleBar: { style: "hidden", height: size.bar, ...(platform.os === "macos" ? { controlsOffset: { x: 20, y: 19 } } : {}) } });
    // The window's background is the system's material (`nsh.json` `window.backdrop`, which Windows needs when the
    // window is made): macOS's sidebar material and Windows 11's Acrylic, what is behind the window blurred through it
    // (Mica only tints the window with the wallpaper).
    if (windowMaterial) currentWindow().set({ backdrop: platform.os === "windows" ? "popover" : "sidebar" });
    keepMainWindow();
  }
  Scrollbar.setTheme(scrollbarTheme);
  followLang();
  const prefs = createPrefs();
  const trayChat = signal<TrayChat | null>(null);
  setupTray(trayChat);
  const menuChat = signal<MenuChat | null>(null);
  setupAppMenu(menuChat, () => ({
    appearance: prefs.themePref(),
    setAppearance: prefs.setTheme,
    toggleAppearance: prefs.toggleTheme,
    lang: lang(),
    setLang: pickLang,
    open: (url) => void openUrl(url).catch(() => {}),
  }));
  const ready = signal(false);
  const config = signal<Config | null>(null);
  const url = signal("");
  const served = signal(false);
  const email = signal("");
  const notice = signal("");
  let openRef: string | null = null;
  // Analytics: a screen view per page (login, chat, a task...), flushed in batches and when the app goes to the background.
  useNsMetry(nsmetry);
  useScreenTracking(nsmetry, () => (!ready() ? null : config() ? chatScreen() : "/login"));
  loadConfig(prefs).then((r) => {
    openRef = r.ref;
    config.set(r.config);
    url.set(r.config?.url ?? r.suggested);
    served.set(r.served);
    email.set(r.email);
    ready.set(true);
  });
  const switchHub = (c: Config) => {
    // Unmount the old hub first so its socket closes, then mount the new one.
    ready.set(false);
    config.set(null);
    setTimeout(() => {
      url.set(c.url);
      config.set(c);
      ready.set(true);
    }, 0);
  };
  async function forget(message: string) {
    await Storage.removeItem(KEYS.token);
    await Storage.removeItem(REAL.url);
    await Storage.removeItem(REAL.token);
    email.set((await Storage.getItem(KEYS.email)) ?? untracked(email));
    notice.set(message);
    config.set(null);
  }
  return (
    // Windows, signed in: the chat's own tint lies over the window's Acrylic, which an opaque fill here would hide.
    <View style={{ flex: 1, backgroundColor: platform.os === "windows" && windowMaterial && config() ? "transparent" : colors.background, paddingTop: touch && !(systemHeader && config()) ? safeArea().top : 0 }}>
      <If when={ready()}>
        <If
          when={config()}
          else={
            <Login
              url={url()}
              served={served()}
              email={email()}
              notice={notice()}
              onLogin={(c) => {
                notice.set("");
                url.set(c.url);
                config.set(c);
              }}
            />
          }
        >
          {(c) => <Connected config={c()} prefs={prefs} openRef={openRef} onSwitchHub={switchHub} onExpired={() => forget(L("Your session expired. Please sign in again.", "登录已过期，请重新登录"))} onLogout={() => forget("")} onTray={(chat) => trayChat.set(chat)} onMenu={(chat) => menuChat.set(chat)} />}
        </If>
      </If>
    </View>
  );
}

mount(App);
