import { cleanup, effect, platform, signal, untracked } from "nsh";
import { AlertDialog } from "nsh/base";
import { touch } from "./ui/tokens";

/** The dialogs and system alerts on screen, newest last. Escape is the top one's: the page's own binding (a pending reply, the sidebar) stands back. */
type Layer = {
  /** Closes it where NSH does not (`appCloses`); a system alert has none. */
  close?: () => void;
  appCloses: boolean;
};
export const layers = signal<Layer[]>([]);
/** Puts a layer on top; the result takes it away. */
export function addLayer(layer: Layer) {
  layers.set([...untracked(layers), layer]);
  return () => layers.set(untracked(layers).filter((l) => l !== layer));
}
/**
 * Tells Escape about a `Dialog` or `Sheet`. NSH closes the newest one itself, but not on a hardware keyboard on Android, nor
 * (before NSH 0.11, longbridge/nsh#6374) on Windows while one of its fields has the focus (`fields`): there the app does.
 */
export function dialogLayer(open: () => boolean, close: () => void, fields = false) {
  effect(() => {
    if (!open()) return;
    cleanup(addLayer({ close: () => untracked(close), appCloses: touch || (fields && platform.os === "windows") }));
  });
}
/** `AlertDialog.show`, on top of the layers while it shows. */
export const showAlert: typeof AlertDialog.show = async (options) => {
  const done = addLayer({ appCloses: false });
  try {
    return await AlertDialog.show(options);
  } finally {
    done();
  }
};
