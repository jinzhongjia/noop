import { effect, locale, untracked } from "nsh";
import { setLocale } from "nsh/i18n";
import { type Lang, lang } from "./i18n";

/** The locale to give the system for the picked language on a device in `device`: null keeps the device's own. */
export const interfaceLocale = (picked: Lang, device: string): "zh-CN" | null => (picked === "zh" && !/^zh\b/i.test(device) ? "zh-CN" : null);

/**
 * Tells the system the interface is Chinese when the device is not. Windows picks the font of each Chinese character by
 * the language: on an English system one word came in two fonts and two weights ("关闭").
 */
export function followLang() {
  const device = String(untracked(locale) ?? "");
  effect(() => setLocale(interfaceLocale(lang(), device)));
}
