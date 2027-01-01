/**
 * Images and videos full size, as Quick Look shows them on a Mac: one viewer for the whole app (`openMedia`, drawn by
 * `MediaViewer` at its root), whether the picture is a message's attachment, in the composer, or in the Markdown of a
 * pull request or a report.
 */
import type { JSX, ScrollRef, VideoRef, ViewRef, ViewStyle } from "nsh";
import { cleanup, Clipboard, createAnimatedValue, effect, Image, keymap, openUrl, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, Video, View, windowSize } from "nsh";
import { Carousel, CarouselContent, CarouselItem, CarouselNext, CarouselPrevious, ContextMenu, Dialog } from "nsh/base";
import { FileDialog, isAvailable as hasWindow } from "nsh/desktop";
import fs from "fs/promises";
import { attachmentName } from "../files";
import { L } from "../i18n";
import { dialogLayer, showAlert } from "../layers";
import { Icon, type IconName } from "./icons";
import { menuBox, menuEnter, MenuPanel, MenuRow } from "./menu";
import { alpha } from "./theme";
import { touch } from "./tokens";
import { Tooltip } from "./tooltip";

/** One page of the viewer. */
export type MediaItem = {
  src: string;
  /** A video, which the URL alone may not tell (GitHub's attachments carry no extension). */
  video?: boolean;
  /** The file name to save it under (default: the one in the URL). */
  name?: string;
  /** Where a video goes on from, in seconds. */
  at?: number;
};
type Box = { x: number; y: number; width: number; height: number };

const viewing = signal<{ items: MediaItem[]; start: number; from?: Box } | null>(null);
const closeMedia = () => viewing.set(null);
/** The viewer is on screen: what plays under it stops. */
export const viewerOpen = () => !!viewing();

/** Opens the viewer on `items[start]`, growing out of the thumbnail `from`. */
export async function openMedia(items: MediaItem[], start = 0, from?: ViewRef) {
  if (!items.length) return;
  let box: Box | undefined;
  if (from && !reduceMotion()) {
    // the opening waits for no answer: a thumbnail that is gone meanwhile just fades in
    let timer: ReturnType<typeof setTimeout> | undefined;
    const m = await Promise.race([from.measure().catch(() => null), new Promise<null>((done) => { timer = setTimeout(() => done(null), 100); })]);
    clearTimeout(timer);
    if (m && m.bounds.size.width > 0 && m.bounds.size.height > 0) box = { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height };
  }
  viewing.set({ items, start: Math.min(Math.max(0, start), items.length - 1), from: box });
}

/** The desktops that have a save dialog. */
const saves = hasWindow && (platform.os === "macos" || platform.os === "windows" || platform.os === "linux");
/** Android's clipboard holds text only. */
const copies = platform.os !== "android";
/** Without a save dialog the browser saves it: `https:` only, the one web scheme nsh.json lets the app open. */
const opens = (src: string) => !saves && /^https:/i.test(src);

/** Says that copying or saving failed: the menu it was asked from has closed, so nothing else would show it. */
const failed = (title: string) => void showAlert({ title, actions: [{ id: "ok", label: L("OK", "好"), role: "cancel" }] });

