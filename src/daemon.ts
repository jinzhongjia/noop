import { relaxablePins } from "./pins";
import { usageHeartbeat } from "./telemetry";import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";import { type Cfg, HOME_DIR, P, _commitPush, _pull, claim, guardMemory, heartbeat, hostCaps, hostAllowsCli, hostName, journal, list, loadConfig, locked, lastSeen, matches, newTask, now, onlineHosts, onlineWorkers, pickTask, exclusiveRunning, benchSlots, benchTasks, readDoc, which, workerDisabled, writeDoc } from "./core";
import { applyApprovedConfig, expireConfigCards, isConfigCard, proposeModelConfig, proposeWorkDirs } from "./model-proposal";import { amendDecision, closeDecision, IGNORE, ignoreDecision, overrideJudge, recentJudgeIds, routeDecision, isWithdrawn, judge, tellWithdrawn, tryDirectAction, type DirectActionResult } from "./decisions";
import { notify, openDecisionIds, pollReplies } from "./notify";
import { startScopes } from "./scope";import { describeLeftovers, reapLeftovers, taskClosed } from "./leftovers";import { reapTaskTmp } from "./tasktmp";import { agentProcs } from "./runner";import { maybeCompactMemory, writeRules } from "./rules";import { CHECKED_FALLBACK_MIN, tooManyWakes } from "./waits";import { leaseHeld, recoverLease, resetAgents } from "./bench";import { allowedParallel, canRunHeavy, ensureDisk, heldForOwner, openTaskIds, pressureOf, sample, settling } from "./resources";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { bridgeRestart, stayAwake } from "./awake";
import { readHardware } from "./hardware";
import { WakeWatch } from "./stall";import { prefetchPrStates, supervise, trackedPrs, type Withdrawn } from "./supervisor";import { collect } from "./sessions";
import { githubStarved } from "./github";import { ackInbound, answerFromChat, appendEvent, cancelTask, feed, handleOwnerMessage, mediaDays, wordsToAnsweredCard, pendingInbound, pruneMedia, recentChat, setApplyOp, setCancelTask, onAnswer, onSettingsSaved, startServer, status as hubStatus } from "./server";
import { addFollowUp, isAck, reopenTask, routeWithoutModel, type BrainOut, ChatBrainModel, systemPrompt, dataActs, localStore, githubItem, modelConfigView, workDirsView, logBrain, think } from "./brain";
import { isWrite, runTool } from "../cloud/src/tools";import { startCloudBridge, startWorkerBridge } from "./cloud";
import { setPrTaskTalk, startMergeQueue } from "./prs";
import { superviseTerm } from "./term";import { superviseScreen } from "./screen";import { adoptCloudUrl, clearPullDebounce, clockSkewMs } from "./sync";import { newerParkedCopy, newestParkedCopies, proposeBatch, type ProposalNotify, resolveProposals, retireParkedCopy } from "./autonomy";import { AGENT_CLIS, L, allowedClis, cliPolicy, isPrimary, knownWorkers, whyUnservable, normalizeRequires } from "./core";import { guide as uiGuide, isCardReply } from "../app/genui";import { accountsInfo, pendingLoginIds, pickAccount, processLoginRequests, refreshIdentities, retryLogins, submitLoginCode, taskAccount } from "./accounts";import { channels, resolveChannels } from "./channels";
import { watchSimulator } from "./simulator";
import { refreshModelCatalogs } from "./models";import { superviseSlack } from "./slack";
import * as discord from "./discord";

import { runRoutines, STATE, validEvery, due, probeSignal } from "./routines";import { pendingRoute, judgingIds, cancelled, runningIds, runStarted, steered, steerRunningTask, checkSteerRunning, takeBack, joinNotes, processTask, withoutDropped } from "./executor";
import { checkWaits, markWaitsReady } from "./waits-runner";import { stallKey, judgeShortCircuits, fastPlanInbox, hasUnplannedInbox, planInbox, wakeDaemon, nap } from "./planner";
import { getRunning, setRunning, track, inflightCount, waitInflight } from "./runtime-state";

export const CLOCK_WARN_MS = 5 * 60_000;
export const skewText = (ms: number) => { const m = Math.round(Math.abs(ms) / 60_000); return `${ms > 0 ? "behind" : "ahead"} by ${m >= 90 ? `${(m / 60).toFixed(1)}h` : `${m}min`}`; };
let skewWarned = 0;

/** Owner-facing result of applying an approved config proposal card. */
export function formatConfigApplied(id: string, applied: string): string {
  if (applied.startsWith("applied ")) return L(`${id}: ${applied}`, `${id}：已应用 ${applied.slice("applied ".length)}`);
  if (applied.startsWith("not applied: ")) return L(`${id}: ${applied}`, `${id}：未应用：${applied.slice("not applied: ".length)}`);
  return L(`${id}: ${applied}`, `${id}：未应用`);
}

/** Known machine names from the fleet/hosts heartbeats, plus this host. */
export function knownHostNames(host: string): string[] {
  const dir = P("fleet", "hosts");
  const names = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
  return [...new Set([host, ...names])];
}

/** Chat answers are dropped from the on-disk queue only after the loop: a restart mid-loop hands them to the next daemon
 * (a card already answered is not answered twice), and one that throws is not replayed every tick. */
export function handleReplies(cfg: Cfg, host: string): Promise<void> {
  // one at a time: a tick and an answer that just came in would both take the same queue
  return replying = replying.catch(() => {}).then(async () => {
    const queued = pendingInbound();
    try { await answerReplies(cfg, host, queued); } finally { ackInbound(queued.length); }
  });
}
let replying: Promise<void> = Promise.resolve();

