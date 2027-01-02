import "./test-isolation";
// noop core — shared re-export hub for config, docs, fleet, fallbacks, memory and data sync/task queue.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as sync from "./sync";
import { isDamaged, writeFileAtomic } from "./integrity";
import { type Cfg, DATA, ROOT, HOME_DIR, P, L, hostName, loadConfig, locked, now, stripHubEnv, today, localTimeZone } from "./config";
import { list, readDoc, writeDoc, fileId, idTagFor, isPrimary } from "./docs";
import { hostCaps, hostAllowsCli, type HostBeat, reqList, matches, onlineHosts, onlineWorkers } from "./fleet";
import { allowedClis, chooseCli, executionClis, executionModel } from "./fallbacks";
import { journal } from "./memory";

export * from "./config";
export * from "./docs";
export * from "./fleet";
export * from "./fallbacks";
export * from "./memory";

export const hasRemote = async () => (await sync.syncMode()) === "remote";

export const pull = (opts?: Parameters<typeof sync.pull>[0]) => locked(() => _pull(opts));
/** Apply remote changes to DATA (remote wins on paths edited on both sides, except mergeable appends). */
export const _pull = async (opts?: Parameters<typeof sync.pull>[0]): Promise<boolean> => {
  collectNotes(); // first: the pull may bring the deletion of that path, and the remote side wins
  const ok = await sync.pull(opts);
  reconcileMoved(); // local only: a pull may have restored a moved task's active copy, even when the pull failed part-way
  collectNotes(); // and those other machines pushed
  return ok;
};

/** A move writes the queued copy (with its approval) and removes the active copy; when that push fails, the hub still
 *  holds the active copy, and a later pull brings it back — as the owner amended it, without the approval they withdrew.
 *  Fold what the active copy gained into the queued copy (their words, and the approval as it now stands) and drop it,
 *  before the reaper or a claim on the target can lose the correction or run with the withdrawn approval. A move bumps
 *  `moves` and keeps `started`; a requeue keeps `moves` unchanged, so a requeued task never matches. */
export function reconcileMoved(host = hostName(loadConfig())): boolean {
  let folded = false;
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const id = fileId(p), queued = P("tasks", "inbox", `${id}.md`);
    if (!existsSync(queued)) continue;
    const active = readDoc(p), inbox = readDoc(queued);
    if (!active.meta.id || active.meta.id !== inbox.meta.id) continue;
    // a move bumps `moves` and keeps `started`; a requeue leaves `moves` unchanged. Some sync-restored copies lose
    // their claim metadata (claimed_by is gone) but still carry the move note; those belong to the move too.
    const movedAhead = inbox.meta.moves !== undefined && Number(inbox.meta.moves) === Number(active.meta.moves ?? 0) + 1;
    const restoredBesideMove = !active.meta.claimed_by && inbox.body.includes("\nMoved here from ");
    if (!movedAhead && !restoredBesideMove) continue;
    if ((active.meta.started ?? "") !== (inbox.meta.started ?? "")) continue;
    // the queued copy is the request plus the move note; the owner appends after the request, so split at the divergence
    let i = 0;
    const n = Math.min(inbox.body.length, active.body.length);
    while (i < n && inbox.body.charCodeAt(i) === active.body.charCodeAt(i)) i++;
    let added = "";
    if (i < active.body.length) {
      // both additions open with the same section marker; back up to that shared head so the heading stays whole
      const SECTION = "\n\n## ";
      const head = active.body.lastIndexOf(SECTION, i);
      added = active.body.slice(head >= 0 && i - head <= SECTION.length ? head : i);
    }
    // notes already folded are a prefix of the active copy's additions (they only grow); append only what is beyond it,
    // so a repeated correction keeps its own place and a restored copy of the same active file adds nothing twice
    const seen = Number(inbox.meta.moved_owner_len ?? 0);
    const body = added.length > seen ? inbox.body + added.slice(seen) : inbox.body;
    // an approval withdrawn on the active copy is withdrawn for the move too; never grant one back from the stale copy
    const gate_override = active.meta.gate_override === undefined ? undefined : inbox.meta.gate_override;
    writeDoc(queued, { ...inbox.meta, gate_override, moved_owner_len: added.length > seen ? String(added.length) : inbox.meta.moved_owner_len }, body);
    unlinkSync(p);
    journal(host, L(`↩️ ${id}: folded the owner's late change into the moved copy (approval ${gate_override ?? "cleared"})`,
      `↩️ ${id}：把老板后来的修改并入已移动的副本（审批 ${gate_override ?? "已清除"}）`));
    folded = true;
  }
  return folded;
}
sync.setAfterPull(() => { reconcileMoved(); });

