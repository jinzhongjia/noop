import { cleanup, Overlay, platform, reduceMotion, safeArea, signal, Text, View } from "nsh";
import { Toast, ToastManager, ToastStack, type ToastEntry } from "nsh/base";
import { colors, Icon, IconButton, toastGlassSurface } from "./ui";
import { L } from "./i18n";

/** A phone shows it as a banner under the status bar; a desktop or the web at the bottom right, as Nex's notices do. */
const mobile = platform.os === "ios" || platform.os === "android";

/** What a toast reports. A failure stays long enough to be read, and never looks like a success. */
export type ToastTone = "success" | "danger";
export const TOAST_MS: Record<ToastTone, number> = { success: 2200, danger: 10_000 };

/** One retained result, shared by all settings pages and PR actions. */
export function createSettingsToast() {
  const manager = new ToastManager();
  const entries = signal<ToastEntry[]>([]);
  const expanded = signal(false);
  const tone = signal<ToastTone>("success");
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  const sync = () => entries.set(manager.visible(1));
  function run() {
    sync();
    timer ??= setInterval(() => {
      const result = manager.advance(expanded());
      if (result.changed) sync();
      if (manager.isEmpty()) { clearInterval(timer); timer = undefined; }
    }, 50);
  }
  function dismiss() {
    if (disposed || manager.isEmpty()) return;
    manager.dismissAll();
    run();
  }
  cleanup(() => { disposed = true; clearInterval(timer); manager.dispose(); });
  return {
    entries, expanded, tone, dismiss,
    show(message: string, as: ToastTone = "success") {
      if (disposed) return;
      tone.set(as);
      manager.push("settings-saved", message, { timeout: TOAST_MS[as] });
      run();
    },
  };
}

/** Nex-inspired Liquid Glass toast notification: airy frosted glass with specular rim, semantic icon, and quiet dismiss. */
export function SettingsToast(props: { state: ReturnType<typeof createSettingsToast> }) {
  const failed = () => props.state.tone() === "danger";
  return (
    <Overlay
      style={mobile
        ? { pointerEvents: "box-none", left: 0, right: 0, top: 0, paddingTop: safeArea().top + 8, paddingHorizontal: 14, alignItems: "center" }
        : { pointerEvents: "box-none", right: 0, bottom: 0, padding: 14, alignItems: "flex-end" }}
    >
      <ToastStack
        closeOnEscape={!mobile}
        placement={mobile ? "topCenter" : "bottomRight"}
        style={{ width: mobile ? "100%" : undefined, minWidth: mobile ? undefined : 176, maxWidth: mobile ? 400 : 340 }}
        motion={reduceMotion() ? { duration: 0 } : undefined}
        onExpandedChange={({ expanded }) => props.state.expanded.set(expanded)}
        onCancel={props.state.dismiss}
      >
        <Each of={props.state.entries()} key={(entry) => entry.id}>
          {(entry) => (
            <Toast
              testID="settings-toast"
              transitionStatus={entry().status}
              accessibilityLabel={String(entry().value)}
              swipeDirection={mobile ? "up" : "right"}
              swipeThreshold={mobile ? 24 : 50}
              onDismissRequest={props.state.dismiss}
              class="transition-all duration-200 motion-reduce:transition-none"
              startingClass={reduceMotion() ? "" : mobile ? "opacity-0 -translate-y-3" : "opacity-0 translate-y-2"}
              endingClass={mobile ? "opacity-0 -translate-y-3" : "opacity-0"}
              swipingClass="transition-none"
              style={{
                ...toastGlassSurface(mobile ? 18 : 12),
                flexDirection: "row",
                alignItems: "center",
                gap: 9,
                paddingLeft: 13,
                paddingRight: mobile ? 14 : 8,
                paddingVertical: mobile ? 11 : 7,
              }}
            >
              <View testID={failed() ? "settings-toast-failed" : "settings-toast-ok"}>
                <Icon name={failed() ? "alert-triangle" : "check-circle"} size={15} tint={failed() ? colors.danger : colors.up} />
              </View>
              <Text style={{ flexShrink: 1, minWidth: 0, fontSize: mobile ? 14 : 13, lineHeight: mobile ? 19 : 18, fontWeight: "500", color: colors.text, numberOfLines: failed() ? 4 : 2 }}>
                {String(entry().value)}
              </Text>
              <If when={!mobile}>
                <IconButton icon="close" size="sm" tooltip={false} label={L("Dismiss", "关闭")} onPress={props.state.dismiss} />
              </If>
            </Toast>
          )}
        </Each>
      </ToastStack>
    </Overlay>
  );
}
