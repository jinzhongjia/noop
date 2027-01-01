import fs from "fs/promises";
import { AudioPlayer, cleanup, Image, openUrl, signal, Text, Video, View } from "nsh";
import type { ViewRef, ViewStyle } from "nsh";
import { Carousel, CarouselContent, CarouselItem, CarouselNext, CarouselPrevious } from "nsh/base";
import { L } from "../i18n";
import { alpha, colors, hovered, Icon, radius } from "../ui";
import { MediaMenu, openMedia } from "../ui/media-viewer";
import { attachmentName, isDoc, isImage } from "../files";
import {
  ATTACH_MAX_BYTES,
  ATTACH_MAX_COUNT,
  attachProblem,
  filePath,
  imageType,
  insertText,
  isAudio,
  isVideo,
  mediaUrl,
  pasteAsFile,
  textDocName,
  type Attachment,
} from "../hub";
import type { Hub } from "../net/hub-client";
import { DocAttachment, type Docs } from "../docs/DocReader";

export function Media(props: { hub: Hub; path: string; /** Every attachment of its message, to page through when zoomed. */ siblings?: string[]; docs: Docs }) {
  const src = mediaUrl(props.hub.cfg.url, props.hub.cfg.token, props.path);
  const ratio = signal(16 / 10);
  const frame: ViewStyle = { borderRadius: radius.inset, backgroundColor: colors.inset };
  const compact = (props.siblings ?? []).filter((path) => isImage(path) || isVideo(path)).length > 1;
  const tile = { width: 144, height: 108 };
  if (isDoc(props.path)) return <DocAttachment src={src} name={attachmentName(props.path)} docs={props.docs} />;
  if (isAudio(props.path)) return <AudioAttachment src={src} name={attachmentName(props.path)} />;
  // a log, a patch, a pptx: the image decoder can only fail on it, which reads as an expired image
  if (!isImage(props.path) && !isVideo(props.path)) return <FileAttachment src={src} name={attachmentName(props.path)} />;
  // a thumbnail that keeps the timeline readable; press it to see the full image or play the video full size
  const THUMB = 240;
  const size = () => compact ? tile : (ratio() >= 1 ? { width: THUMB, height: THUMB / ratio() } : { width: THUMB * ratio(), height: THUMB });
  // the message's images and videos, which the zoomed view pages through in a loop
  const media = () => (props.siblings ?? [props.path]).filter((p) => isImage(p) || isVideo(p));
  let thumb: ViewRef | undefined;
  const zoom = () => {
    const paths = media();
    void openMedia(paths.map((p) => ({ src: mediaUrl(props.hub.cfg.url, props.hub.cfg.token, p), video: isVideo(p) })), paths.indexOf(props.path), thumb);
  };
  if (isVideo(props.path)) {
    // the first frame as a still with a play badge: a video plays in the zoomed viewer, never at thumbnail size
    return (
      <MediaMenu src={src} name={attachmentName(props.path)} video onZoom={zoom}>
        <View ref={(r: ViewRef) => { thumb = r; }} testID="video-thumb" role="button" accessibilityLabel={L("Play video", "播放视频")} onPress={zoom} style={{ cursor: "pointer" }}>
          <Video
            src={src}
            paused
            muted
            onLoad={({ size }) => size.width && size.height && ratio.set(size.width / size.height)}
            style={{ ...frame, ...size(), objectFit: "cover", backgroundColor: "#000000", pointerEvents: "none" }}
          />
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
            <View style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: alpha("#000000", 0.55) }}>
              <Icon name="play" size={20} tint="#ffffff" />
            </View>
          </View>
        </View>
      </MediaMenu>
    );
  }
  const gone = signal(false); // past the media retention (or otherwise unavailable)
  return (
    <If
      when={!gone()}
      else={
        <View testID="media-gone" style={{ ...frame, ...(compact ? tile : { width: THUMB, height: 72 }), alignItems: "center", justifyContent: "center" }}>
          <Text style={{ fontSize: 13.5, color: colors.faint }}>{L("Image expired", "图片已过期")}</Text>
        </View>
      }
    >
      <MediaMenu src={src} name={attachmentName(props.path)} onZoom={zoom}>
        <View ref={(r: ViewRef) => { thumb = r; }} accessibilityLabel={L("View full size", "查看大图")} onPress={zoom} style={{ cursor: "pointer" }}>
          <Image
            src={src}
            onLoad={({ size }) => size.width && size.height && ratio.set(size.width / size.height)}
            onError={() => gone.set(true)}
            style={{ ...frame, ...size(), objectFit: "cover" }}
          />
        </View>
      </MediaMenu>
    </If>
  );
}