async function answerReplies(cfg: Cfg, host: string, queued: ReturnType<typeof pendingInbound>) {
  const open = openDecisionIds();
  const judged = recentJudgeIds();
  const replies = [...queued, ...await pollReplies(cfg, new Set([...open, ...judged, ...pendingLoginIds()]))];
  /** Close a card and send its task on its way; false when the card is gone by now (withdrawn, or answered twice).
   *  A sync that fails must not lose the answer: it is applied here and goes up with the next commit. */
  const settle = (id: string, close: () => boolean, line: string, after?: () => Promise<unknown> | unknown) => locked(async () => {
    const synced = (e: unknown) => console.error(`answer ${id}: sync failed, the next commit carries it: ${e}`);
    await _pull().catch(synced);
    if (!close()) return false;
    if (after) await after();
    journal(host, line);
    await _commitPush(`[${host}] answer ${id}`).catch(synced);
    return true;
  });
  for (const r of replies) {
    let direct: DirectActionResult | undefined;
    if (r.id.startsWith("P-")) {
      const ok = await locked(async () => {
        await _pull().catch(() => {});
        if (!resolveProposals(r.id, r.answer, `owner(${r.source})`)) return false;
        journal(host, `${r.id} owner approved: ${r.answer}`);
        await _commitPush(`[${host}] answer ${r.id}`).catch(() => {});
        return true;
      });
      if (ok) await notify(L(`${r.id} queued as you chose`, `${r.id} 已按你的选择排队`), cfg);
      else if (open.has(r.id)) await notify(L(`${r.id} is still open: reply with item numbers (\`${r.id} 1,3\`), all or none`, `${r.id} 还没定：请回复编号（\`${r.id} 1,3\`）、all 或 none`), cfg);
      continue;
    }
    if (r.id.startsWith("L-")) {
      if (submitLoginCode(r.id, r.answer)) journal(host, `🔑 ${r.id} login code received via ${r.source}`);
      continue;
    }
    if (r.source === "chat-amend") {
      const tid = await locked(async () => {
        await _pull().catch(() => {});
        const id = amendDecision(r.id, r.answer, "owner(chat)");
        if (id) { journal(host, `${r.id} owner correction: ${r.answer}`); await _commitPush(`[${host}] amend ${r.id}`).catch(() => {}); }
        return id;
      });
      if (tid) {
        await notify(L(`Updated ${r.id} (${tid}) with your correction, the earlier choice no longer applies`, `已按你的纠正更新 ${r.id}（${tid}），之前的选择作废`), cfg);
      } else await handleOwnerMessage(r.answer, undefined, true);
      continue;
    }
    if (open.has(r.id) && r.answer.trim() === IGNORE && await settle(r.id, () => ignoreDecision(r.id, `owner(${r.source})`), `🙈 ${r.id} owner ignored it`)) {
      await notify(L(`Ignored ${r.id}: the task continues, the agent decides and will not ask again`, `已忽略 ${r.id}：任务继续，由 agent 自己判断，不再追问`), cfg);
    } else if (open.has(r.id) && await settle(r.id, () => closeDecision(r.id, r.answer, `owner(${r.source})`), `✔ ${r.id} owner answered via ${r.source}: ${r.answer}`,
      async () => { direct = await tryDirectAction(r.id, r.answer, cfg, host); })) {
      const applied = await locked(async () => {
        await _pull().catch(() => {});
        const a = await applyApprovedConfig(r.id, host).catch((e) => { journal(host, `⚠️ ${r.id} config not applied: ${e}`); return "not applied"; });
        if (a) await _commitPush(`[${host}] config applied ${r.id}`).catch(() => {});
        return a;
      }).catch((e) => { journal(host, `⚠️ ${r.id} config not applied: ${e}`); return "not applied"; });
      if (applied) {
        await notify(formatConfigApplied(r.id, applied), cfg);
      } else if (direct?.handled) {
        await notify(L(`Got ${r.id}: ${direct.summary}${direct.completed ? " — done" : " — task continues"}`, `收到 ${r.id}：${direct.summary}${direct.completed ? " — 已完成" : " — 任务继续"}`), cfg);
        if (!direct.completed) wakeDaemon();
      } else {
        await notify(L(`Got ${r.id}: ${r.answer} — task requeued`, `收到 ${r.id}：${r.answer} — 任务已重新排队`), cfg);
        wakeDaemon();
      }
    } else if (wordsToAnsweredCard(r.id, r.answer) && !/^override\b/i.test(r.answer)) {
      // words to a card answered in the meantime (or from another channel): a new message about it, not a duplicate answer
      journal(host, L(`↩️ ${r.id} was already answered; the owner's words went to the chat assistant`, `↩️ ${r.id} 已经答过；这段话交给聊天助手处理`));
      await handleOwnerMessage(`${r.id} ${r.answer}`, undefined, true);
    } else if (r.id.startsWith("D-") && existsSync(P("decisions", "closed", `${r.id}.md`)) && !/^override\b/i.test(r.answer)) {
      const closed = readDoc(P("decisions", "closed", `${r.id}.md`)).meta;
      if (closed.withdrawn) { // the answer crossed the withdrawal (or an older app still offers the options): say it was not used
        journal(host, L(`↩️ ${r.id} was withdrawn before the owner's answer (${r.answer}), nothing was done with it`, `↩️ ${r.id} 在老板回答（${r.answer}）前已撤回，这个回答没有执行`));
        await notify(L(`${r.id} was withdrawn before your answer was handled, so the answer was not used. ${closed.answer}`, `${r.id} 在处理你的回答前已撤回，这个回答没有执行。原因：${closed.answer.replace(/^withdrawn: /, "")}`), cfg);
        continue;
      }
      // the same answer again (a second tap): nothing new to do
      journal(host, L(`↩️ ${r.id} was already answered, this duplicate reply is ignored`, `↩️ ${r.id} 已经答过，这次的重复回复被忽略`));
    } else if (/^override\b/i.test(r.answer) && await locked(async () => {
      await _pull().catch(() => {});
      if (!overrideJudge(r.id, r.answer.replace(/^override[\s:：]*/i, ""), r.source, host)) return false;
      await _commitPush(`[${host}] override ${r.id}`).catch(() => {});
      return true;
    })) {
      await notify(L(`Recorded your correction of ${r.id}, the judge will use it from now on; a redo task was created`, `已记录你对 ${r.id} 的纠正，judge 以后会参考；已创建重做任务`), cfg);
    }
  }
}

/** Requeue tasks whose claiming host went silent (crash, sleep, network loss). */
export function reapStale(cfg: Cfg, host: string, ownOnly = false) {
  const alive = new Set(onlineHosts(cfg).map((h) => h.host));
  const seen = lastSeen();
  const graceMs = (cfg.fleet?.reap_after_minutes ?? 20) * 60_000;
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    if (!meta.id) continue; // a stray note, not a task (collectNotes in core.ts)
    const own = meta.claimed_by === host;
    // own tasks not run by this process were orphaned by a crash/restart (we're alive, so no one else reaps them)
    if (own ? runningIds.has(meta.id) : ownOnly || alive.has(meta.claimed_by)) continue;
    // Another host is judged by its silence, not by the task's age: heartbeats go up every ~5 minutes, so one slow upload
    // makes a busy host look offline for a moment, and every task older than the grace was requeued while it still ran.
    if (Date.now() - Math.max(Date.parse(meta.started), own ? 0 : seen.get(meta.claimed_by) || 0) < graceMs) continue;
    // The task is queued again already (a failed claim or a stalled run put it back): this active copy is a stale
    // claim restored from the sync base. Drop it — requeueing would overwrite the queued copy's attempt and stall
    // counters, so the task could reset its retry budget forever (2026-11-25: 69 such lines in one day).
    if (own && existsSync(P("tasks", "inbox", `${meta.id}.md`))) {
      unlinkSync(p);
      journal(host, `♻️ dropped the stale claim of ${meta.id} on ${host} (it is already queued again)`);
      continue;
    }
    writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined, requeued: now(),
      requeue_note: own
        ? `Requeued: no run of this task is alive on ${host} (crashed or restarted). Check for partial work (branch agent/${meta.id}-*).`
        : `Requeued: host ${meta.claimed_by} went offline mid-task. Check for partial work (branch agent/${meta.id}-*).` }, body);
    unlinkSync(p);
    journal(host, own ? `♻️ requeued ${meta.id} (claimed by ${host}, but its run is gone)` : `♻️ requeued ${meta.id} (host ${meta.claimed_by} offline)`);
  }
}

/** How long a queued task may lack any capable machine before it is reported. A worker's heartbeat reaches the primary
 *  every ~5 minutes, so tags the owner just moved from one machine to another look missing for that long. */
const UNSERVABLE_MS = 10 * 60_000;

/** Note queued tasks with no eligible online worker. After the grace period, relax only planner-added host pins
 *  and only if a worker can meet the task's remaining requirements. A task no known machine can take, online or not, would
 *  wait forever: a lead task corrects it, once; if it is still impossible after that, the owner is told. */