/** Files among the open tasks that have no `id` are not tasks. An agent adds a note to a task that has just moved to another
 *  folder, and its append creates a new file holding only that note. Requeued like a task, one became
 *  tasks/inbox/undefined.md, which nothing reads (2026-12-29, T-17778). Set them aside as tasks/notes/<task>-<hash>.md before
 *  anything walks these folders or writes the task's file there; joinNotes (cli.ts) adds them to the task. The name comes
 *  from the text, so two machines that see the same file make the same note. */
export function collectNotes() {
  for (const folder of ["inbox", "active", "waiting", "blocked"]) for (const p of list(P("tasks", folder), /^T-.*\.md$/)) try {
    const raw = readFileSync(p), note = raw.toString("utf8").trim();
    if (/^---\n(?:[^\n]*\n)*?id:\s*\S[^\n]*\n(?:[^\n]*\n)*?---(?:\n|$)/.test(raw.toString("utf8"))) continue; // an id read from the same bytes that would be set aside
    if (!note || isDamaged(p, raw)) continue; // being written, or torn by a crash: sync reports those
    const name = `${fileId(p)}-${Bun.hash(note).toString(36)}.md`, dest = P("tasks", "notes", name);
    const known = existsSync(dest);
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(p, dest); // not a copy: a command still writing to the file goes on writing to the note
    const first = note.split("\n").find((l) => l.trim() && l !== "---")?.slice(0, 120) ?? "";
    if (!known) journal(hostName(loadConfig()), L(`📎 tasks/${folder}/${fileId(p)}.md is not a task (no id): kept as tasks/notes/${name}, not queued: ${first}`,
      `📎 tasks/${folder}/${fileId(p)}.md 不是任务（没有编号），已存为 tasks/notes/${name}，不会排队执行：${first}`));
  } catch (e) {
    // moved by another process meanwhile, or held open by one (Windows): the next pass looks again
    if (!["ENOENT", "EBUSY", "EPERM", "EACCES"].includes((e as { code?: string }).code ?? "")) throw e;
  }
}

/** Commit every local change via the Worker's compare-and-swap; false if we lost a race (or are offline). */
export const commitPush = (msg: string, opts?: { force?: boolean }) => locked(() => _commitPush(msg, opts));
export const _commitPush = (msg: string, opts?: { force?: boolean }): Promise<boolean> => {
  collectNotes(); // a conflict pulls inside the commit
  return sync.commitPush(msg, opts);
};

/** Discard local edits and re-pull. */
export const resetToUpstream = () => sync.resetToUpstream();


/** Should this host leave the task for a preferred, currently-online host? */
function yieldToPreferred(meta: Record<string, string>, caps: string[], cfg: Cfg, hosts = onlineHosts(cfg)): boolean {
  const prefer = reqList(meta.prefer);
  if (!prefer.length || prefer.every((r) => caps.includes(r))) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  if (Date.now() - Date.parse(meta.created) > waitMs) return false; // waited long enough
  return hosts.some((h) => h.host !== hostName(cfg) && prefer.every((r) => h.caps.includes(r)));
}

const FAILED_HERE_MINUTES = 30;
/** Leave a task whose last run broke on this machine (no result at all) to another online machine that can run it: on
 *  2027-01-01 huacnlee-pc took T-18444 back within a minute, broke again, and that was its last attempt. Lapses, so a
 *  task never waits for good on machines that are busy. */
export function yieldAfterFailure(meta: Record<string, string>, cfg: Cfg): boolean {
  const me = hostName(cfg), at = Date.parse(meta.failed_at ?? "");
  if (meta.failed_on !== me || !(Date.now() - at < FAILED_HERE_MINUTES * 60_000)) return false;
  return onlineWorkers(cfg).some((h) => h.host !== me && matches(meta, h.caps));
}

/** The owner's machine priority (`fleet.host_priority`, e.g. { "omarchy-lb": 10, "macbook": -5 }; settable from settings.json).
 *  Higher goes first; unlisted machines are 0. It only orders machines that can all run a task: `requires` / `host:` pins
 *  and the task's own `prefer` still win. */
export const hostPriority = (cfg: Cfg, host: string): number => Number(cfg.fleet?.host_priority?.[host] ?? 0) || 0;

/** Device condition: an online machine counts as free for more work only with CPU and memory headroom. */
export const hostHasRoom = (h: HostBeat): boolean => {
  const s = h.stats;
  if (!s) return h.busy === 0;
  return heartPressure(s) < 0.75 && (s.memFreePct == null || s.memFreePct >= 15) && (s.diskFreeGB == null || s.diskFreeGB >= 5);
};

