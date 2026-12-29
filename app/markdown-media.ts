/** The images and videos of a Markdown document. */
import type { TextViewDocument, TextViewInline } from "nsh/base";
import { isVideo } from "./hub";

/** A URL an image loads from: an email's `cid:` or a path in a repository is none. */
export const loadable = (src: string) => /^(https?|data|blob|file):/i.test(src);

/** The name of the document node that is a video; its `src` attribute is the URL. */
export const VIDEO = "noop-video";

/** An uploaded file of GitHub's, which carries no extension. */
const GITHUB_ASSET = /^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/i;

/** Code (a fence, also in a list or a quote; a span), which keeps its text, else a `<video>` element. Bounded, so an unclosed tag costs little. */
const CODE_OR_VIDEO = /(^(?:[ \t>*+-]|\d+[.)])*(`{3,}|~{3,})[\s\S]*?(?:^[ \t>]*\2|$(?![\s\S]))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\3(?!`))|<video\b[^>]{0,2000}?(?:\/>|>(?:(?!<video\b)[\s\S]){0,4000}?<\/video>)/gim;

/**
 * `<video src>` and `<video><source src>` as an image named `VIDEO`, which `withVideos` makes a video: the document
 * parser drops the element. An `<img>`, as HTML is read inside HTML too, where Markdown is not.
 */
export function videoTags(text: string): string {
  if (!/<video\b/i.test(text)) return text;
  return text.replace(CODE_OR_VIDEO, (all: string, code?: string) => {
    if (code) return all;
    const src = all.match(/<(?:video|source)\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^"'\s>]+))/i);
    const url = src?.[1] ?? src?.[2] ?? src?.[3];
    return url ? `<img alt="${VIDEO}" src="${url.replace(/"/g, "%22")}">` : all;
  });
}

type Node = Record<string, unknown> & { type?: string };
/** Where a node keeps its nodes: blocks, inline text, items, rows, cells, footnotes. */
const PARTS = ["blocks", "summary", "content", "children", "items", "head", "rows", "footnotes"];
/** Highlighted code has parts of its own. */
const isCode = (n: Node) => n.type === "code" || n.type === "codeBlock";

/** `inline`: in a line of text or a table cell, where it is a small one. */
const node = (src: string, inline = true) => ({ type: "custom" as const, name: VIDEO, attributes: { src, ...(inline ? { inline: "1" } : {}) } as Record<string, string> });
const blank = (i: TextViewInline) => i.type === "break" || (i.type === "text" && !i.text.trim());

/** The one thing a paragraph or a table cell holds, when it is a video: its element, or a bare link, as GitHub plays it. */
function loneVideo(content: TextViewInline[]): string | null {
  const only = content.filter((i) => !blank(i));
  const one = only.length === 1 ? only[0] : undefined;
  if (one?.type === "image") return isVideoImage(one) ? one.src : null;
  if (one?.type !== "link") return null;
  const words = one.content.map((i) => (i.type === "text" ? i.text : "")).join("");
  // GitHub writes an uploaded image as `![]()` and a video as its bare link
  return words === one.url && (isVideo(one.url) || GITHUB_ASSET.test(one.url)) ? one.url : null;
}
const isVideoImage = (i: { src: string; alt?: string }) => i.alt === VIDEO || isVideo(i.src);

function convert(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(convert);
  if (!value || typeof value !== "object") return value;
  const n = value as Node;
  if (isCode(n)) return n;
  if (n.type === "image") return isVideoImage(n as { src: string; alt?: string }) ? node(String(n.src)) : n;
  // a cell of a table has no type
  if ((n.type === "paragraph" || !n.type) && Array.isArray(n.content)) {
    const src = loneVideo(n.content as TextViewInline[]);
    // on its own it takes the text's width
    if (src) return n.type ? node(src, false) : { ...n, content: [node(src)] };
  }
  const out: Node = { ...n };
  for (const part of PARTS) if (part in n) out[part] = convert(n[part]);
  return out;
}

/** The document with its videos as `VIDEO` nodes. */
export const withVideos = <D extends TextViewDocument>(doc: D): D => convert(doc) as D;

/** Every image and video of a document in reading order, for the viewer to page through. An image in a link is the link's. */
export function mediaOf(doc: TextViewDocument): { src: string; video: boolean }[] {
  const out: { src: string; video: boolean }[] = [];
  const walk = (value: unknown, linked: boolean): void => {
    if (Array.isArray(value)) return value.forEach((v) => walk(v, linked));
    if (!value || typeof value !== "object") return;
    const n = value as Node;
    if (isCode(n)) return;
    if (n.type === "image") {
      if (!linked && loadable(String(n.src))) out.push({ src: String(n.src), video: false });
    } else if (n.type === "custom" && n.name === VIDEO) out.push({ src: String((n.attributes as Record<string, string>).src), video: true });
    else for (const part of PARTS) walk(n[part], linked || n.type === "link");
  };
  walk(doc, false);
  return out;
}