async function load(src: string): Promise<Response> {
  const r = await fetch(src);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

/** Puts an image (by URL) on the system clipboard as an image, not as its link. */
async function copyImage(src: string): Promise<boolean> {
  try {
    const r = await load(src);
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const type = r.headers.get("content-type")?.split(";")[0] || "image/png";
    await Clipboard.writeImage(`data:${type};base64,${btoa(bin)}`);
    return true;
  } catch {
    failed(L("Couldn’t copy the image", "图片复制失败"));
    return false;
  }
}

/** The extension of a media type: "image/jpeg" is "jpg", "video/quicktime" is "mov". */
const extension = (type: string | null | undefined, video?: boolean) => {
  const sub = type?.match(/^(?:image|video)\/([\w-]+)/)?.[1];
  return !sub ? (video ? "mp4" : "png") : sub === "jpeg" ? "jpg" : sub === "quicktime" ? "mov" : sub;
};

/**
 * Saves an image or a video where the user picks in the system's save dialog. When the dialog or the write fails, it
 * opens the link instead, which the browser or the default app downloads.
 */
async function saveMedia({ src, name, video }: MediaItem): Promise<void> {
  try {
    let fileName = name ?? attachmentName(src);
    let r: Response | undefined;
    // a message just sent still shows its `blob:` previews, and GitHub's attachments are bare ids: no file name in either
    if (!/\.\w+$/.test(fileName)) {
      r = await load(src);
      fileName = `${video ? "video" : "image"}.${extension(r.headers.get("content-type"), video)}`;
    }
    const path = await FileDialog.saveFile({ fileName });
    if (!path) return;
    r ??= await load(src);
    await fs.writeFile(path, new Uint8Array(await r.arrayBuffer()));
  } catch {
    const opened = await openUrl(src).then((o) => o.opened, () => false);
    if (!opened) failed(video ? L("Couldn’t save the video", "视频保存失败") : L("Couldn’t save the image", "图片保存失败"));
  }
}

/**
 * The menu of an image or a video (`children`), wherever the app shows one. A right click, or a long press on touch:
 * copy the image itself, save it (desktops), else open it in the browser. `onZoom` adds the row that opens the viewer.
 * With no row to show there is no menu.
 */
export function MediaMenu(props: MediaItem & { onZoom?: () => void; children: JSX.Element }) {
  const copy = () => copies && !props.video;
  return (
    <ContextMenu disabled={!copy() && !saves && !opens(props.src) && !props.onZoom} margin={8} popupStyle={menuBox()} popupStartingStyle={menuEnter()} trigger={props.children}>
      <MenuPanel>
        <If when={copy()}>
          <MenuRow testID="copy-image" icon="copy" label={L("Copy", "复制")} onSelect={() => void copyImage(props.src)} />
        </If>
        <If when={saves}>
          <MenuRow testID="save-image" icon="download" label={L("Save as…", "另存为…")} onSelect={() => void saveMedia({ src: props.src, name: props.name, video: props.video })} />
        </If>
        <If when={opens(props.src)}>
          <MenuRow testID="open-image" icon="globe" label={L("Open in browser", "在浏览器中打开")} onSelect={() => void openUrl(props.src).catch(() => {})} />
        </If>
        <If when={props.onZoom}>
          <MenuRow testID="zoom-image" icon="zoom-in" label={L("Zoom", "查看大图")} onSelect={() => props.onZoom?.()} />
        </If>
      </MenuPanel>
    </ContextMenu>
  );
}

const phone = platform.os === "ios" || platform.os === "android";
/** The viewer's inset over the scrim on desktops. */
const INSET = 24;

/**
 * The viewer's Dialog, once at the app's root. Phones show it like the system photo viewer: full screen on black, no
 * inset, border or shadow. Desktops keep it inset over the scrim.
 */
export function MediaViewer() {
  dialogLayer(() => !!viewing(), closeMedia);
  return (
    <Dialog
      open={!!viewing()}
      animation="fade"
      onOpenChange={({ open }) => !open && closeMedia()}
      {...(phone
        ? { backdropStyle: { backgroundColor: "#000000" } as ViewStyle, style: { flex: 1, padding: 0, borderWidth: 0, borderRadius: 0, boxShadow: "none", backgroundColor: "#000000" } as ViewStyle }
        : { backdropClass: "bg-scrim", style: { flex: 1, padding: INSET, pointerEvents: "box-none" } as ViewStyle })}
    >
      {/* laid out afresh at each opening: a pager kept from an earlier, smaller window sat off-center */}
      <If when={viewing()}>{(v) => <Pager items={v().items} start={v().start} from={v().from} />}</If>
    </Dialog>
  );
}

/** The zoom: up to 4x, the desktop buttons step by 1.5x. */
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.5;

/** A round button on the picture; `tip` is its tooltip. */
function RoundButton(props: { testID: string; icon: IconName; label: string; shortcut?: string; disabled?: boolean; onPress: () => void }) {
  const d = touch ? 40 : 32;
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      tooltip={touch ? undefined : <Tooltip label={props.label} shortcut={props.shortcut} />}
      disabled={props.disabled}
      onPress={props.onPress}
      hoverStyle={props.disabled ? undefined : { backgroundColor: alpha("#000000", 0.7) }}
      style={{
        width: d, height: d, borderRadius: d / 2, alignItems: "center", justifyContent: "center",
        // no blur behind it: macOS tints one with a light material, and the white icon would go pale on a light picture
        backgroundColor: alpha("#000000", 0.55), opacity: props.disabled ? 0.4 : 1, cursor: props.disabled ? "default" : "pointer",
      }}
    >
      <Icon name={props.icon} size={16} tint="#ffffff" />
    </View>
  );
}

/**
 * The pages, in a loop (NSH's `Carousel`; not on Android, see `loops`): swipe, the arrow keys or the side buttons
 * (desktop only) move on, past the last back to the first; a press on an image, the close button, Escape or the Space bar
 * closes it. An image zooms (a zoomable `Scroll`): a pinch on touch screens and trackpads, Control + wheel on macOS, the
 * zoom buttons and Cmd/Ctrl with + and - on desktops; zoomed in, a swipe pans it, a press zooms back out, and leaving the
 * page resets it. A video plays with the system's controls, mounted only while it is the page on screen.
 */