export function noteUnservable(cfg: Cfg, host: string, tellOwner: (text: string) => unknown = (text) => notify(text, cfg, { kind: "notice" })) {
  const workers = onlineWorkers(cfg), known = knownWorkers();
  const impossible: Impossible[] = [];
  const graceMs = (cfg.fleet?.host_pin_wait_minutes ?? 20) * 60_000;
  for (const p of list(P("tasks", "inbox"), /^T-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    if (!meta.id) continue; // a stray note, not a task (collectNotes in core.ts)
    const pins = relaxablePins(meta);
    const fixed = normalizeRequires(meta.requires); // a card edited by hand, or made before the spelling was known
    if (meta.requires && fixed !== meta.requires) {
      journal(host, `🏷 ${meta.id} requires ${meta.requires} → ${fixed}`);
      meta.requires = fixed;
      writeDoc(p, meta, body);
    }
    if (workers.some((h) => matches(meta, h.caps))) {
      if (meta.parked || meta.unservable_since) writeDoc(p, { ...meta, parked: undefined, unservable_since: undefined }, body);
      continue;
    }
    if (pins.length) {
      const since = Date.parse(meta.parked ?? meta.created ?? "") || Date.now();
      const requires = (meta.requires ?? "").split(",").map((r) => r.trim()).filter((r) => r && !pins.includes(r)).join(",");
      if (Date.now() - since >= graceMs && workers.some((h) => matches({ ...meta, requires }, h.caps))) {
        writeDoc(p, { ...meta, requires: requires || undefined, prefer: meta.prefer || pins.join(","), soft_pins: undefined, parked: undefined }, body);
        journal(host, L(`🔀 ${meta.id} no eligible worker at ${pins.join("+")} after ${Math.round(graceMs / 60_000)} minutes, relaxed planner pin`, `🔀 ${meta.id} 等待 ${Math.round(graceMs / 60_000)} 分钟后 ${pins.join("+")} 仍无法执行，解除规划软钉`));
        continue;
      }
    }
    const req = [meta.host !== "any" ? meta.host : "", meta.requires].filter(Boolean).join("+");
    if (req && !meta.parked) {
      // a laptop that comes and goes parks the same card again every few minutes: 193 such lines for 24 tasks in two days
      const told = meta.parked_noted === req;
      meta.parked = now();
      meta.parked_noted = req;
      writeDoc(p, meta, body);
      if (!told) journal(host, `🅿️ ${meta.id} parked until a worker can satisfy ${req}`);
    }
    const hard = (meta.requires ?? "").split(",").filter((r) => !pins.includes(r)).join(",");
    const why = whyUnservable({ ...meta, requires: hard }, known);
    if (!why || !meta.unservable_since) { // no reason: a machine that is offline or has just paused a tag can take it, a normal wait
      if (why || meta.unservable_since) writeDoc(p, { ...meta, unservable_since: why ? now() : undefined }, body);
      continue;
    }
    if (meta.unservable === req || Date.now() - Date.parse(meta.unservable_since) < UNSERVABLE_MS) continue;
    // the marker stays on the card, so the same tags are reported once even if a machine comes and goes
    writeDoc(p, { ...meta, unservable: req }, body);
    impossible.push({ id: meta.id!, title: meta.title!, why, again: !!meta.unservable });
  }
  reportUnservable(host, impossible, tellOwner);
}

type Impossible = { id: string; title: string; why: string; /** Reported before, with other tags. */ again: boolean };
function reportUnservable(host: string, tasks: Impossible[], tellOwner: (text: string) => unknown) {
  const lines = (ts: Impossible[]) => ts.map((t) => `- ${t.id} ${t.title}${L(": ", "：")}${t.why}`).join("\n");
  const first = tasks.filter((t) => !t.again), again = tasks.filter((t) => t.again);
  let fix = "";
  if (first.length) {
    const machines = knownWorkers().map((h) => `- ${h.host}: ${h.caps.join(",")}`).join("\n");
    fix = newTask(L(`Correct the machine tags of queued tasks no machine can take: ${first.map((t) => t.id).join(", ")}`, `改正没有机器能做的任务的机器标签：${first.map((t) => t.id).join("、")}`),
      `${L("These queued tasks can never start:", "这些排队的任务永远不会开始：")}
${lines(first)}

Machines that run tasks, online or not:
${machines}

For each task, edit \`requires\` in tasks/inbox/<id>.md so that one machine above has every tag.
- Read the task first. Do not drop or swap a tag when that changes what is measured or verified (a real phone is not an emulator, Windows is not the Mac) unless you write in the task body what changed and how its result must be labelled.
- If the work needs a device the fleet does not have, or a tag only the owner can give a machine in Settings → Machines, return needs_decision and name the device or tag. Never edit settings.json.
Done when each task above is running, can run on a listed machine, or waits on the owner's answer.`,
      { agent: "lead", priority: "high", source: "unservable" });
  }
  for (const t of tasks) journal(host, `🚫 ${t.id} ${L("cannot start", "无法开始")}${L(": ", "：")}${t.why}${t.again ? "" : ` → ${fix}`}`);
  if (again.length) void tellOwner(`${L("These tasks still cannot start after their machine tags were changed:", "这些任务改过机器标签后，仍然没有机器能做：")}\n${lines(again)}\n${
    L("Add the missing tag to a machine that can do them in Settings → Machines, or close them.", "请在「设置 → 机器」给能做的机器补上标签，或者关闭这些任务。")}`);
}

/** Set when the daemon is asked to stop or restart: running agents finish first instead of being killed and redone. */
let draining = false;
let stopChatModel: (() => void) | null = null;
let stopWorkerBridge: (() => void) | null = null;

async function drainAndExit(why: string, host: string) {
  if (draining) return;
  draining = true;
  if (getRunning()) console.log(`${why}: waiting for ${getRunning()} running task(s) to finish`);
  // `running` covers each task from claim until its agent process exited and its result was committed
  while (getRunning() > 0 || inflightCount() > 0) { await Bun.sleep(3000); await waitInflight(); }
  try {
    await locked(async () => {
      await _pull();
      journal(host, `🔄 daemon ${why}: all running work finished, exiting`);
      await _commitPush(`[${host}] ${why}`, { force: true });
    });
  } catch {}
  stopChatModel?.();
  stopWorkerBridge?.();
  // cover the gap until the service manager has started the next daemon and it holds its own block
  bridgeRestart();
  process.exit(0);
}

const GH_HEAVY = new Set(["dispatcher", "reviewer", "ops-watcher", "oss-triage", "release-manager"]);

/** Parent tasks waiting on delegated children: when every child is finished, requeue the parent to consolidate. */
export function wakeParents(host: string, ready = new Set<string>()) {
  let newest: ReturnType<typeof newestParkedCopies> | undefined;
  for (const p of list(P("tasks", "waiting"), /^T-.*\.md$/)) {
    const { meta, body } = readDoc(p);
    if (!meta.id) continue; // a stray note, not a task (collectNotes in core.ts)
    if (meta.wait_kind === "human" && !meta.wake_at) { // waits on a person: only an event wakes it, never the clock
      if (!ready.has(meta.id)) continue;
    }
    if (meta.wake_at || meta.wait_kind) { // parked on something slow: back to the queue once the time is up, or as soon as its check changes
      if (meta.wake_at && Date.parse(meta.wake_at) > Date.now() && !ready.has(meta.id)) continue;
      // A CI wait with a wait_check is watched by the daemon for free; waking an agent only to see "still pending" burns a
      // slot and a wake. Until its check changes, the timer is just a fallback (CHECKED_FALLBACK_MIN after parking).
      const setTime = meta.wait_reason === "time" && meta.wait_kind === "event"; // it named the time to go on (waitMeta)
      if (!ready.has(meta.id) && meta.wait_check && meta.wait_kind !== "human" && !setTime) {
        const fallback = (Date.parse(meta.parked_at || meta.waiting_since || "") || 0) + CHECKED_FALLBACK_MIN * 60_000;
        if (fallback > Date.now()) { writeDoc(p, { ...meta, wake_at: new Date(fallback).toISOString() }, body); continue; }
      }
      // copies of one routine parked on the same thing would all repeat the same pass: only the newest wakes
      const newer = newerParkedCopy(meta, newest ??= newestParkedCopies());
      if (newer) {
        // the older copy may be the one whose check just changed: the newer one inherits that, or a human wait never wakes
        if (ready.has(meta.id)) { ready.add(newer); markWaitsReady(new Set([newer])); }
        retireParkedCopy(p, newer);
        journal(host, L(`⏰ ${meta.id} retired: ${newer} waits on the same ${meta.waiting_on}`, `⏰ ${meta.id} 已退役：${newer} 在等同一件事 ${meta.waiting_on}`));
        continue;
      }
      // Only wakes in a row without progress count toward parking it as blocked; a changed wait_check or a set time that came is progress and starts over.
      const wakes = ready.has(meta.id) || setTime ? 0 : Number(meta.wakes ?? 0) + 1;
      if (tooManyWakes(wakes)) { // cycling without progress: stop waking it, tell the owner once what blocks it
        writeDoc(P("tasks", "blocked", `${meta.id}.md`), { ...meta, wake_at: undefined, wakes: String(wakes), status: "blocked", stuck_notified: "yes" },
          `${body}\nBlocked after ${wakes} wake-ups, still waiting on: ${meta.waiting_on ?? "?"}\n`);
        unlinkSync(p);
        journal(host, L(`🧱 ${meta.id} still not ready after ${wakes} wakes, now blocked: ${meta.waiting_on ?? "?"}`, `🧱 ${meta.id} 唤醒 ${wakes} 次仍未就绪，转为 blocked：${meta.waiting_on ?? "?"}`));
        if (!meta.stuck_notified) void notify(L(`${meta.id} is stuck: ${meta.waiting_on ?? "?"} (woken ${wakes} times, no more automatic retries)`, `${meta.id} 卡住了：${meta.waiting_on ?? "?"}（已唤醒 ${wakes} 次，不再自动重试）`), loadConfig(), { kind: "notice", ref: meta.id });
        continue;
      }
      writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, wake_at: undefined, wait_kind: undefined, wait_ready: undefined, status: undefined, claimed_by: undefined, resumed: "yes", wakes: String(wakes) },
        `${body}\nResumed after waiting on: ${meta.waiting_on ?? "?"}. Check it now; if still not ready, return "waiting" again.\n`);
      unlinkSync(p);
      journal(host, L(`⏰ ${meta.id} wait over, requeued to check`, `⏰ ${meta.id} 等待结束，重新排队检查`));
      continue;
    }
    const kids = (meta.children ?? "").split(",").filter(Boolean);
    const where = (id: string) => ["done", "failed", "rejected"].find((f) => existsSync(P("tasks", f, `${id}.md`)));
    // parents parked as `held` before the #545 experiment was removed still report after 12 hours if a device check never runs
    const overdue = meta.held === "yes" && Date.now() - (Date.parse(meta.finished ?? "") || Date.now()) > 12 * 3600_000;
    if (!kids.every(where) && !overdue) continue;
    const results = kids.map((id) => {
      const f = where(id);
      if (!f) return `### ${id} — ${L("not run yet: report this check as still open", "仍未运行：按尚未验证报告")}`;
      const k = readDoc(P("tasks", f, `${id}.md`));
      const last = withoutDropped(k.body.split("## Run ").pop() ?? "");
      return `### ${id} [${k.meta.agent}] ${k.meta.title} — ${f}\n${last.slice(-1500)}`;
    }).join("\n\n");
    writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, children: undefined, held: undefined, status: undefined, claimed_by: undefined, consolidating: "yes", priority: "high" },
      `${body}\n\n## Results from delegated subtasks\n${results}\n\nConsolidate these into the final outcome for the owner: return "done" with a crisp result summary (+attachments), or "needs_decision" with options if the owner must choose. Do not delegate again unless something essential is missing.\n`);
    unlinkSync(p);
    journal(host, `🧩 ${meta.id} subtasks finished → consolidating`);
  }
}