/**
 * An attachment the client cannot show inline (a log, a patch, a pptx, a pdf): a card that opens the authenticated file
 * itself, instead of handing it to the image decoder and reporting the load as an expired image.
 */
export function FileAttachment(props: { src: string; name: string; testID?: string }) {
  return (
    <View
      testID={props.testID ?? "file-attachment"}
      role="button"
      accessibilityLabel={L(`Open ${props.name}`, `打开 ${props.name}`)}
      onPress={() => void openUrl(props.src).catch(() => {})}
      hoverStyle={hovered()}
      style={{
        flexDirection: "row", alignItems: "center", gap: 10, width: 480, maxWidth: "100%", paddingVertical: 8, paddingHorizontal: 10,
        borderRadius: radius.inset, borderCurve: "continuous", cursor: "pointer", backgroundColor: alpha(colors.text, 0.04),
      }}
    >
      <Icon name="document" size={18} tint={colors.muted} />
      <Text style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, fontWeight: "600", color: colors.text, numberOfLines: 2 }}>{props.name}</Text>
      <Icon name="download" size={14} tint={colors.faint} />
    </View>
  );
}

/** "1:05" from seconds; nothing while the length is unknown. */
const playTime = (s: number) => Number.isFinite(s) && s >= 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "";

/**
 * A sound attachment (a wav an agent made, a voice note): played right in the message, with its name, a progress bar
 * and the time, and still downloadable. The player is made at the first press, so a timeline of sounds opens nothing.
 */
export function AudioAttachment(props: { src: string; name: string }) {
  let player: AudioPlayer | null = null;
  let alive = true;
  const state = signal<"idle" | "loading" | "playing" | "paused" | "ended" | "error">("idle");
  const time = signal(0);
  const length = signal(NaN);
  cleanup(() => { alive = false; player?.pause(); });
  const toggle = () => {
    try {
      if (!player) {
        player = new AudioPlayer(props.src);
        player.on("load", ({ duration }) => { if (alive) length.set(duration); });
        player.on("progress", ({ currentTime, duration }) => { if (alive) { time.set(currentTime); length.set(duration); } });
        player.on("end", () => { if (alive) { state.set("ended"); time.set(0); } });
        player.on("error", () => { if (alive) state.set("error"); });
      }
      if (state() === "playing") { player.pause(); state.set("paused"); return; }
      if (state() === "ended") player.seek(0);
      state.set("loading");
      player.play().then(() => { if (alive) state.set("playing"); }, () => { if (alive) state.set("error"); });
    } catch {
      if (alive) state.set("error");
    }
  };
  const playing = () => state() === "playing" || state() === "loading";
  const share = () => (Number.isFinite(length()) && length() > 0 ? Math.min(1, time() / length()) : 0);
  return (
    <View
      testID="audio-attachment"
      style={{
        flexDirection: "row", alignItems: "center", gap: 10, width: 480, maxWidth: "100%", paddingVertical: 8, paddingHorizontal: 10,
        borderRadius: radius.inset, borderCurve: "continuous", backgroundColor: alpha(colors.text, 0.04),
      }}
    >
      <View
        testID="audio-play"
        role="button"
        accessibilityLabel={playing() ? L(`Pause ${props.name}`, `暂停 ${props.name}`) : L(`Play ${props.name}`, `播放 ${props.name}`)}
        onPress={toggle}
        hoverStyle={{ opacity: 0.85 }}
        style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.accentFill, cursor: "pointer" }}
      >
        <Icon name={playing() ? "pause" : "play"} size={14} tint={colors.onAccent} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{props.name}</Text>
          <Text testID="audio-time" style={{ fontSize: 12, color: state() === "error" ? colors.danger : colors.faint, fontVariant: ["tabular-nums"] }}>
            {state() === "error" ? L("Can't play", "无法播放") : [playTime(time()), playTime(length())].filter(Boolean).join(" / ")}
          </Text>
        </View>
        <View style={{ height: 3, borderRadius: 1.5, backgroundColor: alpha(colors.text, 0.1), overflow: "hidden" }}>
          <View style={{ width: `${share() * 100}%`, height: 3, backgroundColor: colors.accent }} />
        </View>
      </View>
      <View
        testID="audio-download"
        role="button"
        accessibilityLabel={L(`Open ${props.name}`, `打开 ${props.name}`)}
        onPress={() => void openUrl(props.src).catch(() => {})}
        style={{ padding: 4, cursor: "pointer" }}
      >
        <Icon name="download" size={14} tint={colors.faint} />
      </View>
    </View>
  );
}