/** Leave the task for a higher-priority online machine that can run it and has room. Like `prefer`, the wait lapses after
 *  `prefer_wait_minutes`, so a busy or broken preferred machine never holds the queue. */
function yieldToPriority(meta: Record<string, string>, cfg: Cfg, hosts = onlineHosts(cfg)): boolean {
  const table = cfg.fleet?.host_priority;
  if (!table || !Object.keys(table).length) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  const since = Date.parse(meta.planned || meta.created);
  if (!Number.isNaN(since) && Date.now() - since > waitMs) return false;
  const me = hostName(cfg), mine = hostPriority(cfg, me), prefer = reqList(meta.prefer);
  return hosts.some((h) => h.host !== me && hostPriority(cfg, h.host) > mine && matches(meta, h.caps)
    && prefer.every((r) => h.caps.includes(r)) && hostHasRoom(h));
}

/** A host's CPU pressure as its heartbeat reports it (0-1): measured utilisation when known, else load/cores. */
const heartPressure = (s: any): number => (s?.cpuBusyPct == null ? (s?.loadRatio ?? 0) : s.cpuBusyPct / 100);

/** Heavy work goes to the least-loaded capable online host. When no host has heavy headroom the copy waits forever
 *  and nothing says so: evolve-deep T-0032 sat 9h behind the 25% free-memory gate on the only online host, which sat
 *  at 17% of 24 GB. Like yieldToPreferred, that gate lapses after `heavy_wait_minutes` — memory only: the CPU side
 *  still holds, and allowedParallel already refuses to dispatch anything below the hard memory floor. */
function yieldHeavy(meta: Record<string, string>, cfg: Cfg, myLoad: number, heavyOk: boolean, hosts = onlineHosts(cfg)): boolean {
  if (meta.weight !== "heavy") return false;
  if (!heavyOk) {
    const created = Date.parse(meta.created ?? "");
    if (Number.isNaN(created) || Date.now() - created < (cfg.resources?.heavy_wait_minutes ?? 60) * 60_000) return true;
    return myLoad >= (cfg.resources?.heavy_max_load ?? 0.5); // never start heavy work on a saturated host
  }
  const me = hostName(cfg);
  return hosts.some((h) => h.host !== me && matches(meta, h.caps) && h.stats
    && heartPressure(h.stats) + 0.2 < myLoad && h.busy === 0);
}

/** `weight: exclusive` starts only on a host with 0 running tasks, and while it runs the host starts nothing else (see
 *  `exclusiveRunning`). Anti-starvation is kept simple and priority-based: when the best candidate this host could run is
 *  exclusive and the host is busy, the host starts nothing and drains; a lower-ranked exclusive task never holds the
 *  queue, it waits behind the others like any task.
 *  A task that requires `bench` is NOT exclusive any more (T-15718): it held the host for its whole run while it mostly
 *  read code and built, and every Linux/Windows-VM task queued behind it. Bench tasks run beside ordinary tasks
 *  (`benchSlots` allows more than one), and isolate each measurement with `noop bench -- <cmd>` (src/bench.ts),
 *  which pauses the other agents for that command only, so measurements never overlap (T-13698). */
export const isExclusive = (meta: Record<string, string>): boolean => meta.weight === "exclusive";

/** A measurement task: needs the quiet `bench` host. */
export const isBench = (meta: Record<string, string>): boolean => reqList(meta.requires).includes("bench");

/** The bench tasks currently running on this host. */
export const benchTasks = (host: string, ids?: Set<string>): string[] =>
  list(P("tasks", "active"), /^T-.*\.md$/).map((p) => readDoc(p).meta)
    .filter((m) => m.claimed_by === host && isBench(m) && (!ids || ids.has(m.id))).map((m) => m.id);
export const benchRunning = (host: string, ids?: Set<string>): string | null => benchTasks(host, ids)[0] ?? null;

/** How many bench tasks may run side by side here: `[host] bench_tasks` in config.local.toml, one unless the machine says
 *  otherwise. Measurements stay serial whatever the number: `noop bench` has one lease per host and pauses every other
 *  agent, another bench task included. */
export const benchSlots = (cfg: Cfg): number => Math.max(1, Math.floor(Number(cfg.host?.bench_tasks) || 1));