/** This machine's copies of images (served media, downloaded attachments) go after `media_days`, checked hourly. */
let mediaPruned = 0;
function pruneMediaHourly(cfg: Cfg) {
  if (Date.now() - mediaPruned < 3_600_000) return;
  mediaPruned = Date.now();
  try {
    const n = pruneMedia(mediaDays(cfg));
    if (n) console.log(`media: removed ${n} older than ${mediaDays(cfg)} days`);
  } catch (e) { console.error(`media prune: ${e}`); }
}

/** Stall supervisor (T-0728): every [supervisor] every_minutes (30) chase waiting/blocked tasks like a team lead. */
let lastSupervise = 0;
/** Cards the last pass withdrew, told to the chat after the commit: another host's answer can still win it. */
const withdrawnCards: Withdrawn[] = [];
function maybeSupervise(cfg: Cfg, host: string) {
  if (cfg.supervisor?.enabled === false) return;
  const every = (cfg.supervisor?.every_minutes ?? 30) * 60_000;
  if (Date.now() - lastSupervise < every) return;
  lastSupervise = Date.now();
  try { supervise(cfg, host, undefined, undefined, undefined, withdrawnCards); } catch (e) { journal(host, `💥 supervisor: ${e}`); }
}

/** What an open card asks, to tell whether it changed while the judge read it; "" once it is closed. */
function cardAsks(id: string): string {
  const f = P("decisions", "open", `${id}.md`);
  if (!existsSync(f)) return "";
  const { meta, body } = readDoc(f);
  return JSON.stringify([meta.question, meta.options, meta.recommendation, body]);
}

