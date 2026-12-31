/**
 * Cross-platform Liquid Glass & Nex-grade specular edge system.
 *
 * Calibrated for crisp optical refraction (like X's iOS 26 clear Liquid Glass pills and Nex's macOS 26 specular panes):
 * - Floating pills & circular buttons on iOS 26+ / macOS 26+ use `clear interactive` with `backgroundColor: "transparent"`
 *   and a subtle `glassTintColor` (never an opaque wash over `"regular"`, which turns glass into milky grey plastic).
 * - Desktop content panes use directional top/bottom specular edge highlights (`paneGlassEdge`) and a two-line
 *   `sidebarBevel` divider instead of flat grey borders.
 * - Earlier macOS/iOS, Android, Windows 11 Acrylic and Linux degrade cleanly while staying 100% legible.
 */
import type { ViewStyle } from "nsh";
import { platform } from "nsh";
import { alpha, colors, isDark } from "./theme";

export const isMac = platform.os === "macos";
export const isIos = platform.os === "ios";
export const isWindows = platform.os === "windows";
export const isLiquidMac = isMac && Number.parseInt(platform.version, 10) >= 26;
export const isLiquidIos = isIos && Number.parseFloat(platform.version) >= 26;
export const hasLiquidGlass = isLiquidMac || isLiquidIos;
/**
 * The glass of a neutral pill, which carries text. With Reduce Transparency on, macOS draws `"clear"` as an opaque dark
 * grey, in light mode too, which leaves dark text on grey; `"regular"` turns into a plain light or dark fill there.
 */
const pillGlass = isLiquidMac ? "regular" : "clear";
export const noBackdropBlur =
  platform.os === "linux" || (platform.os === "android" && Number(platform.version) < 31);
/**
 * How this system draws the surfaces that float over a conversation: Liquid Glass, a blur, or a plain fill where neither is
 * drawn. A parameter of theirs, so a headless test, whose system has no version, can check each one.
 */
export type FloatingMaterial = "liquid" | "blur" | "opaque";
const floatingMaterial: FloatingMaterial = hasLiquidGlass ? "liquid" : noBackdropBlur ? "opaque" : "blur";

/**
 * X-style crystal-clear Liquid Glass pill or circular floating button.
 * Keeps `backgroundColor: "transparent"` on iOS/macOS 26+ so the native optical lensing and Fresnel rim shine cleanly,
 * using `glassTintColor` to preserve crisp foreground contrast over busy dark or light content.
 */
export function clearGlassPill(opts: {
  radius?: number;
  interactive?: boolean;
  /** Semantic tint: neutral obsidian/white, accent blue (e.g. unread messages), or status color. */
  tone?: "neutral" | "accent" | "danger" | "warn";
} = {}, material = floatingMaterial): ViewStyle {
  const r = opts.radius ?? 999;
  const interactive = opts.interactive ?? true;
  const tone = opts.tone ?? "neutral";
  const dark = isDark();

  if (material === "liquid") {
    if (tone === "accent" || tone === "danger") {
      // The color is the glass's own tint. A fill of it over the glass reads as a flat, solid button.
      return {
        borderRadius: r,
        borderCurve: "circular",
        borderWidth: 0,
        backgroundColor: "transparent",
        boxShadow: "none",
        glassEffect: interactive ? "regular interactive" : "regular",
        glassTintColor:
          tone === "accent"
            ? dark ? "rgba(10, 132, 255, 0.72)" : "rgba(0, 122, 255, 0.78)"
            : dark ? "rgba(218, 54, 51, 0.72)" : "rgba(207, 34, 46, 0.78)",
      };
    }
    const glassTintColor =
      tone === "warn"
        ? dark ? "rgba(210, 153, 34, 0.28)" : "rgba(154, 103, 0, 0.18)"
        : dark ? "rgba(8, 10, 14, 0.42)" : "rgba(255, 255, 255, 0.28)";
    return {
      borderRadius: r,
      borderCurve: "circular",
      borderWidth: 0,
      backgroundColor: "transparent",
      boxShadow: "none",
      glassEffect: interactive ? (`${pillGlass} interactive` as const) : pillGlass,
      glassTintColor,
    };
  }

  if (material === "opaque") {
    const bg =
      tone === "accent" ? (dark ? "#0a84ff" : "#007aff") // its label is white, which the theme's own fill is close to in dark
        : tone === "danger" ? colors.danger
          : colors.popover;
    return {
      borderRadius: r,
      borderCurve: "circular",
      borderWidth: 1,
      borderColor: tone === "neutral" ? colors.border : "transparent",
      backgroundColor: bg,
      boxShadow: dark
        ? "0 2px 10px rgba(0,0,0,0.45)"
        : "0 2px 10px rgba(0,0,0,0.10)",
    };
  }

  // Earlier macOS/iOS, Web, Android 12+, Windows inline bars: frosted optical fallback with crisp specular rim
  const fallbackBg =
    tone === "accent"
      ? dark ? "rgba(10, 132, 255, 0.72)" : "rgba(0, 122, 255, 0.78)"
      : tone === "danger"
        ? alpha(colors.danger, dark ? 0.72 : 0.78)
        : dark ? "rgba(14, 17, 23, 0.72)" : "rgba(255, 255, 255, 0.78)";
  const rim = dark
    ? "inset 0 1px 0 rgba(255,255,255,0.22), inset 0 -0.5px 0 rgba(255,255,255,0.10), 0 4px 18px rgba(0,0,0,0.36)"
    : "inset 0 1px 0 rgba(255,255,255,0.92), 0 0 0 0.5px rgba(0,0,0,0.10), 0 4px 16px rgba(0,0,0,0.08)";
  return {
    borderRadius: r,
    borderCurve: "circular",
    borderWidth: 0,
    backgroundColor: fallbackBg,
    backdropFilter: "blur(24px) saturate(1.7)",
    boxShadow: rim,
  };
}

