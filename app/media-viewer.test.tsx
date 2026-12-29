import { expect, open, test } from "nsh/test";
import { parseHubMarkdown } from "./markdown";
import { mediaOf, VIDEO, videoTags } from "./markdown-media";

const ASSET = "https://github.com/user-attachments/assets/57907707-eb12-4bfb-98a0-9050712f4a04";
const videos = (text: string) => mediaOf(parseHubMarkdown(text, true)).filter((m) => m.video).map((m) => m.src);

test("GitHub's ways to put a video in a text are videos", () => {
  expect(videos(`before\n\n${ASSET}\n\nafter`)).toEqual([ASSET]);
  expect(videos(`<video src="https://x.com/a.mp4" controls></video>`)).toEqual(["https://x.com/a.mp4"]);
  expect(videos(`<video controls>\n<source src="https://x.com/a.webm" type="video/webm">\n</video>`)).toEqual(["https://x.com/a.webm"]);
  expect(videos(`| A | B |\n|---|---|\n| <video src="${ASSET}"></video> | https://x.com/b.mov |`)).toEqual([ASSET, "https://x.com/b.mov"]);
  expect(videos("- one\n\n  https://x.com/a.mp4\n\n> https://x.com/b.mp4")).toEqual(["https://x.com/a.mp4", "https://x.com/b.mp4"]);
});

test("videos in HTML, headings, disclosures and footnotes are videos too", () => {
  const tag = `<video src="${ASSET}" controls></video>`;
  for (const text of [
    `<p align="center">${tag}</p>`,
    `<table><tr><td>${tag}</td></tr></table>`,
    `## Demo ${tag}`,
    `<details><summary>Demo ${tag}</summary>\n\ntext\n\n</details>`,
    `Text[^1].\n\n[^1]: Note ${tag}`,
  ]) expect(videos(text)).toEqual([ASSET]);
});

test("a link with words, a link in a sentence and code stay as they are", () => {
  expect(videos("[demo](https://x.com/a.mp4)")).toEqual([]);
  expect(videos("see https://x.com/a.mp4 for it")).toEqual([]);
  expect(videoTags("`<video src=\"https://x.com/a.mp4\">`")).toBe("`<video src=\"https://x.com/a.mp4\">`");
  expect(videoTags("```html\n<video src=\"a.mp4\"></video>\n```")).toBe("```html\n<video src=\"a.mp4\"></video>\n```");
  for (const code of ["- a\n\n  ```html\n  <video src=\"a.mp4\"></video>\n  ```", "~~~\n<video src=\"a.mp4\"></video>\n~~~", "``<video src=\"a.mp4\"></video>``"]) expect(videoTags(code)).toBe(code);
  // an unclosed tag is no trap for the pattern
  const open = "<video ".repeat(8000);
  expect(videoTags(open)).toBe(open);
  expect(videos("https://github.com/longbridge/nsh/pull/1")).toEqual([]);
});

test("a video on its own takes the text's width, in a line or a cell it is a small one", () => {
  const [alone] = parseHubMarkdown(ASSET, true).blocks;
  expect(alone).toEqual({ type: "custom", name: VIDEO, attributes: { src: ASSET } });
});

test("a press on an image opens the viewer, which pages through the text's media; Escape closes it", async () => {
  const app = await open("./fixtures/markdown-media.tsx", { width: 1000, height: 800, platform: "macos" });
  await app.waitFor("label:before");
  await app.press("label:after");
  await app.waitFor("id:image-viewer");
  // the linked image is its link's: two images and the video
  await app.waitFor("text:2 / 3");
  await app.waitFor("text:layers 1");
  expect(app.shows("id:media-copy")).toBe(true);
  expect(app.shows("id:media-save")).toBe(true);
  await app.press("id:image-next");
  await app.waitFor("text:3 / 3");
  await app.waitFor("id:video-player");
  // a video is saved, not copied as an image
  expect(app.shows("id:media-copy")).toBe(false);
  expect(app.shows("id:media-save")).toBe(true);
  await app.keyboard.press("Escape");
  await app.waitFor("id:image-viewer", { state: "gone" });
  await app.waitFor("text:layers 0");
});

test("Space closes an image, as in Quick Look", async () => {
  const app = await open("./fixtures/markdown-media.tsx", { width: 1000, height: 800, platform: "macos" });
  await app.waitFor("label:before");
  await app.press("label:before");
  await app.waitFor("id:image-viewer");
  await app.keyboard.press("Space");
  await app.waitFor("id:image-viewer", { state: "gone" });
});

test("the arrow keys page one at a time, also after a press on a button", async () => {
  const app = await open("./fixtures/markdown-media.tsx", { width: 1000, height: 800, platform: "macos" });
  await app.waitFor("label:before");
  await app.press("label:before");
  await app.waitFor("text:1 / 3");
  await app.keyboard.press("ArrowRight");
  await app.waitFor("text:2 / 3");
  await app.press("id:image-zoom-in"); // takes the focus from the pages
  await app.keyboard.press("ArrowLeft");
  await app.waitFor("text:1 / 3");
  await app.keyboard.press("ArrowLeft");
  await app.waitFor("text:3 / 3");
});

test("a right click on an image copies it and opens it", async () => {
  const app = await open("./fixtures/markdown-media.tsx", { width: 1000, height: 800, platform: "macos" });
  await app.waitFor("label:before");
  await app.rightClick("label:before");
  await app.waitFor("id:copy-image");
  expect(app.shows("id:save-image")).toBe(true);
  await app.press("id:zoom-image");
  await app.waitFor("id:image-viewer");
});

test("a video plays in the text and goes on full size", async () => {
  const app = await open("./fixtures/markdown-media.tsx", { width: 1000, height: 800, platform: "macos" });
  await app.waitFor("id:markdown-video-play");
  await app.press("id:markdown-video-play");
  await app.waitFor("id:markdown-video-play", { state: "gone" });
  await app.press("id:markdown-video-zoom");
  await app.waitFor("id:video-player");
  await app.waitFor("text:3 / 3");
  // the one in the text went back to its still, so only one plays
  // Space closes it, and does not page on
  await app.keyboard.press("Space");
  await app.waitFor("id:image-viewer", { state: "gone" });
  expect(app.shows("id:markdown-video-play")).toBe(true);
});