export async function tick(cfg: Cfg, background = false) {
  const host = hostName(cfg);
  // first thing: a measurement whose process died (or overran) must not leave the other agents paused (src/bench.ts)
  const resumed = recoverLease();
  if (resumed.length) journal(host, L(`▶ resumed ${resumed.length} process(es) a dead benchmark left paused`, `▶ 已恢复已退出的基准测量暂停的 ${resumed.length} 个进程`));
  const primary = isPrimary(cfg, host);
  // Every host runs the checks of waits it parked (local files, Xcode); the primary also runs the rest.
  const ready = await checkWaits(Date.now(), undefined, host, primary).catch(() => new Set<string>());
  // CLI auth probes can take seconds: never hold the data lock for them. In background mode they run on their own.
  if (background) void refreshIdentities(cfg).catch(() => {});
  else await refreshIdentities(cfg).catch(() => {});
  // Blocking probes run before the lock: routine signal commands, session collection for a due learn routine, and the
  // supervisor's GitHub lookups (bounded, one per tracked PR, cached for the pass inside).
  const routineProbes = new Map<string, { ok: boolean; hash?: string }>();
  let routineCollected: ReturnType<typeof collect> | undefined;
  if (primary) {
    try {
      const rstate: Record<string, string> = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
      const dueR = (cfg.routine ?? []).filter((r: any) => r.enabled !== false && validEvery(r.every) && due(r.every, rstate[r.name]));
      const results = await Promise.all(dueR.filter((r: any) => r.signal).map(async (r: any) => [r.name, await probeSignal(r)] as const));
      for (const [k, v] of results) routineProbes.set(k, v);
      if (dueR.some((r: any) => r.kind === "learn")) { await Bun.sleep(0); routineCollected = collect(cfg); }
      if (cfg.supervisor?.enabled !== false && Date.now() - lastSupervise >= (cfg.supervisor?.every_minutes ?? 30) * 60_000) {
        const refs = (["waiting", "blocked"] as const).flatMap((folder) => list(P("tasks", folder), /^T-.*\.md$/).flatMap((p) => { const d = readDoc(p); return trackedPrs(d.meta, d.body); }));
        if (refs.length) await prefetchPrStates(refs).catch(() => {});
      }
    } catch (e) { console.error("pre-lock probes:", e); }
  }
  const proposalNotifies: ProposalNotify[] = [];
  await locked(async () => {
    const synced = await _pull();
    checkSteerRunning();
    try { writeRules(); } catch (e) { console.error(`rules.md: ${e}`); }
    heartbeat(cfg, getRunning(), sample(cfg));
    warnClockSkew(host);
    const back = takeBack(host);
    if (primary) {
      runRoutines(cfg, host, primary, routineProbes, routineCollected);
      try { const id = maybeCompactMemory(host); if (id) journal(host, `🗜 memory over budget → ${id} compaction`); } catch (e) { journal(host, `💥 memory compaction: ${e}`); }
      if (synced) joinNotes(host);
      reapStale(cfg, host, !synced); // without a sync every other host looks silent: judge only our own
      wakeParents(host, ready);
      maybeSupervise(cfg, host);
      await proposeBatch(cfg, host, (n) => proposalNotifies.push(n));
      noteUnservable(cfg, host);
    } else {
      reapStale(cfg, host, true);
      markWaitsReady(ready); // the primary wakes them on its next tick
    }
    await _commitPush(`[${host}] tick`, { force: back }); // with the heartbeat, or the primary requeues them again
  });
  for (const n of proposalNotifies) void notify(n.text, n.cfg, n.opts).catch((e) => console.error("proposals notify:", e));
  for (const { id, reason } of withdrawnCards.splice(0)) if (isWithdrawn(id)) void track(tellWithdrawn(id, reason, cfg));
  pruneMediaHourly(cfg);
  await processLoginRequests(cfg);
  await retryLogins(cfg);
  if (primary || pendingLoginIds().size) await handleReplies(cfg, host);
  if (primary) for (const id of expireConfigCards()) journal(host, `⚙️ ${id} config proposal expired unanswered; nothing changed`);
  // Deterministic placement runs before claiming, so simple tasks start in the very same tick.
  if (primary) await fastPlanInbox(cfg, host);
  const routeCard = async (id: string) => {
    if (!existsSync(P("decisions", "open", `${id}.md`))) return;
    // the judge thinks for minutes when accounts are out of quota: outside the lock, or the owner's answers and chat wait for it
    const asked = cardAsks(id);
    const verdict = await judge(id, cfg);
    await locked(async () => {
      await _pull();
      if (cardAsks(id) !== asked) return; // answered, or its task asks something new: that card is judged on the next tick
      await routeDecision(id, cfg, host, verdict);
      await _commitPush(`[${host}] route ${id}`);
    });
  };
  if (primary) {
    const toRoute = [...pendingRoute.splice(0), ...list(P("decisions", "open")).map((p) => readDoc(p).meta)
      .filter((m) => !m.held && m.kind !== "proposals").map((m) => m.id)];
    const shortIds: string[] = [], longIds: string[] = [];
    for (const id of new Set(toRoute)) {
      const f = P("decisions", "open", `${id}.md`);
      if (!existsSync(f) || judgingIds.has(id)) continue;
      const { meta } = readDoc(f);
      (judgeShortCircuits(meta, cfg) ? shortIds : longIds).push(id);
    }
    // short-circuited cards (merge/reply/menu/config, shadow judge disabled) route immediately with no LLM call
    for (const id of shortIds) await routeCard(id);
    const pendingLong: string[] = [];
    for (const id of longIds) if (!judgingIds.has(id)) { judgingIds.add(id); pendingLong.push(id); }
    const routeLong = async () => {
      for (const id of pendingLong) {
        try { await routeCard(id); }
        catch (e) { console.error(`route ${id} failed`, e); }
        finally { judgingIds.delete(id); }
      }
    };
    const needPlan = hasUnplannedInbox();
    if (background) {
      // slow LLM planner and non-short-circuited judge calls must never delay claiming work in this tick;
      // wake the daemon only when the planner actually stamped tasks, or a failed/idle tick would spin nap() forever
      if (needPlan) void track(planInbox(cfg, host).then((n) => { if (n > 0) wakeDaemon(); }).catch((e) => console.error("planInbox failed", e)));
      if (pendingLong.length) void track(routeLong());
    } else {
      const slow: Promise<unknown>[] = [routeLong()];
      if (needPlan) slow.push(planInbox(cfg, host).then((n) => { if (n > 0) wakeDaemon(); }));
      await Promise.all(slow);
    }
  }
  // resource governor: disk first, then adaptive parallelism. Low disk still cleans before claiming; healthy background
  // ticks defer cleanup until after work is claimed so a slow scan never delays starting tasks.
  const busyRepos = new Set(list(P("tasks", "active"), /^T-.*\.md$/).map((p) => readDoc(p).meta)
    .filter((m) => m.claimed_by === host && m.repo).map((m) => resolve(m.repo.replace(/^~/, homedir()))));
  const diskLow = sample(cfg).diskFreeGB < (cfg.resources?.disk_min_gb ?? 30);
  if (diskLow || !background) await ensureDisk(cfg, host, busyRepos, (t) => notify(t, cfg));
  const open = openTaskIds();
  const inUse = (id: string) => open.has(id) || runningIds.has(id); // a run being parked is in no folder for a moment
  void reapTaskTmp(inUse);
  void reapLeftovers((id) => !inUse(id) && taskClosed(id)).then((ended) => {
    if (ended.length) journal(host, `🧹 ended ${ended.length} processes that closed tasks left running (${describeLeftovers(ended)})`);
  });
  const queuedNow = list(P("tasks", "inbox"), /^T-.*\.md$/).length;
  const jobs: Promise<void>[] = [];
  const tried = new Set<string>(); // ids whose claim failed this tick: the next pick skips them
  let failedClaims = 0;
  const queued = queuedNow;
  const coordinatorOnly = workerDisabled(cfg);
  let stall = ""; // why this tick started nothing, for the journal below
  for (;;) {
    if (draining || coordinatorOnly) break; // stopping or coordinator-only host: start nothing new
    const s = sample(cfg);
    const max = allowedParallel(s, cfg, getRunning(), settling(runStarted.values()));
    if (getRunning() >= max) { stall = `${L("resources", "资源")}: ${getRunning()} running, ${max} allowed (mem free ${s.memFreePct}%, disk ${s.diskFreeGB}GB, load ${s.load1}/${s.cores}${s.ownerActive ? L(", owner at this Mac", "，老板正在用这台机器") : ""})`; break; }
    if (!pickAccount(cfg, AGENT_CLIS.filter((c) => hostAllowsCli(cfg, c) && which(c)))) { stall = L("no usable AI account", "没有可用的 AI 账户"); break; }
    if ((await githubStarved(cfg)).starved && list(P("tasks", "inbox"), /^T-.*\.md$/).every((p) => GH_HEAVY.has(readDoc(p).meta.agent))) { stall = L("GitHub quota too low for these agents", "GitHub 配额过低，跑不了这些 agent"); break; }
    const excl = getRunning() > 0 ? exclusiveRunning(host, runningIds) : null;
    if (excl) { stall = L(`exclusive task ${excl} running`, `独占任务 ${excl} 运行中`); break; }
    const lease = leaseHeld();
    if (lease) { stall = L(`a benchmark is measuring (pid ${lease.pid})`, `基准测量进行中（pid ${lease.pid}）`); break; }
    // the account check depends only on the task's CLIs and member policy: ask once per kind, not per queued task
    // (on macOS a parked subscription's check starts a `security` process)
    const startable = new Map<string, boolean>();
    const canStart = (m: Record<string, string>) => {
      const k = JSON.stringify([allowedClis(m, cfg), cliPolicy(m, cfg)]);
      if (!startable.has(k)) startable.set(k, !!taskAccount(cfg, m));
      return startable.get(k)!;
    };
    const benchBusy = getRunning() > 0 && benchTasks(host, runningIds).length >= benchSlots(cfg);
    // a task still running here can be queued again by a host that thinks this one is offline: never start it twice
    // An excluded exclusive task waits until the tasks started after it finish; its claim just failed anyway.
    const untried = (m: Record<string, string>) => !tried.has(m.id);
    const t = pickTask(cfg, pressureOf(s), canRunHeavy(s, cfg, getRunning()), getRunning(), (m) => !runningIds.has(m.id) && untried(m) && (wake?.mayStart(m) ?? true) && !heldForOwner(s, cfg, m) && canStart(m), benchBusy);
    if (!t && tried.size) break; // keep the "could not claim" stall below
    if (!t && wake?.justWoke()) { stall = L("this machine has just woken from sleep; it starts queued tasks once it stays awake", "本机刚从睡眠中醒来，保持清醒后才启动排队的任务"); break; }
    if (!t && s.ownerActive && pickTask(cfg, pressureOf(s), canRunHeavy(s, cfg, getRunning()), getRunning(), (m) => heldForOwner(s, cfg, m))) { stall = L("the queued tasks wait until the owner has left this Mac for ten minutes", "排队的任务要等老板离开这台机器十分钟后再开始"); break; }
    if (!t && getRunning() === 0 && pickTask(cfg, pressureOf(s), canRunHeavy(s, cfg, getRunning()), getRunning())) { stall = L("no usable AI account for the queued tasks' CLIs", "排队任务允许的 CLI 在本机都没有可用账户"); break; }
    if (!t) { stall = getRunning() > 0 ? L("no queued task this host can run now (an exclusive task may be waiting for this host to drain)", "队列里没有本机现在能跑的任务（可能有独占任务在等本机空闲）") : L("no queued task this host can run now", "队列里没有本机现在能跑的任务"); break; }
    const active = await claim(t, host);
    if (!active) {
      // One task that cannot be claimed must not hold up the rest of the queue. When the Hub itself is failing every
      // claim fails, so stop after two to keep the request count of such a tick where it was.
      tried.add(basename(t, ".md"));
      stall = L(`could not claim ${[...tried].join(", ")}`, `无法领取 ${[...tried].join("、")}`);
      if (++failedClaims >= 2) break; // counted apart from tried: a file named apart from its id is picked again
      continue;
    }
    setRunning(getRunning() + 1);
    const tid = basename(active, ".md");
    runningIds.add(tid);
    const job = processTask(active, cfg, host)
      .catch((e) => { console.error(e); journal(host, `💥 worker crashed on ${active}: ${e}`); })
      .finally(() => { setRunning(getRunning() - 1); runningIds.delete(tid); runStarted.delete(tid); cancelled.delete(tid); });
    jobs.push(job);
  }
  // Healthy background disks clean up after claiming instead of before.
  if (!diskLow && background) void track(ensureDisk(cfg, host, busyRepos, (t) => notify(t, cfg)).catch((e) => console.error("ensureDisk failed", e)));
  // A fleet that holds work and starts none must leave a trace: on 2026-11-24 four tasks waited 10 h while every tick
  // started nothing and the journal recorded only routine skips, so the blocking gate took a manual dig to identify.
  if (!jobs.length && !draining && (getRunning() === 0 || /\b0 allowed\b|\b0 个名额\b/.test(stall))) noteStall(host, stall, queued);
  if (!background) await Promise.all(jobs);
}