/**
 * Frosted Liquid Glass for the floating message composer: `"regular"` glass, whose own blur keeps the messages behind from
 * being read, with a tint that is a little firmer while typing. Nothing is filled over the glass: a fill of the theme's
 * color hides the material and leaves a flat grey slab (`tests/glass.test.tsx` holds this).
 */
export function clearComposerGlass(cornerRadius: number, active = false, material = floatingMaterial): ViewStyle {
  const dark = isDark();
  if (material === "liquid") {
    return {
      borderRadius: cornerRadius,
      borderCurve: "circular",
      borderWidth: 0,
      backgroundColor: "transparent",
      // A hairline, without which the capsule has no edge on a white page.
      boxShadow: dark ? "0 0 0 0.5px rgba(255,255,255,0.12)" : "0 0 0 0.5px rgba(15,23,42,0.12), 0 4px 16px rgba(15,23,42,0.08)",
      glassEffect: "regular",
      glassTintColor: active
        ? (dark ? "rgba(14, 18, 24, 0.64)" : "rgba(255, 255, 255, 0.50)")
        : (dark ? "rgba(14, 18, 24, 0.58)" : "rgba(255, 255, 255, 0.32)"),
    };
  }
  if (material === "opaque") {
    return {
      borderRadius: cornerRadius,
      borderCurve: "circular",
      borderWidth: 1,
      borderColor: active ? alpha(colors.accent, 0.55) : colors.border,
      backgroundColor: colors.field,
      boxShadow: dark ? "0 4px 16px rgba(0,0,0,0.32)" : "0 4px 16px rgba(0,0,0,0.06)",
    };
  }
  return {
    borderRadius: cornerRadius,
    borderCurve: "circular",
    borderWidth: 1,
    borderColor: active ? alpha(colors.accent, 0.45) : alpha(colors.text, dark ? 0.14 : 0.10),
    backgroundColor: active
      ? (dark ? "rgba(20, 24, 32, 0.68)" : "rgba(255, 255, 255, 0.72)")
      : (dark ? "rgba(18, 22, 29, 0.52)" : "rgba(255, 255, 255, 0.56)"),
    backdropFilter: "blur(24px) saturate(1.6)",
    boxShadow: dark
      ? "inset 0 1px 0 rgba(255,255,255,0.12), 0 6px 24px rgba(0,0,0,0.30)"
      : "inset 0 1px 0 rgba(255,255,255,0.9), 0 4px 18px rgba(0,0,0,0.07)",
  };
}