/**
 * A message's attachments on one line: a single one as is; several in NSH's `Carousel`, a row that scrolls (touchpad,
 * swipe) and pages with the side arrows on hover instead of wrapping onto more lines and stretching the timeline.
 */
export function MediaRow(props: { hub: Hub; paths: string[]; gap: number; align?: "flex-start" | "flex-end"; docs: Docs }) {
  // images and videos page in one row; files and reports never join it: each gets its own line, as wide as the column allows
  const media = props.paths.filter((p) => isImage(p) || isVideo(p));
  const files = props.paths.filter((p) => !isImage(p) && !isVideo(p));
  return (
    <View testID="attachments" style={{ gap: props.gap, alignItems: props.align ?? "flex-start", alignSelf: "stretch", minWidth: 0 }}>
      <If when={media.length}><MediaStrip hub={props.hub} paths={media} gap={props.gap} docs={props.docs} /></If>
      <Each of={files}>{(a) => <Media hub={props.hub} path={a()} siblings={props.paths} docs={props.docs} />}</Each>
    </View>
  );
}

export function MediaStrip(props: { hub: Hub; paths: string[]; gap: number; docs: Docs }) {
  if (props.paths.length <= 1) return <Each of={props.paths}>{(a) => <Media hub={props.hub} path={a()} siblings={props.paths} docs={props.docs} />}</Each>;
  const over = signal(false);
  const side = (left: boolean): ViewStyle => ({
    position: "absolute", top: "50%", marginTop: -14, [left ? "left" : "right"]: 6, width: 28, height: 28, borderRadius: 14,
    alignItems: "center", justifyContent: "center", backgroundColor: alpha("#000000", 0.5), cursor: "pointer",
  });
  // as wide as its tiles (144 each), never wider than the column; past that the row scrolls
  const natural = props.paths.length * 144 + (props.paths.length - 1) * props.gap;
  return (
    <Carousel testID="media-row" accessibilityLabel={L("Attachments", "附件")} onMouseEnter={() => over.set(true)} onMouseLeave={() => over.set(false)} style={{ width: natural, maxWidth: "100%", minWidth: 0 }}>
      <CarouselContent style={{ gap: props.gap, alignItems: "flex-start" }}>
        <Each of={props.paths}>
          {(a, i) => (
            <CarouselItem accessibilityLabel={`${i() + 1} / ${props.paths.length}`}>
              <Media hub={props.hub} path={a()} siblings={props.paths} docs={props.docs} />
            </CarouselItem>
          )}
        </Each>
      </CarouselContent>
      <If when={over()}>
        <CarouselPrevious testID="media-row-prev" accessibilityLabel={L("Previous", "上一个")} style={side(true)}><Icon name="back" size={14} tint="#ffffff" /></CarouselPrevious>
        <CarouselNext testID="media-row-next" accessibilityLabel={L("Next", "下一个")} style={side(false)}><Icon name="chevron" size={14} tint="#ffffff" /></CarouselNext>
      </If>
    </Carousel>
  );
}

