import { platform, token } from "nsh";
import type { ViewStyle } from "nsh";
import { isAvailable as hasWindow } from "nsh/desktop";
import { alpha, colors, isDark } from "./theme";

/**
 * Masks for a scroll's edge where no hairline parts it from what is beside it: its content fades out over that edge
 * rather than being cut off at it. A view takes one mask; a scroll that fades at both ends takes the top one on a view
 * around it.
 */
/** One fade length everywhere, kept short so a screen has few blurred bands. */
export const EDGE_FADE = 12;
export const fadeTop = () => `linear-gradient(transparent, black ${EDGE_FADE}px)`;
export const fadeBottom = () => `linear-gradient(to top, transparent, black ${EDGE_FADE}px)`;
/** Shared edge for controls and grouped settings surfaces. */
export const surfaceEdge = () => colors.line;
/** The desktops whose window has a system material behind it (`nsh.json` `window.backdrop`): macOS's sidebar material,
 * Windows 11's Acrylic. */
export const windowMaterial = hasWindow && (platform.os === "macos" || platform.os === "windows");
/** How far the wide layout's floating sidebar sits from the window's edges. */
export const sidebarInset = 8;
/**
 * A desktop window (macOS, Windows, Linux): the sidebar and a floating chat card on the window's base, with the compact
 * header row, the same layout on all three. macOS draws the base as its sidebar material and the card as Liquid Glass;
 * Windows and Linux draw both as solid fills.
 */
export const desktopChrome = hasWindow && (platform.os === "macos" || platform.os === "windows" || platform.os === "linux");

/**
 * The chat as a floating pane on the window's glass (macOS, wide): inset from the window's top, right and bottom
 * edges (and its left with the sidebar folded) as far as the sidebar's header is from the top, with corners nested in the window's. Its fill is
 * none: the card is a pane of clear Liquid Glass, so the window's material (the desktop blurred through it) shows
 * through as it does under the sidebar; a faint hairline rim marks its edge.
 */
export const paneGlass = (): ViewStyle => {
  const glass = platform.os === "macos";
  // Without glass the card needs a firmer rim to read as raised over the window's base; its shadow stays a faint
  // contact line, as a wide dark drop shadow reads as a heavy smudge around the card.
  const rim = alpha(colors.text, glass ? (isDark() ? 0.07 : 0.04) : (isDark() ? 0.12 : 0.08));
  return {
    marginTop: sidebarInset, marginRight: sidebarInset, marginBottom: sidebarInset,
    borderRadius: 12, borderTopLeftRadius: 12, borderBottomLeftRadius: 12, borderTopRightRadius: 12, borderBottomRightRadius: 12,
    borderWidth: 1, borderLeftWidth: 1, borderColor: rim, borderLeftColor: rim,
    // Windows draws no glass: the card lies on the window's tint (over its Acrylic), so it adds only a thin layer of the
    // app's background, enough to set it apart while the pane reads as see-through as the sidebar.
    // Linux has no material: the card is the app's background on the window's sidebar color.
    ...(glass ? { backgroundColor: "transparent", glassEffect: "clear" }
      : windowMaterial ? { backgroundColor: alpha(colors.background, isDark() ? 0.25 : 0.3) }
      : { backgroundColor: colors.background }),
    // No shadow under a see-through card: it would show through the card as a smudge.
    boxShadow: glass || windowMaterial ? undefined : isDark()
      ? "0 1px 3px rgba(0, 0, 0, 0.2)"
      : "0 1px 3px rgba(0, 0, 0, 0.05)",
  };
};
/** The report reader's width when it first opens. */
export const READER_WIDTH = 760;

/** Links use a quiet, underlined accent shared by the app's themes. */
export const linkColor = () => token("link");