/**
 * Nex-style specular edge for a floating desktop pane: brighter top/bottom specular light catch,
 * subtle side rim, and crisp dark outer hairline instead of a muddy flat border.
 */
export function paneGlassEdge(): string {
  return isDark()
    ? [
        "inset 0 1px 0 rgba(255,255,255,0.10)",
        "inset 0 -1px 0 rgba(255,255,255,0.12)",
        "inset 0 0 0 1px rgba(255,255,255,0.04)",
        "0 0 0 1px rgba(0,0,0,0.45)",
      ].join(", ")
    : [
        "inset 0 1px 0 rgba(255,255,255,0.70)",
        "inset 0 -1px 0 rgba(255,255,255,0.50)",
        "0 0 0 0.5px rgba(0,0,0,0.10)",
        "0 1px 3px rgba(0,0,0,0.04)",
      ].join(", ");
}

/**
 * Nex's two-line bevel between adjacent chrome columns (sidebar | list | detail):
 * one faint specular catch-light paired with one crisp dark hairline.
 */
export function sidebarBevel(): { inner: string; outer: string } {
  return isDark()
    ? { inner: "rgba(255,255,255,0.08)", outer: "rgba(0,0,0,0.50)" }
    : { inner: "rgba(0,0,0,0.08)", outer: "rgba(255,255,255,0.88)" };
}

/**
 * Selected pill/tab treatment (Nex's `selectedGlass`):
 * Real interactive Liquid Glass on macOS 26+ (no opaque fill smothering lensing);
 * specular-lit layered pill elsewhere.
 */
export function selectedGlass(): ViewStyle {
  if (isLiquidMac) {
    return {
      glassEffect: "regular interactive",
      backdropFilter: "blur(24px) saturate(1.6)",
      glassTintColor: isDark() ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.52)",
    };
  }
  return isDark()
    ? {
        backgroundColor: "rgba(255,255,255,0.09)",
        boxShadow: [
          "inset 0 1px 0 rgba(255,255,255,0.16)",
          "inset 0 -1px 0 rgba(255,255,255,0.08)",
          "0 0 0 0.5px rgba(0,0,0,0.38)",
          "0 1px 3px rgba(0,0,0,0.22)",
        ].join(", "),
      }
    : {
        backgroundColor: "#ffffff",
        boxShadow: [
          "inset 0 1px 0 rgba(255,255,255,0.95)",
          "0 0 0 0.5px rgba(0,0,0,0.08)",
          "0 1px 3px rgba(0,0,0,0.06)",
        ].join(", "),
      };
}

/**
 * Nex-style Liquid Glass toast surface (`PanelFrame elevation="toast"`):
 * Clearer frosted Liquid Glass wash with specular top/bottom rim and soft floating shadow — never a heavy opaque grey slab.
 */
export function toastGlassSurface(radius = 12): ViewStyle {
  const dark = isDark();
  if (isLiquidIos) {
    return {
      borderRadius: radius,
      borderCurve: "continuous",
      borderWidth: 0,
      backgroundColor: "transparent",
      boxShadow: "none",
      glassEffect: "clear",
      glassTintColor: dark ? "rgba(12, 16, 22, 0.52)" : "rgba(255, 255, 255, 0.36)",
    };
  }
  if (isLiquidMac) {
    return {
      borderRadius: radius,
      borderCurve: "continuous",
      borderWidth: 0,
      glassEffect: "regular",
      glassTintColor: dark ? "rgba(18, 22, 29, 0.44)" : "rgba(255, 255, 255, 0.42)",
      backdropFilter: "blur(28px) saturate(1.7)",
      backgroundColor: dark ? "rgba(20, 24, 31, 0.52)" : "rgba(255, 255, 255, 0.58)",
      boxShadow: dark
        ? "inset 0 1px 0 rgba(255,255,255,0.14), inset 0 -1px 0 rgba(255,255,255,0.08), 0 0 0 0.5px rgba(0,0,0,0.45), 0 8px 24px rgba(0,0,0,0.34)"
        : "inset 0 1px 0 rgba(255,255,255,0.90), 0 0 0 0.5px rgba(0,0,0,0.10), 0 8px 24px rgba(15,23,42,0.10)",
    };
  }
  if (noBackdropBlur) {
    return {
      borderRadius: radius,
      borderCurve: "continuous",
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.popover,
      boxShadow: dark ? "0 6px 20px rgba(0,0,0,0.42)" : "0 6px 20px rgba(0,0,0,0.12)",
    };
  }
  return {
    borderRadius: radius,
    borderCurve: "continuous",
    borderWidth: 0,
    backdropFilter: "blur(24px) saturate(1.6)",
    backgroundColor: dark ? "rgba(20, 24, 31, 0.80)" : "rgba(255, 255, 255, 0.84)",
    boxShadow: dark
      ? "inset 0 1px 0 rgba(255,255,255,0.12), 0 0 0 0.5px rgba(0,0,0,0.45), 0 8px 24px rgba(0,0,0,0.32)"
      : "inset 0 1px 0 rgba(255,255,255,0.90), 0 0 0 0.5px rgba(0,0,0,0.10), 0 8px 24px rgba(0,0,0,0.10)",
  };
}