/** Images attached to a message being written (pasted, dropped, picked); one set per composer. */
export function createAttachments() {
  const list = signal<Attachment[]>([]);
  const note = signal<string | null>(null);
  let seq = 0;
  const revoke = (a: Attachment) => { try { URL.revokeObjectURL(a.preview.replace(/#.*$/, "")); } catch {} };
  function clear() {
    for (const a of list()) revoke(a);
    list.set([]);
  }
  cleanup(clear);
  function attach(file: Blob, name: string, fromPicker = false) {
    // a Markdown or text file goes with the message as a document, like a long paste
    const doc = fromPicker ? null : textDocName(file.type, name);
    if (doc && !imageType(file.type, name)) return attachDoc(file, doc);
    // the photo picker only returns images, but phones often give them no type or extension; the server reads the bytes
    const type = imageType(file.type, name) ?? (fromPicker ? "image/jpeg" : null);
    const problem = attachProblem(type, file.size, list().length);
    if (problem) return note.set(problem);
    note.set(null);
    const typed = file.type === type ? file : new Blob([file], { type: type! });
    const preview = URL.createObjectURL(typed);
    list.update((a) => [...a, { id: `a${++seq}`, name: name || `image-${seq}.png`, type: type!, size: file.size, file: typed, preview }]);
  }
  function unattach(id: string) {
    const a = list().find((x) => x.id === id);
    if (a) revoke(a);
    list.update((l) => l.filter((x) => x.id !== id));
    note.set(null);
  }
  /** Local files (`file:` URLs from a drop or a file manager's copy): read the images among them. */
  async function attachUris(uris: string[]) {
    for (const u of uris) {
      const path = filePath(u);
      const name = path.split(/[\\/]/).pop() ?? "image";
      if (!imageType(undefined, name) && !textDocName(undefined, name)) { note.set(L("Only images and text files can be sent", "只能发送图片和文本文件")); continue; }
      try {
        const bytes = await fs.readFile(path);
        attach(new Blob([bytes as Uint8Array<ArrayBuffer>]), name);
      } catch {
        note.set(L(`Can’t read ${name}`, `读不到 ${name}`));
      }
    }
  }
  /** A long paste, kept as a Markdown file that goes with the message (read in the reader, not dumped into the box). */
  function attachText(text: string) {
    attachDoc(new Blob([text]), `pasted-${seq + 1}.md`);
  }
  /** A Markdown document that goes with the message: a long paste or a pasted/dropped text file. */
  function attachDoc(content: Blob, name: string) {
    if (list().length >= ATTACH_MAX_COUNT) return note.set(attachProblem("text/markdown", 0, list().length));
    const file = new Blob([content], { type: "text/markdown" });
    if (file.size > ATTACH_MAX_BYTES) return note.set(L("Text files must be 10 MB or less", "文本文件不能超过 10 MB"));
    note.set(null);
    ++seq;
    // the name rides on the preview URL so the sent message shows it as a document right away
    list.update((a) => [...a, { id: `a${seq}`, name, type: "text/markdown", size: file.size, file, preview: `${URL.createObjectURL(file)}#${name}` }]);
  }
  /** What a composer does with a paste (it takes pastes as reports): files attach, long text becomes a file, the rest goes in at the caret. */
  function paste(e: { text: string; files: File[]; uris: string[] }, value: string, sel: { start: number; end: number } | null, put: (value: string, at: number) => void) {
    for (const f of e.files) attach(f, f.name);
    if (e.uris.length) void attachUris(e.uris);
    if (!e.text || e.files.length || e.uris.length) return;
    if (pasteAsFile(e.text)) return attachText(e.text);
    const r = insertText(value, e.text, sel);
    put(r.value, r.at);
  }
  return { list, note, attach, unattach, attachUris, attachText, paste, clear };
}
