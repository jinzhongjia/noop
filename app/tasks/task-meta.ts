import { L } from "../i18n";
import { colors, statusColor, type IconName, type IndicatorStatus } from "../ui";
import { showAlert } from "../layers";
import type { Hub } from "../net/hub-client";
import type { Row, TaskInfo } from "../hub";
import type { Stars } from "../state/stars";

/** A page whose head has scrolled out of sight: what its title bar shows in the head's place, and how to bring the head back. */
export type Folded = { title: string; detail: string; reveal: () => void };
/** A task's own actions, carried by the page's bar instead of a band of their own: ending it as done or cancelled, or a note while it ends. */
export type TaskActs = { busy: boolean; finish: () => void; cancel: () => void };
/** How far a page scrolls before its head's title row is under the bar: past a channel's 44 pt mark and name, past a task's state row and title. */
export const CHANNEL_HEAD = 52;
export const TASK_HEAD = 72;
export const AT_TASK_END = 24;
export type TaskRow = Row | { key: string; head: true } | { key: string; section: true } | { key: string; activity: true };

/** A task the dashboard carries, by id. */
export function taskOf(hub: Hub, id: string): { title: string; state?: string } | null {
  const s = hub.status();
  return [...(s?.active ?? []), ...(s?.recent ?? [])].find((t) => t.id === id) ?? null;
}

/** A task's state as a status dot: running blue, waiting yellow, done green, failed red, the rest grey. */
export const TONE: Record<string, IndicatorStatus> = { active: "running", blocked: "waiting", failed: "error", done: "done", cancelled: "idle", inbox: "queued", waiting: "waiting", nohost: "waiting", parked: "waiting" };

/** A task's state: its label, color (its dot's, `TONE`) and mark. */
export const STATE_OF = (): Record<string, [string, string, string]> => ({
  active: [L("In progress", "进行中"), statusColor("running"), "●"], inbox: [L("Queued", "排队中"), statusColor("queued"), "○"], waiting: [L("Waiting on subtasks", "等子任务"), statusColor("waiting"), "○"], nohost: [L("Waiting for a machine", "等机器"), statusColor("waiting"), "○"], parked: [L("Waiting on external result", "等外部结果"), statusColor("waiting"), "○"],
  blocked: [L("Needs your decision", "等你决定"), statusColor("waiting"), "!"], failed: [L("Failed", "失败"), statusColor("error"), "✕"], done: [L("Done", "完成"), statusColor("done"), "✓"], cancelled: [L("Cancelled", "已取消"), statusColor("idle"), "✕"],
});

/** A progress step's icon and color. */
export const STEP_OF = (): Record<string, [IconName, string]> => ({
  chat: ["chat", colors.muted], start: ["play", colors.info], done: ["check", colors.up], fail: ["close", colors.danger],
  decision: ["pause", colors.warn], retry: ["replace", colors.muted], followup: ["plus", colors.muted],
  delegated: ["layers", colors.info], judge: ["sliders", colors.muted], edit: ["document", colors.muted],
});

/** "11-02 16:34", or "16:34" today. */
export function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  const today = new Date().toDateString() === d.toDateString();
  return `${today ? "" : `${p(d.getMonth() + 1)}-${p(d.getDate())} `}${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "3 分钟" since an ISO time (to now, or to `end`). */
export function since(iso?: string, end?: string): string {
  if (!iso) return "";
  const m = Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(iso)) / 60000));
  return m < 1 ? L("just now", "刚刚") : m < 60 ? L(`${m} min`, `${m} 分钟`) : m < 1440 ? L(`${Math.floor(m / 60)} h`, `${Math.floor(m / 60)} 小时`) : L(`${Math.floor(m / 1440)} d`, `${Math.floor(m / 1440)} 天`);
}

export const ago = (iso?: string) => { const s = since(iso); return s === L("just now", "刚刚") || !s ? s : L(`${s} ago`, `${s}前`); };

/** Ask before ending a task: cancel it, or mark it done when the owner finished it himself. */
export async function confirmEndTask(id: string, done: boolean, running: boolean): Promise<boolean> {
  const r = done
    ? await showAlert({
      title: L(`Mark ${id} as done?`, `把 ${id} 标记为完成？`),
      description: running ? L("The running agent will be stopped and the task marked done.", "正在运行的 agent 会被停下，任务记为完成。") : L("The task will be marked done and won’t run again.", "任务记为完成，不再执行。"),
      actions: [
        { id: "keep", label: L("Back", "返回"), role: "cancel" },
        { id: "end", label: L("Mark as done", "标记完成") },
      ],
    })
    : await showAlert({
      title: L(`Cancel ${id}?`, `取消 ${id}？`),
      description: running ? L("The running agent will be stopped. Changes it already made stay in the repository.", "正在运行的 agent 会被停下，已经做了的改动保留在仓库里。") : L("This task won’t run again.", "这个任务不会再执行。"),
      actions: [
        { id: "keep", label: L("Keep", "不取消"), role: "cancel" },
        { id: "end", label: L("Cancel task", "取消任务"), role: "destructive" },
      ],
    });
  return r.action === "end";
}

/** Stars a task, or takes its star back; says so when the hub did not take it. */
export async function toggleStar(stars: Stars, t: Pick<TaskInfo, "id" | "title" | "agent" | "state">): Promise<void> {
  if (await stars.toggle(t)) return;
  await showAlert({ title: L(`Could not change the star of ${t.id}`, `没能更改 ${t.id} 的星标`), description: L("Check the connection and try again.", "请检查连接后重试。"), actions: [{ id: "ok", label: L("OK", "好") }] });
}