/** What a button is for; it decides the color of its glass. */
type GlassButton = "primary" | "success" | "secondary" | "outline" | "ghost" | "danger" | "tinted";

/** The label of the green button (Merge): the color itself over a light tint of it, not white on a solid block. */
export const glassSuccessInk = (): string => (isDark() ? "#5fe3a1" : "#0b7a45");

/**
 * Interactive glass capsule button: native Liquid Glass on macOS and iOS 26+, a frosted capsule elsewhere. Its color is the
 * glass's own tint. Only `primary` has a fill as well: its label is the page's color, which a tint alone may not carry.
 */
export function liquidGlassButton(variant: GlassButton, disabled = false, material = floatingMaterial): ViewStyle {
  const dark = isDark();
  if (material === "liquid") {
    const tint =
      variant === "success"
        ? dark ? "rgba(52, 211, 138, 0.26)" : "rgba(24, 168, 102, 0.20)"
        : variant === "primary"
          ? dark ? "rgba(230, 237, 243, 0.88)" : "rgba(24, 26, 31, 0.88)"
          : variant === "danger"
            ? dark ? "rgba(218, 54, 51, 0.34)" : "rgba(207, 34, 46, 0.24)"
            : variant === "tinted"
              ? dark ? "rgba(10, 132, 255, 0.26)" : "rgba(0, 122, 255, 0.16)"
              : dark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.56)";
    return {
      borderRadius: 999,
      borderCurve: "circular",
      borderWidth: 0,
      backgroundColor: variant === "primary" ? (dark ? "rgba(230, 237, 243, 0.84)" : "rgba(24, 26, 31, 0.82)") : "transparent",
      boxShadow: "none",
      glassEffect: disabled ? "regular" : "regular interactive",
      glassTintColor: tint,
    };
  }
  const bg =
    variant === "success"
      ? dark ? "rgba(52, 211, 138, 0.20)" : "rgba(24, 168, 102, 0.16)"
      : variant === "primary"
        ? colors.accentFill
        : variant === "danger"
          ? alpha(colors.danger, dark ? 0.22 : 0.14)
          : variant === "tinted"
            ? colors.buttonTinted
            : dark ? "rgba(255, 255, 255, 0.09)" : "rgba(255, 255, 255, 0.82)";
  const rim =
    variant === "primary"
      ? (dark
          ? "inset 0 1px 0 rgba(255,255,255,0.22), 0 2px 10px rgba(0,0,0,0.30)"
          : "inset 0 1px 0 rgba(255,255,255,0.28), 0 2px 10px rgba(15,23,42,0.12)")
      : (dark
          ? "inset 0 1px 0 rgba(255,255,255,0.16), 0 0 0 0.5px rgba(255,255,255,0.08), 0 2px 10px rgba(0,0,0,0.28)"
          : "inset 0 1px 0 rgba(255,255,255,0.95), 0 0 0 0.5px rgba(15,23,42,0.10), 0 2px 10px rgba(15,23,42,0.06)");
  return {
    borderRadius: 999,
    borderCurve: "circular",
    borderWidth: 0,
    backgroundColor: bg,
    ...(material === "opaque" ? {} : { backdropFilter: "blur(20px) saturate(1.6)" }),
    boxShadow: rim,
  };
}