/** The exclusive task currently running on this host, if any (the tick loop starts nothing else while it runs). */
export function exclusiveRunning(host: string, ids?: Set<string>): string | null {
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const m = readDoc(p).meta;
    if (m.claimed_by === host && isExclusive(m) && (!ids || ids.has(m.id))) return m.id;
  }
  return null;
}

/** `canStart` is asked last, for a task that passes every other gate: the daemon passes "this host has a usable account
 *  for it" (accounts.ts taskAccount), so a task no account here can run now stays in the inbox for another host instead
 *  of being claimed and put back — each such round trip is two commits to the Durable Object. */
export function pickTask(cfg: Cfg, myLoad = 0, heavyOk = true, running = 0, canStart: (meta: Record<string, string>) => boolean = () => true, benchBusy = false): string | null {
  const caps = hostCaps(cfg);
  const hosts = onlineHosts(cfg);
  const rank: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
  const cands = list(P("tasks", "inbox"), /^T-.*\.md$/)
    .map((p) => ({ p, m: readDoc(p).meta }))
    // the planner decides where a task runs first; unplanned tasks wait for it (at most plan_wait_minutes)
    .filter(({ m }) => m.id && (m.planned || Date.now() - Date.parse(m.created ?? "") > (cfg.fleet?.plan_wait_minutes ?? 3) * 60_000) && matches(m, caps) && chooseCli(m, cfg) && !yieldToPreferred(m, caps, cfg, hosts) && !yieldAfterFailure(m, cfg) && !yieldToPriority(m, cfg, hosts) && !yieldHeavy(m, cfg, myLoad, heavyOk, hosts) && !(benchBusy && isBench(m)) && canStart(m))
    .sort((a, b) => (rank[a.m.priority] ?? 2) - (rank[b.m.priority] ?? 2) || a.p.localeCompare(b.p));
  const top = cands[0];
  if (!top) return null;
  if (running > 0 && isExclusive(top.m)) return null; // drain this host for the waiting exclusive task
  return (running > 0 ? cands.find(({ m }) => !isExclusive(m)) : top)?.p ?? null;
}

/** Past max_followup_depth a result's followups are not created (it stops runaway chains); the run is told up front. */
export const atFollowupLimit = (meta: Record<string, string | undefined>, cfg: Cfg): boolean =>
  Number(meta.depth ?? 0) + 1 > (cfg.fleet?.max_followup_depth ?? 4);

/** Move inbox → active and push. The Worker's compare-and-swap commit is the distributed lock between machines. */
export const claim = (path: string, host: string) => locked(() => _claim(path, host));
async function _claim(path: string, host: string): Promise<string | null> {
  collectNotes(); // the claim writes active/<id>.md over whatever is there
  if (!existsSync(path)) return null;
  reconcileMoved(host); // a claim must never overwrite a restored active copy beside this queued one, or take its stale approval
  if (!existsSync(path)) return null;
  const raw = readFileSync(path);
  const { meta, body } = readDoc(path);
  const dest = P("tasks", "active", `${meta.id}.md`);
  writeDoc(dest, { ...meta, parked: undefined, parked_noted: undefined, unservable_since: undefined, moved_owner_len: undefined, claimed_by: host, started: now(), host_caps: hostCaps(loadConfig()).join(",") }, body);
  unlinkSync(path);
  if (await _commitPush(`[${host}] claim ${meta.id}: ${meta.title}`)) {
    // The winner may have claimed the task and already moved it on (waiting, done). The commit then conflicts only on the
    // queued copy we both deleted, the pull drops our claim, and the retry has nothing left to send: true without a claim.
    // The task is the winner's: starting it crashed the worker, and putting it back would run it twice.
    return existsSync(dest) && readDoc(dest).meta.claimed_by === host ? dest : null;
  }
  // undo only our claim (other pending local results stay queued); after a lost race the pull already applied the winner
  sync.revertLocal([relative(DATA, dest), relative(DATA, path)]);
  // A claim of ours restored from the sync base is a stale copy: its delete never reached the Worker, so the base still
  // holds it. Keeping it makes the reaper fire on every tick and rewrite the requeued copy from it, resetting the
  // attempt and stall counters. A lost race restores the winner's claim instead, which names another host (one daemon
  // per host: a claim naming this host that no run owns is stale by definition).
  const back = existsSync(dest) ? readDoc(dest).meta : null;
  if (back?.claimed_by === host) rmSync(dest, { force: true });
  // a task queued here and not pushed yet has no synced copy to revert to: put it back rather than delete it
  if (!readdirSync(P("tasks")).some((d) => existsSync(P("tasks", d, `${meta.id}.md`)))) writeFileSync(path, raw);
  return null;
}