function Pager(props: { items: MediaItem[]; start: number; from?: Box }) {
  const { items, from } = untracked(() => ({ items: props.items, from: props.from }));
  const first = untracked(() => props.start);
  const index = signal(first);
  const item = () => items[index()] ?? items[0];
  const many = items.length > 1;
  // NSH's looping Carousel opens blank on Android: the slides are placed for a scroll offset of 0 while the
  // content rests on the first slide's middle-period offset, until a swipe moves it. Page without the loop there.
  const loops = many && platform.os !== "android";
  // per page: the zoom scroll view, its scale, and the page's size (the zoomed content's unzoomed size)
  const zooms: (ScrollRef | undefined)[] = [];
  const scales = items.map(() => signal(1));
  const page = signal({ width: 0, height: 0 });
  const zoomed = () => (scales[index()]?.() ?? 1) > 1.01;
  const atMax = () => (scales[index()]?.() ?? 1) >= ZOOM_MAX - 0.01;
  // a page left behind starts unzoomed when it comes back
  let shownAt = first;
  effect(() => {
    const at = index();
    if (at !== shownAt && untracked(() => scales[shownAt]?.() ?? 1) !== 1) {
      zooms[shownAt]?.zoomTo({ scale: 1, animated: false });
      scales[shownAt]?.set(1);
    }
    shownAt = at;
  });
  const zoomBy = (step: number) => {
    const at = index();
    zooms[at]?.zoomTo({ scale: Math.min(ZOOM_MAX, Math.max(1, (scales[at]?.() ?? 1) * step)) });
  };

  // Quick Look's opening: the first page grows out of the thumbnail that was pressed, on the UI thread.
  const enter = createAnimatedValue(from ? 0 : 1);
  if (from) enter.timing(1, { duration: 240, easing: "easeOut" });
  const grow = (): ViewStyle => {
    if (!from) return {};
    const w = untracked(windowSize);
    const pad = phone ? 0 : INSET * 2;
    // the image is fitted into the page: its thumbnail has the same proportions
    const fitted = Math.min(w.width - pad, (w.height - pad) * (from.width / from.height));
    const range = (a: number, b: number) => enter.interpolate({ inputRange: [0, 1], outputRange: [a, b] });
    return {
      translate: [range(from.x + from.width / 2 - w.width / 2, 0), range(from.y + from.height / 2 - w.height / 2, 0)],
      scale: range(Math.max(0.02, from.width / Math.max(1, fitted)), 1),
    };
  };

  const broken = signal<Set<string>>(new Set());
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(copyTimer));
  const copy = async () => {
    if (!copies || item().video || !(await copyImage(item().src))) return;
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(false), 1500);
  };
  const save = () => { if (saves) void saveMedia(item()); };
  // the Carousel's own arrow keys stop once a press on a button takes the focus from it
  const turn = (by: number) => {
    const at = index() + by;
    if (many) index.set(loops ? (at + items.length) % items.length : Math.min(items.length - 1, Math.max(0, at)));
  };
  if (!touch) {
    keymap.bind({ left: () => turn(-1), right: () => turn(1), "mod+c": () => void copy(), "mod+s": save, "mod+=": () => zoomBy(ZOOM_STEP), "mod+-": () => zoomBy(1 / ZOOM_STEP), space: closeMedia }, { when: "always" });
  }

  const side = (left: boolean): ViewStyle => ({
    position: "absolute", top: "50%", marginTop: -20, [left ? "left" : "right"]: 8, width: 40, height: 40, borderRadius: 20,
    alignItems: "center", justifyContent: "center", backgroundColor: alpha("#000000", 0.55), cursor: "pointer",
  });
  const inset = (edge: "top" | "right") => 8 + (phone ? safeArea()[edge] : 0);
  return (
    <Carousel testID="image-viewer" index={index()} looping={loops} onChange={({ index: i }) => index.set(i)} accessibilityLabel={L("Images", "图片")} style={{ flex: 1 }}>
      <CarouselContent style={{ flex: 1 }}>
        <Each of={items}>
          {(m, i) => (
            <CarouselItem
              accessibilityLabel={`${i() + 1} / ${items.length}`}
              onLayout={({ bounds }) => { if (i() === 0) page.set({ width: bounds.size.width, height: bounds.size.height }); }}
              style={{ width: "100%", height: "100%" }}
            >
              <View style={{ flex: 1, ...(untracked(i) === first ? grow() : {}) }}>
                <If
                  when={!m().video}
                  // a player only for the page on screen: one plays, none waits hidden
                  else={<If when={index() === i()}><ViewerVideo item={m()} /></If>}
                >
                  <Scroll
                    ref={(r: ScrollRef) => { zooms[i()] = r; }}
                    testID={`image-zoom-${i()}`}
                    minimumZoomScale={1}
                    maximumZoomScale={ZOOM_MAX}
                    centerContent
                    scrollEventThrottle={50}
                    onScroll={(e) => scales[i()]?.set(e.zoomScale)}
                    scrollbar={false}
                    style={{ flex: 1 }}
                  >
                    <MediaMenu src={m().src} name={m().name}>
                      <View
                        accessibilityLabel={L("Close image", "关闭大图")}
                        // zoomed in, a press zooms back out; at full view it closes
                        onPress={() => ((scales[i()]?.() ?? 1) > 1.01 ? zooms[i()]?.zoomTo({ scale: 1 }) : closeMedia())}
                        style={{ width: page().width || "100%", height: page().height || "100%", alignItems: "center", justifyContent: "center", cursor: "zoom-out" }}
                      >
                        <If when={!broken().has(m().src)} else={<Text testID="media-broken" style={{ fontSize: 14, color: "#ffffff", paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: alpha("#000000", 0.6) }}>{L("This image can’t be shown", "这张图片无法显示")}</Text>}>
                          <Image src={m().src} onError={() => broken.set(new Set(untracked(broken)).add(m().src))} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                        </If>
                      </View>
                    </MediaMenu>
                  </Scroll>
                </If>
              </View>
            </CarouselItem>
          )}
        </Each>
      </CarouselContent>
      <View testID="media-actions" style={{ position: "absolute", top: inset("top"), right: inset("right"), flexDirection: "row-reverse", gap: 6 }}>
        {/* first, though it shows last: a Dialog gives the focus to its first control, which the Space bar presses */}
        <RoundButton testID="media-close" icon="close" label={L("Close", "关闭")} shortcut="Esc" onPress={closeMedia} />
        <If when={saves}>
          <RoundButton testID="media-save" icon="download" label={L("Save as…", "另存为…")} shortcut={keymap.label("mod+s")} onPress={save} />
        </If>
        <If when={opens(item().src)}>
          <RoundButton testID="media-open" icon="globe" label={L("Open in browser", "在浏览器中打开")} onPress={() => void openUrl(item().src).catch(() => {})} />
        </If>
        <If when={copies && !item().video}>
          <RoundButton testID="media-copy" icon={copied() ? "check" : "copy"} label={copied() ? L("Copied", "已复制") : L("Copy", "复制")} shortcut={keymap.label("mod+c")} onPress={() => void copy()} />
        </If>
      </View>
      {/* phones page by swipe: the side arrows only cover the image there */}
      <If when={many && !touch}>
        <CarouselPrevious testID="image-prev" accessibilityLabel={L("Previous image", "上一张")} style={side(true)}><Icon name="back" size={18} tint="#ffffff" /></CarouselPrevious>
        <CarouselNext testID="image-next" accessibilityLabel={L("Next image", "下一张")} style={side(false)}><Icon name="chevron" size={18} tint="#ffffff" /></CarouselNext>
      </If>
      {/* desktops: a mouse has no pinch (only macOS zooms on Control + wheel), so zoom buttons; phones pinch */}
      <If when={!touch && !item().video}>
        <View style={{ position: "absolute", bottom: 8, right: 8, flexDirection: "row", gap: 6 }}>
          <RoundButton testID="image-zoom-out" icon="zoom-out" label={L("Zoom out", "缩小")} shortcut={keymap.label("mod+-")} disabled={!zoomed()} onPress={() => zoomBy(1 / ZOOM_STEP)} />
          <RoundButton testID="image-zoom-in" icon="zoom-in" label={L("Zoom in", "放大")} shortcut={keymap.label("mod+=")} disabled={atMax()} onPress={() => zoomBy(ZOOM_STEP)} />
        </View>
      </If>
      <If when={many}>
        {/* at the top: a video's controls are along the bottom */}
        <View style={{ position: "absolute", top: inset("top") + (touch ? 8 : 4), alignSelf: "center", paddingHorizontal: 10, height: 24, borderRadius: 12, justifyContent: "center", backgroundColor: alpha("#000000", 0.55) }}>
          <Text style={{ fontSize: 12, color: "#ffffff", fontVariant: ["tabular-nums"] }}>{`${index() + 1} / ${items.length}`}</Text>
        </View>
      </If>
    </Carousel>
  );
}

/** A video's page: it goes on from where it played in the text. */
function ViewerVideo(props: { item: MediaItem }) {
  let video: VideoRef | undefined;
  return (
    <Video
      ref={(r: VideoRef) => { video = r; }}
      testID="video-player"
      src={props.item.src}
      controls
      onLoad={() => { if (props.item.at) video?.seek(props.item.at); }}
      style={{ width: "100%", height: "100%", objectFit: "contain", backgroundColor: "#000000" }}
    />
  );
}