/** The gate a stall belongs to, with live figures blanked. The resource line embeds mem/disk/load, which change every
 *  tick, so comparing the full text throttled nothing: on 2026-12-02/03 a disk below the hard floor wrote 630 of 832
 *  journal lines as the same "none started" line. Pure, so it is testable. */

/** Sleep of this host, for what a machine that has just woken should not start (backend/src/stall.ts). Only the daemon keeps it. */
let wake: WakeWatch | undefined;

/** Journal a tick that started nothing while tasks wait, at most once an hour per reason (T-2406). */
let lastStall = "", lastStallAt = 0;
function noteStall(host: string, stall: string, queued: number) {
  if (!stall || !queued) return;
  const now = Date.now();
  const key = stallKey(stall);
  if (key === lastStall && now - lastStallAt < 3_600_000) return;
  lastStall = key; lastStallAt = now;
  journal(host, L(`⏸ ${queued} task(s) queued, none started: ${stall}`, `⏸ ${queued} 个任务在排队，一个都没启动：${stall}`));
}

/** `noop run`: the daemon in the foreground. A service manager (e.g. `brew services`) runs this; Noop registers no
 *  service of its own. */
export async function foreground(cfg: Cfg) {
  return daemon(cfg);
}

/** The owner cancelled a task or marked it done: stop its run here, close it with its sub-tasks and open cards. */
export const closeTask = (host: string, tid: string, done = false) => locked(async () => {
  await _pull();
  const where = ["inbox", "waiting", "blocked", "proposed", "active"].find((d) => existsSync(P("tasks", d, `${tid}.md`)));
  if (!where) return "not found";
  const f = P("tasks", where, `${tid}.md`);
  const { meta, body } = readDoc(f);
  if (where === "active" && meta.claimed_by && meta.claimed_by !== host) return `running on ${meta.claimed_by}`;
  if (runningIds.has(tid)) { cancelled.add(tid); steered.delete(tid); } // with no run alive the mark would drop the next one after a reopen
  agentProcs.get(tid)?.kill("SIGTERM");
  if (done) writeDoc(P("tasks", "done", `${tid}.md`), { ...meta, claimed_by: undefined, finished: now(), wake_at: undefined },
    `${body}\n\n## Done ${now()}\nThe owner marked this task done (finished it himself).\n`);
  else writeDoc(P("tasks", "rejected", `${tid}.md`), { ...meta, claimed_by: undefined, cancelled: now(), wake_at: undefined },
    `${body}\n\n## Cancelled ${now()}\nThe owner cancelled this task.\n`);
  unlinkSync(f);
  for (const kid of (meta.children ?? "").split(",").filter(Boolean)) { // its sub-tasks go with it
    const k = ["inbox", "waiting", "blocked", "proposed"].find((d) => existsSync(P("tasks", d, `${kid}.md`)));
    if (!k) continue;
    const kd = readDoc(P("tasks", k, `${kid}.md`));
    if (done) writeDoc(P("tasks", "done", `${kid}.md`), { ...kd.meta, finished: now() }, `${kd.body}\n\n## Done ${now()}\nParent ${tid} was marked done by the owner.\n`);
    else writeDoc(P("tasks", "rejected", `${kid}.md`), { ...kd.meta, cancelled: now() }, `${kd.body}\n\n## Cancelled ${now()}\nParent ${tid} was cancelled.\n`);
    unlinkSync(P("tasks", k, `${kid}.md`));
  }
  for (const d of list(P("decisions", "open"))) { // its open cards go too: nothing is left to answer
    const dd = readDoc(d);
    if (dd.meta.task !== tid) continue;
    writeDoc(P("decisions", "closed", basename(d)), { ...dd.meta, answer: done ? L("Done", "已完成") : L("Cancelled", "已取消"), answered_by: "owner(app)", answered: now() },
      `${dd.body}\n## Closed (owner)\nTask ${tid} was ${done ? "marked done" : "cancelled"} by the owner.\n`);
    unlinkSync(d);
  }
  journal(host, done ? L(`✅ ${tid} marked done by you`, `✅ ${tid} 你已标记为完成`) : L(`🛑 ${tid} cancelled as you asked`, `🛑 ${tid} 已按你的要求取消`));
  await _commitPush(`[${host}] ${done ? "finish" : "cancel"} ${tid}`);
  return done ? "done" : "cancelled";
});

/** The daemon's first push. The heartbeat goes up with the "daemon started" journal line: both share one lazy-push slot
 *  (sync.ts), so a journal-only push would delay the machine's first appearance in the web client by several minutes. */
export async function announceStart(cfg: Cfg, awakeNote: string, push: (msg: string) => Promise<unknown> = _commitPush) {
  const host = hostName(cfg);
  await locked(async () => {
    await _pull();
    let stats: ReturnType<typeof sample> | undefined;
    try { stats = sample(cfg); } catch {} // a failed resource probe must not block the first heartbeat
    heartbeat(cfg, getRunning(), stats);
    journal(host, `🟢 daemon started (${hostCaps(cfg).join(", ")}; ${awakeNote})`);
    await push(`[${host}] up`);
  });
}

/** Serialize owner chat turns: one message's tool context (chatNow) must never leak into a concurrent message. */
export function serializeAsync<T extends (...args: any[]) => Promise<any>>(fn: T): T {
  let chain: Promise<void> = Promise.resolve();
  return ((...args: any[]) => {
    const run = chain.then(() => fn(...args));
    chain = run.then(() => {}, () => {});
    return run;
  }) as T;
}

