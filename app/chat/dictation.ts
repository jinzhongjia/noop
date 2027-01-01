import { cleanup, locale, platform, signal, untracked, type InputRef, type Signal } from "nsh";
import { Speech, type SpeechSession } from "nsh-extra";
import { L } from "../i18n";

export type DictationState = "off" | "on" | "stopping";

/**
 * Dictation (语音输入): nsh-extra's Speech, which uses the system recognizer in the native apps and
 * the browser's speech recognition on the web. Its words land in the composer where the caret was
 * (or at the end), live as they are heard; nothing is sent. Where it is unavailable, there is no button.
 */
export function createDictation(opts: {
  draft: Signal<string>;
  note: Signal<string | null>;
  composer: () => InputRef | undefined;
  caret: () => { start: number; end: number } | null;
}) {
  const canDictate = signal(false);
  const speech = signal<DictationState>("off");
  let session: SpeechSession | null = null;
  let before = "";
  let after = "";
  let dictated = ""; // the draft as dictation last left it: anything else is the owner typing
  /** The recognizer's language: the device's Chinese, else Mandarin (the team is written to in Chinese). */
  const speechLang = () => {
    const l = String(locale() ?? "");
    return /^zh\b/i.test(l) ? l : "zh-CN";
  };
  const speechError = (e: string) =>
    e === "not-allowed" || e === "service-not-allowed" ? (platform.os === "web" ? L("No microphone permission. Allow the microphone in your browser settings.", "没有麦克风权限，请在浏览器设置里允许使用麦克风") : L("No microphone or speech recognition permission. Allow it in System Settings.", "没有麦克风或语音识别权限，请在系统设置里允许"))
      : e === "no-speech" ? L("Didn’t hear anything", "没有听到声音")
      : e === "audio-capture" ? L("No microphone found", "找不到麦克风")
      : e === "network" ? L("Speech recognition needs a network connection", "语音识别需要联网")
      : e === "language-not-supported" ? L("This device doesn’t support Chinese speech recognition", "这台设备不支持中文语音识别")
      : e === "unavailable" ? L("Voice input isn’t available on this device", "这台设备不能语音输入")
      : L("Voice input failed", "语音输入出错了");
  /** The whole transcript so far (final and still-being-heard words). */
  const heard = (text: string) => {
    if (untracked(speech) === "off") return;
    const words = text.trim();
    // a space between Latin words, none in Chinese
    const gap = /[A-Za-z0-9.,!?;:]$/.test(before) && /^[A-Za-z0-9]/.test(words) ? " " : "";
    const head = before + gap + words;
    dictated = head + after;
    opts.draft.set(dictated);
    opts.composer()?.setSelection(head.length, head.length);
  };
  const ended = (error?: string | null) => {
    if (untracked(speech) === "off") return;
    speech.set("off");
    if (error) opts.note.set(speechError(error));
  };
  function startDictation() {
    const v = opts.draft();
    const c = opts.caret();
    const start = Math.min(c?.start ?? v.length, v.length);
    const end = Math.min(Math.max(c?.end ?? v.length, start), v.length);
    before = v.slice(0, start);
    after = v.slice(end);
    dictated = v;
    opts.note.set(null);
    speech.set("on");
    try {
      const s = Speech.start({ lang: speechLang() });
      session = s;
      s.on("result", (r) => session === s && heard(r.text));
      s.on("end", (e) => {
        if (session !== s) return;
        session = null;
        ended(e.error);
      });
    } catch {
      session = null;
      speech.set("off");
      opts.note.set(L("Couldn’t start voice input", "无法开始语音输入"));
    }
  }
  /** Stop listening: the words still being heard arrive first, unless `drop` (the draft was sent or edited). */
  function stopDictation(drop = false) {
    if (drop) {
      speech.set("off");
      if (session) { const s = session; session = null; s.abort(); }
    } else {
      speech.set("stopping");
      session?.stop();
    }
  }
  /** The mic / stop button: start, stop (keeping the words), and if the recognizer hangs while finishing, a second press ends it. */
  const toggleDictation = () => (speech() === "off" ? startDictation() : stopDictation(speech() === "stopping"));
  void Speech.available()
    .catch(() => false)
    .then((ok) => canDictate.set(ok));
  cleanup(() => {
    if (untracked(speech) !== "off") stopDictation(true);
  });
  return { canDictate, speech, startDictation, stopDictation, toggleDictation, dictatedText: () => dictated };
}
export type Dictation = ReturnType<typeof createDictation>;
