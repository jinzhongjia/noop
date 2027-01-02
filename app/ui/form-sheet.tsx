import type { JSX } from "nsh";
import { effect, keyboardFrame, platform, safeAreaInsets, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton, Dialog } from "nsh/base";
import { glassSuccessInk, liquidGlassButton, sheetWash } from "./glass";
import { Icon } from "./icons";
import { Spinner } from "./feedback";
import { alpha, colors, isDark } from "./theme";
import { duration } from "./tokens";

/** iPhone and iPad: a form or a confirmation is a `FormSheet` there, and the app's own centered card elsewhere. */
export const usesFormSheet = platform.os === "ios";

/** What a form does, at the end of its sheet's bar. */
export type FormSheetAction = {
  /** One short word ("Merge"): the sheet's title says the rest. */
  label: string;
  /** Green, as the button that opened the sheet: a merge, an approval. Else the app's own primary fill. */
  tone?: "success";
  disabled?: boolean;
  /** Under way: not pressable again. */
  loading?: boolean;
  onPress: () => void;
  testID?: string;
};

/**
 * iOS: a form or a confirmation as the system's own sheet. The bar holds close, the title and the filled action, so it
 * stays in reach with the keyboard up; the fields scroll under it. The sheet rests at half height (`full`: at full
 * height), is dragged to full height or down to close, and goes to full height by itself once the keyboard is up.
 * At half height it is the system's Liquid Glass (iOS 26), at full height opaque.
 */
export function FormSheet(props: {
  testID?: string;
  open: boolean;
  title: string;
  action: FormSheetAction;
  /** The close button's accessible name, in the app's language. */
  closeLabel: string;
  closeTestID?: string;
  /** Why the action did not go through. It stays under the bar, where neither the keyboard nor scrolling hides it. */
  note?: string;
  noteTestID?: string;
  /** Opens at full height: an editor, whose first field often takes the focus, so the keyboard comes up with the sheet. */
  full?: boolean;
  onClose: () => void;
  children: JSX.Element;
}) {
  const rest = () => (props.full ? "large" as const : "medium" as const);
  const detent = signal<"medium" | "large">(untracked(rest));
  // The keyboard of the page behind may still be on its way down as the sheet opens: only one raised from the sheet counts.
  let clear = false;
  effect(() => {
    if (!props.open) {
      clear = false;
      detent.set(rest());
      return;
    }
    if (keyboardFrame().height <= 0) clear = true;
    else if (clear) detent.set("large");
  });
  return (
    <Dialog
      open={props.open}
      presentation="formSheet"
      detents={["medium", "large"]}
      detent={detent()}
      onDetentChange={(e) => detent.set(e.detent === "large" ? "large" : "medium")}
      grabber
      accessibilityLabel={props.title}
      onOpenChange={({ open }) => !open && props.onClose()}
      style={{ flex: 1, ...sheetWash(detent() === "large"), transitionProperty: "background-color", transitionDuration: duration.settle }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 10 }}>
        {/* equal sides keep the title in the middle of the sheet */}
        <View style={{ flex: 1, minWidth: SIDE, alignItems: "flex-start" }}>
          <BaseButton testID={props.closeTestID} accessibilityLabel={props.closeLabel} onPress={() => props.onClose()} class="active:opacity-60"
            style={{ width: BAR, height: BAR, alignItems: "center", justifyContent: "center", ...liquidGlassButton("secondary") }}>
            <Icon name="close" size={20} tint={colors.text} />
          </BaseButton>
        </View>
        <Text role="header" style={{ flexShrink: 1, fontSize: 17, lineHeight: 22, fontWeight: "600", textAlign: "center", color: colors.text, numberOfLines: 1 }}>{props.title}</Text>
        <View style={{ flex: 1, minWidth: SIDE, alignItems: "flex-end" }}>
          <SheetAction action={props.action} />
        </View>
      </View>
      <If when={props.note}>
        <Text testID={props.noteTestID} style={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8, fontSize: 14, lineHeight: 20, color: colors.danger }}>{props.note}</Text>
      </If>
      <SheetBody testID={props.testID}>{props.children}</SheetBody>
    </Dialog>
  );
}

/** The bar's buttons, as tall as iOS 26 draws them. */
const BAR = 44;
/** Room for the action on both sides of the title, which keeps it centered; a long title is cut short instead. */
const SIDE = 88;

/**
 * The bar's filled button, as iOS 26's prominent one. Ours, because `ios.headerRightItems` has no fill or tint, and UIKit
 * puts a second, grey glass around a view in `headerRight`.
 */
function SheetAction(props: { action: FormSheetAction }) {
  const idle = () => !!props.action.disabled || !!props.action.loading;
  const green = () => props.action.tone === "success";
  // under way it keeps its color; with nothing to do yet it is grey, as the system's
  const off = () => !!props.action.disabled && !props.action.loading;
  const ink = () => off() ? colors.faint : green() ? glassSuccessInk() : colors.onAccent;
  return (
    <BaseButton testID={props.action.testID} accessibilityLabel={props.action.label} disabled={idle()} onPress={() => props.action.onPress()} class="active:opacity-80"
      style={{
        minWidth: 72, height: BAR, paddingHorizontal: 18, flexDirection: "row", alignItems: "center", justifyContent: "center",
        ...(off() ? { borderRadius: 999, borderWidth: 0, backgroundColor: alpha(colors.text, isDark() ? 0.1 : 0.06) } : liquidGlassButton(green() ? "success" : "primary", idle())),
      }}>
      <If when={props.action.loading} else={<Text style={{ fontSize: 17, lineHeight: 22, fontWeight: "600", color: ink(), numberOfLines: 1 }}>{props.action.label}</Text>}>
        <Spinner size={18} tint={ink()} />
      </If>
    </BaseButton>
  );
}

/** A component inside the dialog, so its insets are the sheet's. */
function SheetBody(props: { testID?: string; children: JSX.Element }) {
  const insets = safeAreaInsets();
  // The fields end above the keyboard, so the last one scrolls into sight. NSH makes this room itself, but not for a field
  // focused as the sheet opens: the keyboard is up before the sheet is laid out. In a wide window (iPad, and an
  // iPhone on its side) it is left to NSH: an iPad's sheet does not stand on the window's bottom edge.
  const keyboard = () => (windowSize().width < 600 ? keyboardFrame().height : 0);
  return (
    <Scroll testID={props.testID && `${props.testID}-scroll`} keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" style={{ flex: 1, marginBottom: keyboard() }}>
      <View testID={props.testID} style={{ gap: 20, paddingHorizontal: 16, paddingTop: 8, paddingBottom: (keyboard() > 0 ? 0 : insets().bottom) + 20 }}>
        {props.children}
      </View>
    </Scroll>
  );
}