async function daemon(cfg: Cfg) {
  const host = hostName(cfg);
  const every = (cfg.host?.tick_seconds ?? 60) * 1000;
  try { resetAgents(); } catch {} // the previous daemon's agents are gone; their pids may be anything now
  console.log(`hub daemon on ${host} caps=${hostCaps(cfg).join(",")} tick=${every / 1000}s parallel≤${cfg.host?.max_parallel ?? "cores/3"}`);
  onSettingsSaved((summary) => locked(async () => {
    await _pull();
    journal(host, `⚙️ owner changed settings: ${summary}`);
    await _commitPush(`[${host}] settings: ${summary.slice(0, 60)}`);
  }));
  if (isPrimary(cfg, host)) startCloudBridge(cfg);
  else stopWorkerBridge = startWorkerBridge(cfg, () => { clearPullDebounce(); wakeDaemon(); });
  // a merge the owner has to look at again; what Noop settles by itself shows on the PR only
  if (isPrimary(cfg, host)) startMergeQueue({ onNotice: (text) => { appendEvent({ from: "hub", kind: "notice", text }); } });
  superviseTerm(host, { load: loadConfig }); // remote terminal in Home: where config.local.toml or the owner (Settings → Machines) switched it on (src/term.ts)
  superviseScreen(host, { load: loadConfig }); // WebRTC remote screen control via noop-screen sidecar (src/screen.ts)
  // optional Slack watch (Settings → Slack): one Socket Mode connection, no AI until a message concerns the owner (src/slack.ts)
  if (isPrimary(cfg, host)) superviseSlack(host, (fn) => locked(async () => { await _pull(); if (fn() !== null) await _commitPush(`[${host}] slack batch`); }));
  // optional Discord community watch (Settings → Discord): one Gateway connection, no AI until a watched channel speaks (src/discord.ts)
  if (isPrimary(cfg, host)) discord.superviseDiscord(host, (fn) => locked(async () => { await _pull(); if (fn() !== null) await _commitPush(`[${host}] discord batch`); }));
  const appendFollowUp = (tid: string, text: string, answersCard = true) => locked(async () => {
    await _pull();
    for (const dir of ["inbox", "active", "waiting", "blocked", "done", "failed"]) {
      const f = P("tasks", dir, `${tid}.md`);
      if (!existsSync(f)) continue;
      const { meta } = readDoc(f);
      // waiting on the owner's card: what they write on the task is their answer to it
      if (dir === "blocked" && meta.decision && existsSync(P("decisions", "open", `${meta.decision}.md`))) {
        if (!answersCard) return "";
        answerFromChat(String(meta.decision), text, false);
        return String(meta.title ?? tid);
      }
      if (!answersCard && (dir === "blocked" || dir === "done" || dir === "failed")) return "";
      if (dir === "blocked" || dir === "done" || dir === "failed") { // a task is a conversation: talking to a finished one continues it, under the same id
        reopenTask(f, text);
        journal(host, `💬 ${tid} reopened by owner: ${text.slice(0, 80)}`);
        await _commitPush(`[${host}] reopen ${tid}`);
        // event-driven: a reopened task may be deterministic (fast-planned) and still needs the daemon to wake
        queueMicrotask(() => void planInbox(cfg, host).then(() => wakeDaemon()).catch(() => {}));
        return String(meta.title ?? tid);
      }
      addFollowUp(f, text, dir === "waiting"); // a waiting one is acted on now, not when its wait ends
      journal(host, `💬 ${tid} owner added${dir === "waiting" ? " (woken from waiting)" : ""}: ${text.slice(0, 80)}`);
      await _commitPush(`[${host}] chat follow-up ${tid}`);
      if (dir === "waiting") wakeDaemon();
      if (dir === "active") steerRunningTask(tid);
      return String(meta.title ?? tid);
    }
    return "";
  });
  setPrTaskTalk(async (tid, text) => !!(await appendFollowUp(tid, text, false)));
  setCancelTask((tid, done) => closeTask(host, tid, done));
  // A new task from the owner's chat (created by the chat brain, or by create_task over MCP). It carries the channel's
  // recent conversation and the task it continues, so terse follow-ups ("不行，…", "这个细节记下来") keep their meaning.
  let chatNow: { text: string; chat: string[]; reply?: string; thread?: boolean; channel?: string } | null = null; // the owner message the brain is handling
  const createOwnerTask = (op: { title: string; details?: string; repo?: string; agent?: string; follows?: string; channels?: unknown[] }) => locked(async () => {
    await _pull();
    const m = chatNow;
    const prev = op.follows ?? (m?.reply && !["inbox", "active", "waiting"].some((d) => existsSync(P("tasks", d, `${m.reply}.md`))) ? m.reply : undefined);
    const prevFile = prev ? ["done", "failed", "rejected", "blocked", "inbox", "active", "waiting"].map((d) => P("tasks", d, `${prev}.md`)).find(existsSync) : undefined;
    const asked = m ? `The owner (CEO) said in chat:\n\n> ${m.text.replace(/\n/g, "\n> ")}\n` : "The owner asked for this through Noop's MCP connector.\n";
    const context = m && (m.chat.length || m.reply)
      ? (m.reply ? `\nThe owner wrote this as a reply to the team's message about ${m.reply}.\n` : "") +
        `\n## The channel just before this message\nThe owner writes tersely: words like ${L(`"this", "no", "that detail", "always do this"`, `"this", "不行", "这个细节", "以后都这样"`)} refer to what was just said here.\n\n${m.chat.map((l) => `- ${l}`).join("\n")}\n`
      : "";
    const cont = prevFile && prev ? `\nThis continues ${prev} (${basename(dirname(prevFile))}): read tasks/${basename(dirname(prevFile))}/${basename(prevFile)} for what was done and how. If the owner is correcting that result, fix it; if they say to remember something (${L(`"note this", "always do this"`, `"记录下来", "以后都这样"`)}), write it as a durable rule/memory for the agent and kind of work it concerns, not just in this task.\n` : "";
    // said inside a channel: the task belongs to it and its results go back there
    const assignedChannels = [...new Set([...(m?.channel ? [m.channel] : []), ...resolveChannels(op.channels)])].join(",");
    const id = newTask(op.title.slice(0, 80), `${asked}${op.details ? `\n## What the chat understood\n${op.details}\n` : ""}${op.repo ? `\nRepo: ${op.repo}\n` : ""}${context}${cont}\nHandle it like a capable chief of staff (see your profile: "Owner requests").`,
      { agent: op.agent ?? "lead", source: m ? "owner@chat" : "owner@mcp", priority: "high", extra: { origin: "owner", ...(m?.channel ? { origin_channel: m.channel } : {}), ...(assignedChannels ? { channels: assignedChannels } : {}), ...(op.repo ? { repo: op.repo } : {}), ...(prevFile && prev ? { follows: prev } : {}) } });
    journal(host, `💬 ${id} from owner ${m ? "chat" : "MCP"}${prevFile ? ` (follows ${prev})` : ""}: ${op.title.slice(0, 80)}`);
    await _commitPush(`[${host}] chat ${id}`);
    // plan it now and wake the loop, so an idle machine starts it within seconds instead of after the next tick or two
    queueMicrotask(() => void planInbox(cfg, host).then(() => wakeDaemon()).catch(() => {}));
    return { ok: true, id, ...(prevFile ? { follows: prev } : {}) };
  });
  const store = localStore({
    status: hubStatus, feed: () => feed("", 2000), github: githubItem,
    uiGuide: (names) => uiGuide(names),
    workDirs: () => workDirsView(loadConfig(), host),
    models: () => {
      const c = loadConfig();
      return modelConfigView(c, accountsInfo(c).flatMap((a) => [...(a.state === "cooldown" ? [{ cli: a.cli, until: a.until }] : []), ...(a.cooling_models ?? []).map((m) => ({ cli: a.cli, model: m.model, until: m.until }))]));
    },
    acts: {
      ...dataActs(host),
      // said on a task's page: it stays in that conversation, however the model read it
      create_task: async (op) => {
        const m = chatNow;
        const title = m?.thread && m.reply ? await appendFollowUp(m.reply, m.text) : "";
        return title ? { ok: true, id: m!.reply, title } : createOwnerTask(op);
      },
      amend_task: async (op) => { const title = await appendFollowUp(op.id, op.text); return title ? { ok: true, id: op.id, title } : { ok: false, error: `${op.id} cannot be continued` }; },
      cancel_task: async (op) => { const r = await cancelTask(op.id); return { ok: r === "cancelled", id: op.id, result: r }; },
      propose_model_config: async (op) => { const res = proposeModelConfig(op, host); if (res.ok && res.card) wakeDaemon(); return res; },
      propose_work_dirs: async (op) => { const res = proposeWorkDirs(op, host, loadConfig(), knownHostNames(host)); if (res.ok && res.card) wakeDaemon(); return res; },
      answer_decision: async (op) => {
        const open = existsSync(P("decisions", "open", `${op.id}.md`));
        if (isConfigCard(op.id)) return { ok: false, error: `${op.id} changes settings: only the owner answers it, on the card itself` };
        // what the owner pressed on an agent's card is never an approval: the agent wrote that card (docs/genui.md)
        if (chatNow && isCardReply(chatNow.text)) return { ok: false, error: `a reply from an interactive card never answers ${op.id}: the owner answers it on its own decision card` };
        answerFromChat(op.id, op.answer, !open);
        return { ok: true, id: op.id, ...(open ? {} : { amended: true }) };
      },
      send_message: async (op) => { await handleOwnerMessage(op.text, op.reply_to); return { ok: true }; },
    },
  });
  setApplyOp((op) => runTool(store, op?.tool, op));
  // Dynamic multi-CLI chat model (fallbacks.chat): reloads settings on every message and falls back across accounts and CLIs.
  const model = new ChatBrainModel();
  stopChatModel = () => model.shutdown();
  if (isPrimary(cfg, host)) model.warm(systemPrompt());
  if (isPrimary(cfg, host)) startServer(cfg, serializeAsync(async (text: string, ctx: { reply?: string; answered?: string; sentAt?: string; thread?: boolean; channel?: string }) => {
    const { reply, answered, sentAt, thread, channel } = ctx;
    const got = Date.now();
    const room = channel ? channels().find((c) => c.slug === channel) : undefined;
    const m = { text, replyTo: reply, answered, chat: recentChat(text, { channel }), sentAt, ...(room ? { channel: { slug: room.slug, name: room.name, goal: room.goal } } : {}) };
    chatNow = { text, chat: m.chat, reply, thread, channel: room?.slug };
    const post = (r: string, ref?: string) => appendEvent({ from: "hub", kind: "system", text: r.slice(0, 2000), ...(ref ? { ref } : {}), ...(thread ? { thread } : {}), ...(room ? { channel: room.slug } : {}) });
    let out: BrainOut;
    try {
      out = await think(m, store, model, post);
      // out of rounds with no reply and nothing done (only lookups): the message would vanish, so it becomes work
      // or no reply, nothing done and more than an acknowledgement ("ok", "好的"): silence would lose the request
      if (!out.reply && !out.calls.some((c) => isWrite(c.tool) && c.ok) && (out.rounds >= 4 || !isAck(text))) throw new Error("no answer");
    } catch (err) {
      // no model (CLI missing, logged out, quota, timeout): the message still becomes work, never lost, never guessed onto some
      // other task. The owner is told where it went; the reason goes to the journal and brain.jsonl (stderr is not visible)
      console.error(`chat brain: ${err}`);
      const routed = await routeWithoutModel(store, { text, reply, why: err });
      post(routed.note, routed.id);
      await locked(async () => {
        await _pull();
        journal(host, L(`⚠️ chat assistant unavailable (${routed.why}); the owner's message went to ${routed.id ?? "no task"}`, `⚠️ 聊天助手不可用（${routed.why}）；owner 的消息已交给 ${routed.id ?? "无任务"}`));
        await _commitPush(`[${host}] chat assistant unavailable`);
      });
      out = { reply: routed.note, calls: [{ tool: "fallback", args: {}, ok: routed.ok, error: routed.why, result: { id: routed.id, amended: routed.amended } }], rounds: 0, ms: { model: [], total: Date.now() - got }, fallback: true };
    } finally { chatNow = null; }
    logBrain(m, out, got);
  }));
  // an answer is handled as it comes in, not after the planner and the judge of the current tick are done
  if (isPrimary(cfg, host)) onAnswer(() => void track(handleReplies(loadConfig(), host).then(wakeDaemon).catch((e) => console.error("answer failed", e))));
  startScopes(); // before the recovery below: it ends agents a killed daemon left running
  await locked(async () => { // recover tasks this host was running when it died/restarted
    await _pull();
    guardMemory(host, { full: true }); // a crash may have zero-filled a memory file: restore it before anything reads it
    for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
      const { meta, body } = readDoc(p);
      if (!meta.id || meta.claimed_by !== host) continue;
      // the note goes in meta (shown to the agent, not to the owner as part of the request)
      writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined, requeued: now(),
        requeue_note: `Requeued after daemon restart on ${host}; check for partial work.` }, body);
      unlinkSync(p);
      journal(host, `♻️ requeued ${meta.id} after restart`);
    }
    await _commitPush(`[${host}] recover`);
  });
  // a worker host must not sleep while the daemon runs; the result is in the start line so every host's state is visible
  wake = new WakeWatch();
  wake.start();
  void readHardware(); // the next heartbeats carry it
  let awake = await stayAwake();
  const awakeNote = "how" in awake ? `awake: ${awake.how}` : L(`⚠️ cannot keep this host awake: ${awake.error}`, `⚠️ 无法阻止本机睡眠：${awake.error}`);
  await announceStart(cfg, awakeNote);
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void drainAndExit("stop", host));
  // a stray rejection (a voided notify) used to kill the process → systemd restart → running work requeued
  process.on("unhandledRejection", (e) => console.error("unhandled rejection", e));
  process.on("uncaughtException", (e) => console.error("uncaught exception", e));
  let failures = 0, failureNoticedAt = 0;
  // Model catalogs are discovered locally only; startup does a full stale pass, the loop staggers one CLI at a time.
  const modelsFile = join(HOME_DIR, "run", "models.json");
  let modelsCheckedAt = Date.now();
  void refreshModelCatalogs(modelsFile).catch((e) => console.error("model refresh", e));
  for (;;) {
    if (Date.now() - modelsCheckedAt >= 8 * 60_000) {
      modelsCheckedAt = Date.now();
      void refreshModelCatalogs(modelsFile, { maxStale: 1 }).catch((e) => console.error("model refresh", e));
    }
    const c = loadConfig();
    // restore the sleep block if its helper was killed; report only a change, never every tick
    const was = awake;
    awake = await stayAwake();
    if ("error" in awake && !("error" in was)) journal(host, L(`⚠️ lost the sleep block: ${awake.error}`, `⚠️ 阻止睡眠失效：${awake.error}`));
    if ("how" in awake && "error" in was) journal(host, `☕ awake again: ${awake.how}`);
    if (adoptCloudUrl(c.cloud?.url)) journal(host, `☁️ hub moved: now syncing with ${c.cloud.url}`);
    await locked(() => guardMemory(host)); // damage sync reported since the last tick; the daily memory snapshot
    if (!draining) void usageHeartbeat(c).catch(() => null);
    void watchSimulator(hostCaps(c).includes("ios"), (fault) => journal(host, fault ? `📵 ios paused on this machine: ${fault}` : "📱 ios is back: simctl answers again")).catch((e) => console.error("simulator probe", e));
    try { await tick(c, true); failures = 0; } catch (e) {
      console.error("tick failed", e);
      if (++failures >= 3 && Date.now() - failureNoticedAt > 60 * 60_000) {
        failureNoticedAt = Date.now();
        const detail = String((e as Error)?.stack ?? e).replace(/\s+/g, " ").slice(0, 500);
        journal(host, L(`💥 ${failures} consecutive tick failures on ${host}: ${detail}`, `💥 ${host} 连续 ${failures} 次 tick 失败：${detail}`));
        void notify(L(`${host} had ${failures} consecutive tick failures; check the service log on that machine.`,
          `${host} 连续 ${failures} 次 tick 失败，请检查该机器的服务日志。`), c, { kind: "notice", from: `hub@${host}` }).catch(() => {});
      }
    }
    await nap(every);
  }
}

/** Tell the owner once per daemon (and again if it gets worse) that this machine's clock is wrong: heartbeats are already
 *  stamped in server time, but task and journal times from this machine stay off until the clock is fixed (T-12561). */
function warnClockSkew(host: string) {
  const skew = clockSkewMs();
  if (Math.abs(skew) < CLOCK_WARN_MS || Math.abs(skew) < 2 * Math.abs(skewWarned)) return;
  skewWarned = skew;
  journal(host, L(`⏰ this machine's clock is ${skewText(skew)} compared with the server: sync its system time`, `⏰ 本机时钟比服务器${skew > 0 ? "慢" : "快"}了 ${skewText(skew).replace(/^\w+ by /, "")}，请同步系统时间`));
}
