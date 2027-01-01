import { Scroll, Text, View } from "nsh";
import type { InputStyle, JSX, ViewStyle } from "nsh";
import { Dialog, Input } from "nsh/base";
import { L } from "../i18n";
import { dialogLayer } from "../layers";
import { alpha, colors, controlFont, corner, fieldFocus, font, IconButton, isDark, leading, touch } from "./index";
import { EDGE_FADE, fadeBottom, fadeTop } from "./chrome";

/**
 * The settings editors' dialog (keys, MCP servers, commands): one frame for all of them. A floating card with a soft
 * drop instead of a hard edge, the title (and what it edits, `subtitle`) in the header without a rule under it, and
 * the footer's actions: a destructive one (`danger`) on the leading side, as quiet text, Cancel and the main action
 * on the trailing side.
 */
export function FormDialog(props: {
  testID: string;
  open: boolean;
  title: string;
  subtitle?: string;
  /** The subtitle is an identifier (a key's name): monospace. */
  mono?: boolean;
  width?: number;
  onClose: () => void;
  footer: JSX.Element;
  /** The body scrolls when it outgrows the window (the MCP server form). */
  scroll?: boolean;
  children: JSX.Element;
}) {
  dialogLayer(() => props.open, () => props.onClose(), true);
  const body = <View style={{ gap: 18, paddingHorizontal: 24, paddingTop: 18, paddingBottom: 4 }}>{props.children}</View>;
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      animation="fade"
      onOpenChange={({ open }) => !open && props.onClose()}
      backdropClass="bg-scrim"
      style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16, pointerEvents: "box-none" }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: props.width ?? 460,
          maxHeight: "100%",
          borderRadius: corner.dialog,
          borderCurve: "continuous",
          borderWidth: 0.5,
          borderColor: alpha(colors.text, isDark() ? 0.14 : 0.08),
          backgroundColor: colors.surface,
          boxShadow: isDark() ? "0 24px 56px -12px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.3)" : "0 24px 56px -16px rgba(0,0,0,0.22), 0 2px 8px rgba(0,0,0,0.06)",
          overflow: "hidden",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, paddingLeft: 24, paddingRight: 14, paddingTop: 18 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4, paddingTop: 2 }}>
            <Text style={{ fontSize: font.lg, lineHeight: leading.lg, fontWeight: "600", color: colors.text }}>{props.title}</Text>
            <If when={props.subtitle}>
              <Text testID={`${props.testID}-subtitle`} style={{ fontSize: props.mono ? 12.5 : font.xs + 1, lineHeight: leading.xs + 2, color: colors.muted, numberOfLines: 2, ...(props.mono ? { fontFamily: "monospace" } : {}) }}>{props.subtitle}</Text>
            </If>
          </View>
          <IconButton icon="close" size="sm" label={L("Close", "关闭")} shortcut="Esc" onPress={props.onClose} />
        </View>
        <If when={props.scroll} else={body}>
          {/* The body fades out under the title and over the actions, which no hairline parts from it. */}
          <View style={{ flexShrink: 1, minHeight: 0, maskImage: fadeTop() }}>
            <Scroll style={{ flexShrink: 1, maskImage: fadeBottom() }}><View style={{ paddingBottom: EDGE_FADE }}>{body}</View></Scroll>
          </View>
        </If>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 24, paddingTop: 22, paddingBottom: 20 }}>{props.footer}</View>
      </View>
    </Dialog>
  );
}

/** A form field's label: quieter than the dialog's title, so the fields read as one group under it. */
export function FieldLabel(props: { label: string }) {
  return <Text style={{ fontSize: font.xs + 1, lineHeight: leading.xs, fontWeight: "500", color: colors.muted }}>{props.label}</Text>;
}

/** A field's hint under it. */
export function FieldHint(props: { text: string }) {
  return <Text style={{ fontSize: font.xs, lineHeight: leading.xs + 1, color: colors.faint }}>{props.text}</Text>;
}

/**
 * The look every text field of a form shares (`Field`, a multi-line field): the field fill and hairline, a firmer edge
 * under the pointer, and on focus a stronger edge (`fieldFocus`) with no ring around it.
 */
export const fieldLook = (): InputStyle => ({
  paddingHorizontal: 12,
  borderRadius: corner.field,
  borderCurve: "continuous",
  borderWidth: 1,
  borderColor: colors.fieldBorder,
  backgroundColor: colors.field,
  color: colors.text,
  transitionProperty: "border-color, outline-color",
  transitionDuration: 120,
});
export const fieldHover = (): ViewStyle => ({ borderColor: alpha(colors.text, 0.24) });

export function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  masked?: boolean;
  testID?: string;
  hint?: string;
  autoFocus?: boolean;
  keyboardType?: "email-address" | "number-pad" | "url";
  autoComplete?: "email" | "one-time-code" | "url";
  maxLength?: number;
  big?: boolean;
}) {
  return (
    <View style={{ gap: 6 }}>
      <FieldLabel label={props.label} />
      <Input
        testID={props.testID}
        value={props.value}
        masked={props.masked}
        autoFocus={props.autoFocus}
        keyboardType={props.keyboardType}
        autoComplete={props.autoComplete ?? "off"}
        maxLength={props.maxLength}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={props.placeholder}
        class="placeholder:text-faint"
        submitBehavior="submit"
        onSubmit={() => props.onSubmit?.()}
        onChange={({ value }) => props.onChange(value)}
        hoverStyle={fieldHover()}
        focusStyle={fieldFocus()}
        style={{
          ...fieldLook(),
          height: props.big ? 56 : touch ? 44 : 36,
          fontSize: controlFont,
          ...(props.big ? { fontSize: 26, letterSpacing: 10, textAlign: "center", fontVariant: ["tabular-nums"] } : {}),
        }}
      />
      <If when={props.hint}>
        <FieldHint text={props.hint!} />
      </If>
    </View>
  );
}
