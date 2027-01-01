import type { JSX, TextStyle } from "nsh";
import type { ElementNode } from "@openuidev/lang-core";
import type { createRendererRuntime } from "@openuidev/lang-core/runtime";
import { alpha, chart, colors, tints, type BadgeVariant, type ButtonVariant } from "../ui";

export type Props = Record<string, any>;
export type Get = () => unknown;
export type RendererView = ReturnType<ReturnType<typeof createRendererRuntime>["render"]>["view"];

/** A field the card would send: its label, its form (none: the card's page), its value now and its check. */
export type FieldEntry = { label: string; form?: string; get: () => unknown; check: () => string | null; touch: () => void };

export type Ctx = {
  view: () => RendererView;
  /** The Form a view is in. */
  form?: string;
  /** No presses that send: answered, sending, or a card shown where nothing can be sent (a reply's preview). */
  locked: () => boolean;
  /** Answered: the card is a record of the reply, its fields read-only until the owner changes the answer. */
  frozen: () => boolean;
  fields: Map<string, FieldEntry>;
  /** Per-tree counter for positional keys of unnamed input fields. */
  seq?: number;
  send: (message: string, scope?: { form?: string; notes?: string[]; fields?: boolean }) => void;
  markdown: (text: string) => JSX.Element;
};

export const MONO = "monospace";
export const TONE: Record<string, () => string> = { info: () => colors.info, success: () => colors.up, warning: () => colors.warn, danger: () => colors.danger, neutral: () => colors.muted };
export const TINT: Record<string, () => string> = { info: () => tints.info, success: () => tints.up, warning: () => tints.warn, danger: () => tints.danger, neutral: () => alpha(colors.text, 0.05) };
export const BADGE: Record<string, BadgeVariant> = { neutral: "neutral", info: "info", success: "up", warning: "warn", danger: "danger" };
export const SERIES = () => [chart.s1, chart.s2, chart.s3, chart.s4, chart.s5];
export const str = (v: unknown) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
export const propsOf = (n: Get): Props => ((n() as ElementNode)?.props ?? {}) as Props;
export const optValue = (o: unknown) => (typeof o === "string" ? o : str((o as Props)?.value));
export const optLabel = (o: unknown) => (typeof o === "string" ? o : str((o as Props)?.label ?? (o as Props)?.value));
export const quiet: TextStyle = { fontSize: 13, lineHeight: 19, color: colors.muted };
export const label = (): TextStyle => ({ fontSize: 13, lineHeight: 18, fontWeight: "500", color: colors.muted });

/** The host a link really goes to: shown beside any label so a friendly label cannot hide where a tap leads. */
export const hostOf = (url: string): string => { try { return /^https:\/\//i.test(url) ? new URL(url).host : ""; } catch { return ""; } };

export const fmt = (v: number) => (Math.abs(v) >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : `${+v.toFixed(2)}`);

export const STATUS_GLYPH: Record<string, [string, () => string]> = {
  done: ["✓", () => colors.up], current: ["●", () => colors.accent], blocked: ["✕", () => colors.danger], skipped: ["–", () => colors.faint], todo: ["○", () => colors.faint],
};
export const RISK: Record<string, BadgeVariant> = { low: "up", medium: "warn", high: "danger" };
export const VARIANT: Record<string, ButtonVariant> = { primary: "primary", secondary: "secondary", danger: "danger", ghost: "ghost" };
