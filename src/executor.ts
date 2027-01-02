import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";import { type Cfg, P, _commitPush, _pull, agentName, asText, claim, atFollowupLimit, fileId, hostAllowsCli, journal, list, locked, newTask, now, optText, isBench, readDoc, reconcileMoved, remember, which, writeDoc } from "./core";import { openCardIds, openDecision, returnIncomplete, ownerAnswered, ownerPickedMenu } from "./decisions";import { notify } from "./notify";
import { type Brief, briefFor } from "./briefing";import { taskMarkEnv } from "./leftovers";import { taskTmpEnv } from "./tasktmp";import { KILLED, RUN_LIMIT, STALLED, type Result, type RunAgentOutcome, type RunLimits, agentProcs, buildPrompt, codexSkillNames, deadlinePrompt, hasResultBlock, isCliFailure, parseResult, runAgent, runLimits, supportsResume } from "./runner";import { RULES_FILE, loadedRules, writeRules } from "./rules";import { answersFollowUp, CHECKPOINT_NOTE, isNoChangeRoutine, MAX_WAKES, moveTarget, sameWaitAgain, tooManyWakes, VERIFY_CAP, waitMeta, waitReason } from "./waits";import { budget, sample } from "./resources";import { basename, join, resolve } from "node:path";import { evolutionMetrics } from "./metrics";
import { githubStarved } from "./github";import { localAttachments } from "./server";import { cloudMedia } from "./cloud";import { addTaskPrs } from "../cloud/src/tools";import { L, cliName, allowedClis, executionModel, failoverAllowed, knownWorkers, normalizeRequires } from "./core";import { resultCard } from "./genui";import { withBlock } from "../app/genui";import { accountEnv, classify, classifyFor, cliUnavailable, failoverAccount, networkBlocked, reportFailure, reportNetworkBlock, resolvedModel as resolveModelName, taskAccount } from "./accounts";
import { approvalPrompt } from "./gates";import { channels, resolveChannels, taskChannels } from "./channels";import { taskWorkspace } from "./workspaces";import { acquireCargoTarget, hasCargoProject, releaseCargoTarget, sccacheEnv } from "./build-cache";import { parkedWaitBase } from "./waits-runner";
import { getRunning, track } from "./runtime-state";

// ------------------------------------------------------------------ task processing
export const pendingRoute: string[] = [];
export const judgingIds = new Set<string>(); // decision-card judge calls in flight across ticks
export const cancelled = new Set<string>(); // tasks the owner cancelled while their agent ran // decisions opened by workers, routed by the next tick
export async function processTask(path: string, cfg: Cfg, host: string) {
  let { meta, body } = readDoc(path);
  runStarted.set(meta.id, meta.started);
  /** What the owner added to the task since `body` was read (addFollowUp, amendDecision). Everything that puts the task back
   *  takes this in, inside its `locked` section and after its pull: writing `body` alone drops their words without a trace. */
  const ownerAdded = (): string => {
    const file = [path, P("tasks", "inbox", `${meta.id}.md`)].find(existsSync);
    const latest = file ? readDoc(file).body : body;
    const added = latest.startsWith(body) ? latest.slice(body.length) : "";
    if (CORRECTION.test(added)) delete meta.gate_override; // they changed an answer: its approval is gone, as for a queued task
    return added;
  };
  const wanted = allowedClis(meta, cfg);
  const installed = (c: string) => hostAllowsCli(cfg, c) && which(c);
  const crossOk = failoverAllowed(meta, cfg);
  const first = taskAccount(cfg, meta, installed); // the rule the picker checked before claiming
  const agent = meta.agent || "lead";
  if (!first) { // an account parked between the pick and now → put it back, don't fail it
    await locked(async () => {
      body += ownerAdded();
      writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined }, body);
      if (existsSync(path)) unlinkSync(path);
      await _commitPush(`[${host}] requeue ${meta.id} (no AI account available)`);
    });
    return;
  }
  // the recovery note (meta.requeue_note) reaches the agent, but never becomes part of the owner's request text
  let acct: NonNullable<typeof first> = first;
  let cli = acct.cli, out = "", res!: ReturnType<typeof parseResult>, checkpointed = false;
  // a repo task works in its own worktree under ~/.noop/work, never in the owner's checkout
  const ghPromise = githubStarved(cfg);
  const metricsPromise = agent === "architect" ? locked(async () => evolutionMetrics(meta.source)) : Promise.resolve(undefined);
  const [cwd, metrics] = await Promise.all([
    taskWorkspace(meta, cfg, P(), (line) => journal(host, `⚠️ ${meta.id} ${line}`)),
    metricsPromise,
  ]);
  const skipSnapshot = isReadOnlyTask(meta, cfg);
  const cargoLease = cfg.resources?.shared_cargo_target !== false && (meta.repo || hasCargoProject(cwd))
    ? acquireCargoTarget(meta.repo || basename(cwd), meta.id, cfg) : null;
  const cargoEnv: Record<string, string> = { ...sccacheEnv(cfg), ...(cargoLease && !process.env.CARGO_TARGET_DIR ? { CARGO_TARGET_DIR: cargoLease.dir } : {}) };
  const cargoPreconfigured = [
    cargoLease && !process.env.CARGO_TARGET_DIR ? "CARGO_TARGET_DIR" : "",
    cargoEnv.RUSTC_WRAPPER ? "RUSTC_WRAPPER=sccache" : "",
  ].filter(Boolean);
  let capturedSessionId: string | undefined;
  const clearSession = () => {
    capturedSessionId = undefined;
    for (const k of SESSION_KEYS) delete meta[k];
  };
  const addedRunning = !runningIds.has(meta.id);
  if (addedRunning) runningIds.add(meta.id);
  try {
  const promptMeta = { ...meta, workspace: cwd };
  const recoveryNote = meta.requeue_note ? `\n\n> ${meta.requeue_note}\n` : "";
  const metricsNote = metrics ? `\n\nFleet metrics for this run, computed at task start. Use this snapshot for the current analysis:\n\`\`\`json\n${JSON.stringify(metrics, null, 2)}\n\`\`\`` : "";
  let hopNote = "";
  let unclassified: { cli: string; out: string; model: string; account: string } | null = null; // an earlier CLI failed before a result; counts if the next CLI hits quota
  const tried = new Set<string>(); // accounts this run already used, so a broken CLI cannot bounce the run back to itself
  const acctKey = (a: { cli: string; name: string }) => `${a.cli}\0${a.name}`;
  const interrupted = () => cancelled.has(meta.id) || steered.has(meta.id);
  let failHops = 0, steers = 0, steeredResume = false;
  for (;;) { // quota / login trouble or a CLI that dies before a result: switch account or CLI on this host instead of waiting it out
    if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled before this hop: do not start it
    cli = acct.cli;
    const resolvedModel = resolveModelName(cfg, cli, executionModel(cfg, cli, meta));
    const model = resolvedModel || "default";
    meta.cli_used = cli; meta.model = model; meta.account = acct.name;
    let coldAttachPromise: Promise<string> | null = null;
    let allowResume = false;
    await locked(async () => {
      body += ownerAdded(); // this run starts with it
      runningBodyLen.set(meta.id, body.length);
      if (existsSync(path)) writeDoc(path, meta, body); // the app shows which model runs it
      journal(host, `▶ ${meta.id} ${agentName(agent)}/${cli}: ${meta.title}`);
      allowResume = (failHops === 0 && steers === 0) || steeredResume;
      const willResume = allowResume && canResumeSession(meta, { cli, host, cwd, model }, cfg);
      if (!willResume) {
        const snapBody = body;
        coldAttachPromise = localAttachments(snapBody, (p) => cloudMedia(cfg, p));
        coldAttachPromise.catch(() => {}); // handled even if the run is cancelled before it is awaited
      }
      await _commitPush(`[${host}] start ${meta.id}`);
    });
    // Built lazily: a resumed run only rewrites attachments in its new delta, never in the old full body.
    let promptBody = "";
    const coldPromptBody = async () => `${await (coldAttachPromise ?? localAttachments(body, (p) => cloudMedia(cfg, p)))}${recoveryNote}${metricsNote}`;

    const log = P("logs", "runs", `${meta.id}-${Date.now()}-${cli}.log`);
    const gh = await ghPromise;
    const b = budget(sample(cfg), getRunning(), meta.weight === "heavy");
    b.note += gh.note ? `\n${gh.note}` : "";
    if (cargoPreconfigured.length) b.note += `\nShared build cache: ${cargoPreconfigured.join(" and ")} ${cargoPreconfigured.length > 1 ? "are" : "is"} pre-configured for incremental builds; do not manually copy target/ directories.`;
    if (isBench(meta)) b.note += "\nBenchmark task: other tasks may run on this host while you read code and build. Run every timed measurement "
      + "(benchmarks, frame/CPU/memory sampling, before/after runs) as `noop bench -- <command>`: it pauses the other agents on this host "
      + "for that command and resumes them after (at most 20 min per call, `--max <min>` to change). Build first (e.g. "
      + "`cargo bench --no-run`, `cargo build --release`), then measure: never build or edit inside it.";
    const limits = runLimits(cfg);
    const workCfg = limits.checkpointMinutes
      ? { ...cfg, clis: { ...cfg.clis, timeout_minutes: limits.workMinutes } }
      : cfg;
    if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled while preparing this hop: do not launch
    // Claude reads rules.md on its own (~/.claude/CLAUDE.md); a custom command may not, so it gets the rules in the prompt.
    // Rewritten first: a hub file that changed since the last sync would not be found in it, and be sent twice again.
    const claudeRules = () => {
      if (cli !== "claude" || Array.isArray(cfg.clis?.claude?.command)) return { rules: "", systemPromptFile: undefined as string | undefined };
      try { writeRules(); } catch (e) { console.error(`rules.md: ${e}`); }
      const loaded = loadedRules(process.env.CLAUDE_CONFIG_DIR);
      if (loaded) return { rules: loaded, systemPromptFile: undefined };
      try {
        if (existsSync(RULES_FILE)) return { rules: readFileSync(RULES_FILE, "utf8"), systemPromptFile: RULES_FILE };
      } catch {}
      return { rules: "", systemPromptFile: undefined };
    };
    if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // the owner cancelled it while its attachments came down
    const capture = (sid: string) => {
      capturedSessionId = sid;
      meta.session_id = sid;
      meta.session_cli = cli;
      meta.session_host = host;
      meta.session_cwd = cwd;
      meta.session_model = model;
    };
    const runEnv = { ...b.env, ...accountEnv(acct), ...taskTmpEnv(meta.id), ...taskMarkEnv(meta.id), NOOP_AGENT: agent, ...cargoEnv };
    const rb = claudeRules();
    const resumeAllowed = allowResume && canResumeSession(meta, { cli, host, cwd, model }, cfg);
    steeredResume = false;
    if (allowResume && !resumeAllowed && meta.session_id) clearSession();
    if (resumeAllowed) {
      // The delta is sliced from the raw task body (never attachment-rewritten text or prior run notes), then only
      // that new delta gets attachment rewriting and the current budget/recovery notes.
      const start = Number(meta.session_body_len || 0);
      const rawDelta = start > 0 && start <= body.length ? body.slice(start).trim() : "";
      const attachedDelta = rawDelta ? await localAttachments(rawDelta, (p) => cloudMedia(cfg, p)) : "";
      if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled while its attachments came down
      const delta = `${attachedDelta}${recoveryNote}${metricsNote}`.trim();
      const resumeDelta = delta || `Continue ${meta.id}: ${meta.title}. Check the current state and continue from where you left off.`;
      let outcome: RunAgentOutcome | undefined;
      out = await runAgent(cli, buildResumePrompt(resumeDelta, b.note, limits, meta.gate_override ? approvalPrompt(meta.gate_override) : ""), cwd, workCfg, log, !!meta.gate_override, runEnv, true, acct,
        { resumeSessionId: meta.session_id, onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted, onOutcome: (o) => { outcome = o; } });
      if (!interrupted() && resumeRunFailed(out, outcome)) {
        clearSession();
        const coldLog = log;
        promptBody = await coldPromptBody();
        if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled while its attachments came down
        out = await runAgent(cli, buildPrompt({ ...promptMeta, gate_override: meta.gate_override }, `${promptBody}${hopNote}`, cfg, b.note, limits, cli === "codex" ? codexSkillNames(cwd) : undefined, rb.rules), cwd, workCfg, coldLog,
          !!meta.gate_override, runEnv, true, acct, { onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted });
      }
    } else {
      promptBody = await coldPromptBody();
      if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled while its attachments came down
      out = await runAgent(cli, buildPrompt({ ...promptMeta, gate_override: meta.gate_override }, `${promptBody}${hopNote}`, cfg, b.note, limits, cli === "codex" ? codexSkillNames(cwd) : undefined, rb.rules), cwd, workCfg, log, !!meta.gate_override,
        runEnv, true, acct, { onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted });
    }
    if (cancelled.has(meta.id)) { cancelled.delete(meta.id); steered.delete(meta.id); return; } // the owner cancelled it while it ran
    if (steered.delete(meta.id)) {
      if (steers < MAX_MID_RUN_STEERS) {
        steers++;
        await locked(async () => {
          await _pull();
          journal(host, L(`⚡ ${meta.id} steered mid-run with the owner's follow-up; resuming immediately`, `⚡ ${meta.id} 运行中收到老板纠偏/追加，已中止旧轮并立即续跑`));
        });
        if (capturedSessionId && supportsResume(cli) && cfg.clis?.session_resume !== false) {
          meta.session_body_len = String(body.length);
          steeredResume = true;
          hopNote = "";
        } else {
          clearSession();
          steeredResume = false;
          hopNote = "\n\n> The owner redirected this task mid-run (see their latest follow-up above). First check what is already in this workspace (`git status`, `git diff`) and follow their updated instructions.\n";
        }
        continue;
      }
    }
    if (out.includes(RUN_LIMIT)) {
      const partial = parseResult(out.slice(0, out.indexOf(RUN_LIMIT)));
      if (partial.status !== "failed") { res = partial; break; }
      const limitHits = recordRunLimit(meta);
      if (tooManyWakes(limitHits)) {
        res = { status: "failed", summary: L(
          `The task reached its work limit ${limitHits} times; stopped after the ${MAX_WAKES}-resume safety cap`,
          `任务已 ${limitHits} 次达到工作时限；超过 ${MAX_WAKES} 次恢复的安全上限，已停止`,
        ) };
        break;
      }
      if (limits.checkpointMinutes) {
        await locked(async () => {
          ownerAdded(); // only for a revoked approval: their words bring the task back once the checkpoint is saved
          journal(host, L(`💾 ${meta.id} work window ended; saving a checkpoint`, `💾 ${meta.id} 工作窗口结束，开始保存检查点`));
          await _commitPush(`[${host}] checkpoint ${meta.id}`);
        });
        const checkpointLog = P("logs", "runs", `${meta.id}-${Date.now()}-${cli}-checkpoint.log`);
        // the work window moves out by the time the run was paused or the host slept; its checkpoint keeps the full reserve
        const hardAt = Math.max(Date.parse(limits.hardAt), Date.now() + limits.checkpointMinutes * 60_000);
        const remainingMinutes = Math.max(0.1, (hardAt - Date.now()) / 60_000);
        const resumeAt = hardAt + 5 * 60_000;
        const resumeMinutes = Math.max(5, Math.ceil((resumeAt - Date.now()) / 60_000));
        const checkpointCfg = { ...cfg, clis: { ...cfg.clis, timeout_minutes: remainingMinutes } };
        const checkpointSource = promptBody || (promptBody = await coldPromptBody());
        if (cancelled.has(meta.id)) { cancelled.delete(meta.id); return; } // cancelled while its attachments came down
        const checkpointBody = checkpointRecoveryBody(checkpointSource, log, resumeAt, resumeMinutes);
        const checkpointLimits = {
          totalMinutes: remainingMinutes,
          workMinutes: remainingMinutes,
          checkpointMinutes: 0,
          checkpointAt: new Date(hardAt).toISOString(),
          hardAt: new Date(hardAt).toISOString(),
        };
        const checkpointEnv = { ...b.env, ...accountEnv(acct), ...taskTmpEnv(meta.id), ...taskMarkEnv(meta.id), NOOP_AGENT: agent, ...cargoEnv };
        const checkpointSession = capturedSessionId ?? (canResumeSession(meta, { cli, host, cwd, model }, cfg) ? meta.session_id : undefined);
        let checkpointOut: string;
        if (checkpointSession && supportsResume(cli) && cfg.clis?.session_resume !== false) {
          const delta = checkpointRecoveryBody("", log, resumeAt, resumeMinutes).trim();
          let checkpointOutcome: RunAgentOutcome | undefined;
          checkpointOut = await runAgent(cli, buildResumePrompt(delta, b.note, checkpointLimits, meta.gate_override ? approvalPrompt(meta.gate_override) : ""), cwd, checkpointCfg, checkpointLog, !!meta.gate_override, checkpointEnv, true, acct,
            { resumeSessionId: checkpointSession, onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted, onOutcome: (o) => { checkpointOutcome = o; } });
          if (!interrupted() && resumeRunFailed(checkpointOut, checkpointOutcome)) {
            clearSession();
            checkpointOut = await runAgent(cli, buildPrompt({ ...promptMeta, gate_override: meta.gate_override }, checkpointBody, checkpointCfg, b.note, checkpointLimits, cli === "codex" ? codexSkillNames(cwd) : undefined, rb.rules),
              cwd, checkpointCfg, checkpointLog, !!meta.gate_override, checkpointEnv, true, acct, { onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted });
          }
        } else {
          checkpointOut = await runAgent(cli, buildPrompt({ ...promptMeta, gate_override: meta.gate_override }, checkpointBody, checkpointCfg, b.note, checkpointLimits, cli === "codex" ? codexSkillNames(cwd) : undefined, rb.rules),
            cwd, checkpointCfg, checkpointLog, !!meta.gate_override, checkpointEnv, true, acct, { onSessionId: capture, skipSnapshot, systemPromptFile: rb.systemPromptFile, model: resolvedModel, isInterrupted: interrupted });
        }
        if (cancelled.has(meta.id)) { cancelled.delete(meta.id); steered.delete(meta.id); return; }
        const checkpoint = parseResult(checkpointOut);
        const checkpointMove = !!meta.gate_override && typeof checkpoint.move_to === "string" && checkpoint.move_to.trim().replace(/^host:/, "") !== "";
        if (checkpoint.status !== "failed" && (checkpoint.status !== "waiting" || checkpoint.wait_check || checkpointMove)) {
          res = checkpoint;
          checkpointed = true;
          break;
        }
      }
      res = checkpointFallback(meta.id, log);
      checkpointed = true;
      break;
    }
    if (out.includes(STALLED)) { // went quiet and was stopped: run it again from where it got to, up to twice
      const why = out.slice(out.indexOf(STALLED) + STALLED.length).trim();
      const stalls = Number(meta.stalls ?? 0) + 1;
      if (stalls <= 2) {
        await locked(async () => {
          await _pull();
          if (!holdsClaim(meta, host)) return;
          body += ownerAdded();
          writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined, stalls: String(stalls),
            requeue_note: `Your previous run was stopped: ${why}. Continue from where it got to: first check what is already done (branch agent/${meta.id}-*, commits, PRs, comments you posted) and don't redo it. If you are waiting on something slow, return "waiting" instead of sitting idle.` },
            body);
          if (existsSync(path)) unlinkSync(path);
          journal(host, L(`🔁 ${meta.id} stalled and was aborted (${why}), resuming (attempt ${stalls})`, `🔁 ${meta.id} 没有动静被中止（${why}），接着跑（第 ${stalls} 次）`));
          await _commitPush(`[${host}] ${meta.id} stalled, rerun`);
        });
        return;
      }
      res = { status: "failed", summary: L(`${stalls} runs in a row stalled (${why}), no more retries`, `连续 ${stalls} 次运行都卡住没有动静（${why}），已停止重试`) };
      break;
    }
    res = parseResult(out);
    const cliFailure = isCliFailure(out, res); // CLI/API failure, not a task the agent intentionally reported failed
    if (!cliFailure || (hasResultBlock(out) && classifyFor(acct, out) === null)) break; // a valid task result is not a CLI failure
    const failure = classifyFor(acct, out); // quota/auth walls park the account; other CLI failures only switch CLI
    // A network refused by the provider, or a gateway 5xx, follows the same network/gateway for every CLI on this host:
    // switching CLIs would only repeat the wall (and commit a switch per hop). Leave them to the normal retry path.
    if (!failure && (networkBlocked(out) || failureKind(res.summary, out) === "gateway")) break;
    if (!failure) unclassified = { cli, out, model, account: acct.name };
    tried.add(acctKey(acct));
    if (failure) await reportFailure(acct, failure, out, cfg, { model: resolvedModel || undefined }); // puts this account on cooldown / needs-login
    const next: typeof first | null = failHops < 4 ? failoverAccount(cfg, acct, wanted, installed, crossOk, (a) => tried.has(acctKey(a)), meta) : null;
    if (next) {
      const was = `${acct.cli}/${acct.name}`;
      const why = failure === "quota" ? "out of quota" : failure === "auth" ? "needs login" : "failed before a result";
      const whyZh = failure === "quota" ? "额度用完" : failure === "auth" ? "需要登录" : "未返回结果";
      await locked(async () => {
        await _pull();
        journal(host, L(`🔀 ${meta.id} ${was} ${why}, rerunning here with ${next.cli}/${next.name}`, `🔀 ${meta.id} ${was} ${whyZh}，立即改用 ${next.cli}/${next.name} 在本机重跑`));
        await _commitPush(`[${host}] ${meta.id} switch to ${next.cli}`);
      });
      hopNote = `\n\n> Previous attempt on ${was} stopped without a task result (${failure ?? "CLI error"}). First check what is already in this workspace (\`git status\`, \`git diff\`, existing commits/branches) and continue from where it left off without redoing completed work.\n`;
      clearSession();
      acct = next;
      failHops++;
      continue;
    }
    if (!failure) break; // every allowed CLI was tried: leave a CLI failure to the normal retry/failure path
    if (unclassified) { // an earlier CLI failed before a result: count this run through the normal retry path
      cli = unclassified.cli; out = unclassified.out; res = parseResult(out);
      meta.cli_used = cli; meta.model = unclassified.model; meta.account = unclassified.account;
      break;
    }
    await locked(async () => { // nothing usable on this host → requeue
      await _pull();
      if (!holdsClaim(meta, host)) return;
      body += ownerAdded();
      writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined, retried_after: failure }, body);
      if (existsSync(path)) unlinkSync(path);
      journal(host, `↻ ${meta.id} requeued (${cli}/${acct!.name}: ${failure})`);
      await _commitPush(`[${host}] requeue ${meta.id} (${failure})`);
    });
    return;
  }
  const preMove = res.status === "waiting" ? moveTarget(meta, res, host, knownWorkers(), allowedClis(meta, cfg)) : undefined;
  // the wait_check baseline runs outside the data lock: it can take up to 20 s and other answers must not wait for it
  const preWaitBase = res.status === "waiting" && !preMove ? await parkedWaitBase(res.wait_check || undefined, undefined, meta.id) : undefined;
  await locked(async () => {
  await _pull();

  if (!holdsClaim(meta, host)) return void await _commitPush(`[${host}] ${meta.id}: result dropped`);
  remember(agent, res.lessons, meta.id);
  // an interactive card the agent added (docs/genui.md): only one that draws reaches the owner's message
  const card = resultCard(res, out);
  if (!card.program && card.problem) journal(host, L(`⚠ ${meta.id}: its card was left out (${card.problem})`, `⚠ ${meta.id} 的卡片没有附上（${card.problem}）`));
  const carded = (t: string) => (card.program ? withBlock(t, card.program) : t);
  const depth = Number(meta.depth ?? 0) + 1;
  const capped = atFollowupLimit(meta, cfg);
  const ownerWork = meta.origin === "owner" || /^owner/.test(meta.source ?? "") || ownerPickedMenu(meta);
  // the owner wrote on this task (a routine's too) and this run answers: they must see the result, whoever started the task
  const answers = answersFollowUp(body);
  const tellOwner = (ownerWork && !meta.parent) || answers;
  // the owner added to the request while it ran: run again with the additions instead of reporting a stale result
  const added = ownerAdded();
  const delegated = res.status === "delegated" && (res.followups?.length ?? 0) > 0;
  const children: string[] = [];
  // followups are real work topics, so they still get the result's picks even when the task itself takes none
  const chans = taskChannels(meta, res.channels) || undefined;
  const followChans = chans ?? (resolveChannels(res.channels).join(",") || undefined);
  // a rerun of the same task (woken from waiting, requeued) re-emits the followup it already spawned: reuse the open one
  const openKids = openFollowups(meta.id);
  const asked = followupsOf(res, Infinity);
  const spawn = asked.slice(0, capped ? 0 : 8);
  for (const f of spawn) {
    const twin = sameFollowup(openKids, { ...f, agent: f.agent ?? agent });
    if (twin) {
      writeFileSync(twin.path, readFileSync(twin.path, "utf8") + `\n\n## Re-requested by ${meta.id} (${now()})\n${f.title}\n${f.body ?? ""}\n`);
      children.push(twin.id);
      journal(host, `  ↳ ${twin.id} (already open, not duplicated): ${f.title}`);
      continue;
    }
    const id = newTask(f.title, f.body ?? "", { agent: f.agent ?? agent, priority: f.priority ?? meta.priority, repo: f.repo, requires: f.requires, host: f.host,
      source: `followup:${meta.id}`, extra: { depth: String(depth), ...((f as any).difficulty === "hard" ? { difficulty: "hard" } : {}), ...(ownerWork ? { origin: "owner" } : {}), ...(delegated ? { parent: meta.id } : {}), ...(meta.origin_channel ? { origin_channel: meta.origin_channel } : {}), ...followupChannels(f, followChans) } });
    children.push(id);
    journal(host, `  ↳ ${id} → ${f.agent ?? agent}: ${f.title}`);
  }
  const nextPrs = addTaskPrs(meta.prs, res.prs, res.summary);
  if (nextPrs !== undefined) meta.prs = nextPrs; // every way out below writes `meta` back
  const done: Record<string, string | undefined> = { ...meta, channels: chans, cli_used: cli, finished: now(), status: res.status, gate_override: undefined, requeue_note: undefined, stalls: undefined, killed_runs: undefined };
  // followups asked for but not created are recorded, never dropped silently; a rerun re-emitting them is not news
  const left = asked.slice(spawn.length);
  const dropped = droppedFollowups(left, capped);
  const reported = !dropped || body.includes(dropped.trim());
  const titles = (sep: string) => left.slice(0, 5).map((f) => f.title).join(sep) + (left.length > 5 ? `${sep}…` : "");
  if (!reported) journal(host, L(`⚠ ${meta.id}: ${left.length} followups not created (${capped ? "follow-up depth limit reached" : "over 8 per result"}): ${titles("; ")}`,
    `⚠ ${meta.id} 的 ${left.length} 条 followups 未建（${capped ? "已到跟进深度上限" : "超过每次 8 条"}）：${titles("；")}`));
  const runNote = `\n\n## Run ${now()} · ${host} · ${cli}\n**${res.status}** — ${res.summary}\n${checkpointed ? `${CHECKPOINT_NOTE}\n` : ""}${reported ? "" : dropped}`;
  if (existsSync(path)) unlinkSync(path);
  if ((added.includes(FOLLOW_UP) || CORRECTION.test(added)) && !(delegated && children.length)) {
    const savedBody = body + runNote + added +
      "\nThe owner added the follow-up above while you were working: handle the whole request including it.\n";
    // the next resume slices from right before `added`, so the owner's mid-run message is the whole delta
    writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined,
      session_body_len: meta.session_id ? String((body + runNote).length) : undefined }, savedBody);
    journal(host, `↻ ${meta.id} rerun with the owner's follow-up`);
    await _commitPush(`[${host}] ${meta.id} follow-up`);
    return;
  }

  const move = preMove;
  if (delegated && children.length) { // wait for children, then wake up to consolidate
    const savedBody = body + runNote + added;
    writeDoc(P("tasks", "waiting", `${meta.id}.md`), { ...done, wait_reason: "task", children: children.join(","),
      session_body_len: done.session_id ? String(savedBody.length) : undefined }, savedBody);
    journal(host, `🧩 ${meta.id} delegated to ${children.join(", ")}`);
  } else if (move && "host" in move) { // the same task goes on elsewhere, so its approval goes with it; a followup would have none
    const savedBody = `${body}${runNote}\nMoved here from ${host} with its approval. Still to do: ${res.waiting_on || "see the run above"}\n`;
    writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...done, status: undefined, claimed_by: undefined, gate_override: meta.gate_override, host: move.host, requires: move.requires, moves: String(Number(meta.moves ?? 0) + 1), moved_owner_len: undefined,
      session_body_len: done.session_id ? String(savedBody.length) : undefined }, savedBody);
    journal(host, L(`➡️ ${meta.id} moves to ${move.host}: ${res.waiting_on ?? ""}`, `➡️ ${meta.id} 换到 ${move.host} 继续：${res.waiting_on ?? ""}`));
  } else if (res.status === "waiting") { // parked: the slot is free until the wait is over
    // a refused move waits on nothing outside: it wakes on the short timer to try another way, whatever kind it named
    if (move) res = { ...res, wait_check: undefined };
    const waitBase = move ? undefined : preWaitBase;
    const w = waitMeta(move ? { wait_kind: "ci" } : res, undefined, waitBase);
    const check = w.resumes ? undefined : res.wait_check || undefined;
    const wakes = wakesAfterRun(meta, res);
    const savedBody = body + runNote + `\n**Waiting on:** ${res.waiting_on ?? "?"} (${w.kind === "human" ? "wakes on the owner's answer or an event" : `check again ${w.wake_at}`})\n` + (move && "refused" in move ? `**Not moved:** ${move.refused}\n` : "");
    // the owner's approval covers the whole task: a wait for CI before the approved merge must not revoke it
    writeDoc(P("tasks", "waiting", `${meta.id}.md`), { ...done, gate_override: meta.gate_override, waiting_since: meta.waiting_since || now(), parked_at: now(), wake_at: w.wake_at, wait_kind: w.kind, wait_reason: waitReason(res), wakes: wakes ? String(wakes) : undefined,
      waiting_on: res.waiting_on ?? "", wait_check: check, wait_check_base: check && waitBase, wait_note: res.summary?.trim() || meta.wait_note,
      session_body_len: done.session_id ? String(savedBody.length) : undefined }, savedBody);
    // a stage finished before the wait: bring it to the main chat like a result, once per new summary (a recheck with nothing new stays quiet)
    if (waitProgressIsNew(answers ? { ...meta, wait_note: undefined } : meta, res)) {
      const text = `${res.summary!.trim()}\n${L("Waiting on", "等待")}: ${res.waiting_on ?? "?"}`;
      void notify(carded(ownerWork && !meta.parent && meta.source === "owner@chat" ? text : `${meta.title}\n${text}`), cfg,
        tellOwner ? { kind: "notice", ref: meta.id, attachments: res.attachments, from: `${agentName(agent)}@${host}` }
          : { kind: "system", ref: meta.id, attachments: res.attachments, from: `${agentName(agent)}@${host}`, quiet: true });
    }
    if (!sameWaitAgain(meta, res.waiting_on)) journal(host, w.kind === "human" ? L(`⏳ ${meta.id} waiting on you: ${res.waiting_on ?? ""} (no timer, continues on the event)`, `⏳ ${meta.id} 等你处理：${res.waiting_on ?? ""}（不定时唤醒，事件到达再继续）`) : w.kind === "event" ? L(`⏳ ${meta.id} waiting on ${res.waiting_on ?? ""} (wakes when its check changes, at the latest ${w.wake_at})`, `⏳ ${meta.id} 等待 ${res.waiting_on ?? ""}（检查命令变化即唤醒，最迟 ${w.wake_at}）`) : L(`⏳ ${meta.id} waiting on ${res.waiting_on ?? ""}, checking again in ${w.minutes} minutes`, `⏳ ${meta.id} 等待 ${res.waiting_on ?? ""}，${w.minutes} 分钟后再看`));
  } else if (res.status === "needs_decision") {
    const before = openCardIds();
    const did = openDecision(meta, res, host);
    const savedBody = body + runNote;
    writeDoc(P("tasks", "blocked", `${meta.id}.md`), { ...done, decision: did,
      session_body_len: done.session_id ? String(savedBody.length) : undefined }, savedBody);
    journal(host, `⏸ ${meta.id} → ${did}: ${res.question}`);
    const lacks = returnIncomplete(did, meta, res, before.has(did));
    if (lacks.length) journal(host, L(`↩️ card check sent back ${did}: lacks ${lacks.join("; ")}`, `↩️ 卡片检查退回 ${did}，缺：${lacks.join("; ")}`));
    else pendingRoute.push(did);
  } else {
    const folder = res.status === "done" ? "done" : "failed";
    const { brief, note } = briefFor(meta, res, agent);
    if (note) journal(host, note);
    const savedBody = body + runNote;
    writeDoc(P("tasks", folder, `${meta.id}.md`), { ...done,
      session_body_len: done.session_id ? String(savedBody.length) : undefined }, savedBody);
    journal(host, `${res.status === "done" ? "✅" : "❌"} ${meta.id} ${res.summary}`);
    // the owner asked for this (and it is not an internal sub-step), or wrote on it → bring back the result
    if (res.status === "done" && !answers && !res.attachments?.length && !res.followups?.length && isNoChangeRoutine(meta.source, res.summary)) {} // journal only
    else if (res.status === "done" && (tellOwner || brief))
      void notify(carded(meta.source === "owner@chat" ? res.summary : `${meta.title}\n${res.summary}`), cfg, { kind: "notice", ref: meta.id, attachments: res.attachments, from: `${agentName(agent)}@${host}`, brief });
    // every other finished task (routines, follow-ups, sub-steps) → a quiet result line in the team channel, no push
    else if (res.status === "done")
      void notify(carded(`${meta.title}\n${res.summary}`), cfg, { kind: "system", ref: meta.id, attachments: res.attachments, from: `${agentName(agent)}@${host}`, quiet: true });
    if (res.status !== "done") void track(handleFailure(meta, body, res.summary, out, cfg, host, brief));
  }
  const sent = await _commitPush(`[${host}] ${res.status} ${meta.id}: ${meta.title}`);
  if (!sent && move && "host" in move && reconcileMoved(host))
    await _commitPush(`[${host}] ${meta.id} moved with the owner's change`); // the owner changed the claim meanwhile; fold it in
  });
  } finally {
    if (cargoLease) releaseCargoTarget(cargoLease);
    if (addedRunning) runningIds.delete(meta.id);
    steered.delete(meta.id);
    runningBodyLen.delete(meta.id);
  }
}

const SESSION_KEYS = ["session_id", "session_cli", "session_host", "session_cwd", "session_model", "session_body_len"] as const;

/** A task that only observes: a read-only routine or an explicitly readonly task skips before/after snapshots. */
export function isReadOnlyTask(meta: Record<string, string>, cfg: Cfg): boolean {
  if (meta.readonly === "yes" || meta.readonly === "true") return true;
  const name = (meta.source ?? "").replace(/^approved:/, "").match(/^routine:(.+)$/)?.[1];
  return !!name && (cfg.routine ?? []).some((r: any) => r.name === name && r.readonly === true);
}

/** Whether a parked task's native CLI session can be resumed for this exact CLI/host/cwd/model. */
export function canResumeSession(meta: Record<string, string>, ctx: { cli: string; host: string; cwd: string; model: string }, cfg: Cfg): boolean {
  if (cfg.clis?.session_resume === false) return false;
  if (!supportsResume(ctx.cli)) return false;
  if (!meta.session_id) return false;
  return meta.session_cli === ctx.cli && meta.session_host === ctx.host && meta.session_cwd === ctx.cwd && meta.session_model === ctx.model;
}

/** Compact prompt for a resumed session: only the new event delta, updated budget/deadline and the result reminder. */
export function buildResumePrompt(delta: string, resourceNote: string, limits: RunLimits, extraNote = ""): string {
  const d = (delta ?? "").trim() || "(continue from where you left off)";
  return `# Session resumed: new event since the last run
${d}${extraNote ? `\n\n${extraNote}` : ""}

# Resource budget
${resourceNote}

# Run deadline
${deadlinePrompt(limits)}

End your final reply with the single fenced \`\`\`json result block specified in # Output contract from your earlier session.`;
}

function resumeRunFailed(out: string, outcome?: RunAgentOutcome): boolean {
  if (out.includes(RUN_LIMIT) || out.includes(STALLED)) return false;
  if (classify(out) || networkBlocked(out)) return false;
  if (outcome) return outcome.steps === 0 && !outcome.hadAssistantText && (outcome.exitCode !== 0 || !hasResultBlock(out));
  return !hasResultBlock(out) || /\[exit \d+\]/.test(out);
}

/** A parked run reports progress only when it says something new; the checkpoint fallback has nothing to report. */
export function waitProgressIsNew(meta: Record<string, string | undefined>, res: Pick<Result, "summary" | "waiting_on">): boolean {
  const s = res.summary?.trim();
  if (!s || /^checkpoint saved/.test(res.waiting_on ?? "")) return false;
  return s !== (meta.wait_note ?? "").trim();
}

/** A run this long did real work; one that only looked and parked again is over in a few minutes. */
const WORKED_MIN = 20;
/** The wake-ups without progress a task parks with. A task that goes on because its time was over wakes by the clock every
 *  time, so a run that worked and has something new to report starts the count over; otherwise long work would end as blocked. */
export function wakesAfterRun(meta: Record<string, string | undefined>, res: Result, now = Date.now()): number {
  const worked = waitReason(res) === "time" && now - Date.parse(meta.started ?? "") >= WORKED_MIN * 60_000 && waitProgressIsNew(meta, res);
  return worked ? 0 : Number(meta.wakes ?? 0);
}

export function checkpointFallback(id: string, log: string, resumeAt = Date.now() + 5 * 60_000): Result {
  return {
    status: "waiting",
    wait_kind: "ci",
    wait_reason: "time",
    wait_minutes: 5,
    wait_check: `test "$(date +%s)" -ge ${Math.floor(resumeAt / 1000)}`,
    waiting_on: `checkpoint saved after the work limit; resume ${id} from ${log}`,
    summary: `The work window ended before a structured checkpoint was returned. The transcript is preserved at ${log}; resume by inspecting the existing branch and checkout instead of repeating completed work.`,
  };
}

export function checkpointRecoveryBody(body: string, log: string, resumeAt: number, resumeMinutes: number): string {
  return `${body}\n\n# Checkpoint-only recovery\nThe main work window ended. Do not continue broad implementation. Inspect ${log} and the current checkout, preserve all durable progress (including a commit on the existing agent branch when appropriate), and return a structured result. Prefer \`waiting\` with the real external condition's read-only \`wait_check\`. If there is no external condition, use \`wait_kind: "ci"\`, \`wait_reason: "time"\`, \`wait_minutes: ${resumeMinutes}\`, and \`wait_check: "test \"$(date +%s)\" -ge ${Math.floor(resumeAt / 1000)}"\` so the daemon resumes from the saved checkpoint instead of rerunning immediately.`;
}

export function recordRunLimit(meta: Record<string, string>): number {
  const hits = Number(meta.run_limits ?? 0) + 1;
  meta.run_limits = String(hits);
  return hits;
}

/** Followups of `parent` that are still open (spawned by an earlier run of the same task). */
export function openFollowups(parent: string) {
  return ["proposed", "inbox", "active", "waiting", "blocked"].flatMap((d) => list(P("tasks", d))).flatMap((path) => {
    const { meta: m, body } = readDoc(path);
    if (m.source !== `followup:${parent}`) return [];
    return [{
      id: m.id ?? basename(path, ".md"), path, agent: m.agent ?? "", requires: m.requires ?? "",
      host: m.host ?? "", title: m.title ?? "", repo: m.repo ?? "", body,
    }];
  });
}

type FollowupScope = { agent: string; title: string; requires?: string; host?: string; repo?: string; body?: string };

/** Reuse an open device check when a rerun asks the same agent to verify on the same device. */
export const sameFollowup = <T extends FollowupScope>(open: T[], requested: FollowupScope): T | undefined => {
  // Compare aliases as stored by newTask, ignoring the cli:* tags it appends for a repo.
  const norm = (requires?: string) => normalizeRequires(optText(requires)).split(",")
    .filter((cap) => cap && !cap.startsWith("cli:")).sort().join(",");
  const field = (value?: string) => (optText(value) ?? "").replace(/\n/g, " ").trim();
  const requirement = norm(requested.requires);
  const host = field(requested.host) || "any";
  if (!requirement && host === "any") return undefined;
  const caps = requirement.split(/[,|]/);
  const hostPinned = host !== "any" || caps.some((cap) => cap.startsWith("host:"));
  // A host pin can route unrelated engineering work to one machine. Device checks keep their existing identity.
  const matchScope = hostPinned && !caps.some((cap) => VERIFY_CAP.test(cap));
  const title = field(requested.title);
  const repo = field(requested.repo);
  const body = (asText(requested.body) || requested.title).trimEnd();
  return open.find((child) => {
    if (child.agent !== requested.agent || norm(child.requires) !== requirement || (field(child.host) || "any") !== host)
      return false;
    if (!matchScope) return true;
    // An open task can already have run notes or re-requests appended to its original body.
    const originalBody = (child.body ?? "").split(/\n\n## (?:Run \d{4}-\d{2}-\d{2}T|Decision D-|Re-requested by T-|Owner follow-up)/, 1)[0]!.trimEnd();
    return child.title === title && child.repo === repo && originalBody === body;
  });
};

/** A followup's channels: its own pick when it names one (a run covering several projects spawns work for one of them;
 *  T-0015, a Noop fix spawned by an idle proposal tagged zig-analyzer and noop-security, showed up in both), else the parent's. */
export function followupChannels(f: { channels?: unknown }, inherited?: string): { channels?: string } {
  const own = Array.isArray(f.channels) ? resolveChannels(f.channels.filter((c) => typeof c === "string" || (c && typeof c === "object"))) : [];
  const chans = own.length ? own : inherited ? resolveChannels(inherited.split(",")) : [];
  return chans.length ? { channels: chans.join(",") } : {};
}

/** The followups this run may spawn: the array the result spec asks for, minus entries with no usable title.
 *  The model writes this JSON, so an entry can be a bare string, `null`, or a body with no title at all — spawning it
 *  would write a task whose title is undefined (and used to abort the whole run inside writeDoc). */
export const followupsOf = (res: ReturnType<typeof parseResult>, limit: number): NonNullable<Result["followups"]> => {
  const raw = res.followups;
  return (Array.isArray(raw) ? raw : [])
    .map((f: any) => (typeof f === "string" ? { title: f } : f && typeof f === "object" ? f : null))
    .filter((f: any): f is NonNullable<Result["followups"]>[number] => asText(f?.title).trim() !== "")
    .slice(0, limit)
    .map((f) => ({ ...f, title: asText(f.title).trim() }));
};

/** The record of followups a result asked for that were not created, with their full text so someone can create them.
 *  It sits in the run section after the summary, one line per item and indented body lines, never a blank line. */
export const droppedFollowups = (dropped: NonNullable<Result["followups"]>, capped: boolean): string =>
  dropped.length ? `\n### Followups not created (${capped ? "follow-up depth limit reached" : "over 8 per result"})\n` +
    dropped.map((f) => `- **${f.title.replace(/\n/g, " ")}** → ${f.agent ?? "(same agent)"}${f.body ? `\n  ${String(f.body).trim().replace(/\n/g, "\n  ")}` : ""}`).join("\n") + "\n" : "";

/** A run section without that record, so a long one cannot push the summary out of what consolidation reads;
 *  notes after it (waiting on, closed by the supervisor) stay. */
export const withoutDropped = (section: string): string => section.replace(/\n### Followups not created[^\n]*(?:\n(?:- \*\*|  )[^\n]*)*\n?/, "");

export const FOLLOW_UP = "## Owner follow-up";
export const CORRECTION = /^## Owner correction to /m; // decisions.ts amendDecision

/** Another host requeued tasks whose runs are still alive here (it judged this host offline): put each claim back as it
 *  was, and drop a queued copy of a run that has already reported. Call inside `locked`, after a pull. True when it changed
 *  anything. */
export function takeBack(host: string): boolean {
  let any = false;
  for (const queued of list(P("tasks", "inbox"), /^T-.*\.md$/)) {
    const { meta, body } = readDoc(queued);
    const { id, started } = meta;
    if (!(Date.parse(meta.requeued) > Date.parse(started))) continue; // not requeued during its last run
    if (runStarted.get(id) === started) {
      const active = P("tasks", "active", `${id}.md`);
      if (!existsSync(active)) writeDoc(active, { ...meta, claimed_by: host, requeued: undefined, requeue_note: undefined }, body);
      journal(host, L(`↩️ took back ${id}: it was requeued while still running here`, `↩️ 收回 ${id}：它被重新排队时仍在本机运行`));
    } else if (["waiting", "blocked", "done", "failed"].some((d) => {
      const f = P("tasks", d, `${id}.md`);
      if (!existsSync(f)) return false;
      const reported = readDoc(f);
      return reported.meta.started === started && reported.body.startsWith(body.trimEnd()); // else the owner added to the copy
    })) journal(host, L(`↩️ dropped the queued copy of ${id}: that run has already reported`, `↩️ 删除 ${id} 的排队副本：那次运行已经交了结果`));
    else continue;
    unlinkSync(queued);
    any = true;
  }
  return any;
}

/** Does this run still own its task? No once another run claimed it, even if that one has ended, or the owner closed the
 *  requeued copy: only the claim's holder may write a result. Call once, as the run ends: inside `locked`, after a pull, with the result written in the same section. */
function holdsClaim(meta: Record<string, string>, host: string): boolean {
  takeBack(host);
  runStarted.delete(meta.id); // from here a queued copy is a leftover, not a claim to restore
  const at = (d: string) => P("tasks", d, `${meta.id}.md`);
  const open = ["active", "inbox"].map(at).find(existsSync);
  if (open) {
    const { started, claimed_by = host } = readDoc(open).meta;
    if (started === meta.started && claimed_by === host) return true;
  } else if (!["waiting", "blocked", "done", "failed", "rejected"].map(at).some(existsSync)) return true; // nobody else has it
  journal(host, L(`↩️ ${meta.id}: dropped this run's result, another run owns the task now`, `↩️ ${meta.id}：本次运行的结果不采用，任务已由另一次运行接手`));
  return false;
}

/** Notes set aside by collectNotes (core.ts) go to the end of their task's file, wherever the task is now. A running task is
 *  left until its run ends, which writes the file anew; a note whose task is unknown stays in tasks/notes/. The note is
 *  deleted only on a later pass that finds it in the task's file: when the edit loses a sync race, it is added again.
 *  Call inside `locked`, after a pull that worked, on the primary. */
export function joinNotes(host: string) {
  for (const p of list(P("tasks", "notes"), /^T-.*\.md$/)) {
    const id = fileId(p).replace(/-[0-9a-z]+$/, ""), note = readFileSync(p, "utf8").trim();
    const folder = ["active", "inbox", "waiting", "blocked", "proposed", "done", "failed", "rejected"].find((d) => existsSync(P("tasks", d, `${id}.md`)));
    if (!folder) continue;
    const f = P("tasks", folder, `${id}.md`), doc = readFileSync(f, "utf8");
    if (doc.includes(note)) { unlinkSync(p); continue; }
    if (folder === "active" || !readDoc(f).meta.id) continue;
    writeFileSync(f, `${doc.trimEnd()}\n\n${note}\n`);
    const closed = ["done", "failed", "rejected"].includes(folder);
    journal(host, L(`📎 tasks/notes/${fileId(p)}.md added to ${id} (${folder}${closed ? ": already finished, nobody will act on it" : ""})`,
      `📎 tasks/notes/${fileId(p)}.md 已并入 ${id}（${folder}${closed ? "，任务已结束，不会有人处理" : ""}）`));
  }
}

/** What a failed run blames. A network the model API refuses is the exception: it is the owner's VPN or proxy, not
 *  this machine's tooling, so it is retried without blaming tooling. */
export function failureKind(summary: string, out: string): "network" | "cli" | "gateway" | "killed" | "tooling" | "task" {
  if (networkBlocked(out)) return "network";
  if (!/agent returned no result block/.test(summary)) return "task";
  if (out.includes(`${KILLED}\n[exit 137]`)) return "killed";
  // The model API or its gateway answered 5xx ("a server-side issue, usually temporary", "No available accounts"):
  // nothing on this machine is broken. Just retry.
  // The same goes for a connection to the API that dropped mid-run ("Connection dropped (ECONNRESET)").
  const tail = out.slice(-4000);
  if (/API Error: (?:5\d\d\b|Connection dropped\b)/.test(tail) && classify(tail) === null) return "gateway";
  // The CLI never got a model reply (executor construction failed, backend DNS/TLS/connection failure): that is not a
  // login problem, so say which CLI was unreachable instead of telling the owner to check its login.
  if (cliUnavailable(tail)) return "cli";
  return "tooling";
}

/** A good report doesn't forward raw errors. Retry, report tooling problems to the owner, and only after that
 *  tell the owner — in one plain sentence, and only for work the owner actually cares about. */
async function handleFailure(meta: Record<string, string>, body: string, summary: string, out: string, cfg: Cfg, host: string, brief?: Brief) {
  const attempt = Number(meta.attempt ?? 1);
  const kind = failureKind(summary, out);
  const blocked = kind === "network";
  const cliFail = kind === "cli";
  const tooling = kind === "tooling";
  if (blocked) void reportNetworkBlock(cfg, host);
  if (tooling || cliFail) {
    const detail = out.slice(-300).replace(/\s+/g, " ");
    if (cliFail) {
      const used = meta.cli_used ?? "agent";
      journal(host, L(`⚠️ ${meta.id} ended without a result on ${host} (${used} could not start or reach its API): ${detail}`, `⚠️ ${meta.id} 在 ${host} 上没有返回结果（${used} 无法启动或连不上其 API）：${detail}`));
      await notify(L(`${meta.id} on ${host} ended without a result: ${cliName(used)} could not start or reach its API. Check that CLI's network access and model config, or switch it off.`,
        `${meta.id} 在 ${host} 上没有返回结果：${cliName(used)} 无法启动或连不上其 API。请检查该 CLI 的网络与模型配置，或先把它关掉。`),
        cfg, { kind: "notice", ref: meta.id, from: `hub@${host}` }).catch(() => {});
    } else {
      journal(host, L(`⚠️ ${meta.id} ended without a result on ${host} (tooling issue): ${detail}`, `⚠️ ${meta.id} 在 ${host} 上没有返回结果（工具问题）：${detail}`));
      await notify(L(`${meta.id} on ${host} ended without a result (tooling issue). Check the agent CLI (${meta.cli_used ?? "agent"}) and its login.`,
        `${meta.id} 在 ${host} 上没有返回结果（工具问题）。请检查 agent CLI（${meta.cli_used ?? "agent"}）及其登录状态。`),
        cfg, { kind: "notice", ref: meta.id, from: `hub@${host}` }).catch(() => {});
    }
  }
  // Being killed for memory says nothing about the task: up to three such runs do not use up its attempts
  const kills = Number(meta.killed_runs ?? 0) + (kind === "killed" ? 1 : 0);
  const free = kind === "killed" && kills <= 3;
  if (free || attempt < (cfg.fleet?.max_attempts ?? 2)) {
    await locked(async () => {
      await _pull();
      const f = P("tasks", "failed", `${meta.id}.md`);
      if (!existsSync(f)) return; // the owner reopened or closed it meanwhile: writing the retry would drop what they said
      // a message pushed from another host just before the result: sync kept that copy of the claim beside the failed one
      const claim = P("tasks", "active", `${meta.id}.md`);
      const kept = existsSync(claim) ? readDoc(claim) : null;
      if (kept && kept.meta.started !== meta.started) return; // another run has it
      if (kept) unlinkSync(claim);
      unlinkSync(f);
      writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, gate_override: (kept?.meta ?? meta).gate_override, claimed_by: undefined, status: undefined,
        ...(free
          ? { killed_runs: String(kills), requeue_note: `The last run on ${host} was killed, most likely because the machine ran out of memory. Check for partial work, and build and test with fewer parallel jobs.` }
          : { attempt: String(attempt + 1), ...(tooling || blocked ? { failed_on: host, failed_at: now() } : {}) }) },
        free ? (kept?.body ?? body) : `${kept?.body ?? body}\n\n> Attempt ${attempt} failed: ${summary.slice(0, 300)}. Try a different approach.\n`);
      if (free) journal(host, `↻ ${meta.id} queued again: its run was killed, most likely for memory (${kills} of 3)`);
      else journal(host, `↻ ${meta.id} retry ${attempt + 1} (${blocked ? "network refused by the model API" : kind === "gateway" ? "model API outage" : cliFail ? "agent CLI unavailable" : tooling ? "tooling issue" : kind === "killed" ? "killed again" : "task failure"})`);
      await _commitPush(`[${host}] retry ${meta.id}`);
    });
    return;
  }
  const ownerCares = meta.origin === "owner" || /^owner/.test(meta.source ?? "") || meta.priority === "urgent" || answersFollowUp(body) || ownerAnswered(meta);
  if ((!ownerCares && !brief) || cfg.notify?.on_failure === false) return; // routine/internal work: journal only; architect reviews failures
  const reason = summary.split("\n")[0].replace(/\s+/g, " ").slice(0, 140);
  await notify(L(`Could not finish "${meta.title}": ${reason}. Tell me if you want a different approach.`, `没能完成「${meta.title}」：${reason}。我会在日报里跟进；需要换个做法可以直接告诉我。`), cfg,
    { kind: "notice", ref: meta.id, from: `${agentName(meta.agent || "lead")}@${host}`, brief });
}

export const runningIds = new Set<string>();
/** The claim time of each run alive here: tells its claim from another host's claim of the same task. */
export const runStarted = new Map<string, string>();
export const steered = new Set<string>(); // tasks soft-interrupted mid-run for an owner follow-up
export const runningBodyLen = new Map<string, number>(); // task body length when the active run started
const MAX_MID_RUN_STEERS = 5;

/** Soft-interrupt a running task so it resumes immediately with the owner's new follow-up. */
export function steerRunningTask(tid: string): boolean {
  if (!runningIds.has(tid) || cancelled.has(tid) || steered.has(tid)) return false;
  const proc = agentProcs.get(tid);
  if (!proc) return false;
  steered.add(tid);
  try { proc.kill("SIGTERM"); } catch {}
  setTimeout(() => { if (agentProcs.get(tid) === proc) try { proc.kill("SIGKILL"); } catch {} }, 5000).unref();
  return true;
}

/** Steer any running task whose active copy gained an owner follow-up or correction (remote workers learn it on sync). */
export function checkSteerRunning(): string[] {
  const out: string[] = [];
  for (const tid of runningIds) {
    if (cancelled.has(tid) || steered.has(tid) || !agentProcs.has(tid)) continue;
    const startLen = runningBodyLen.get(tid);
    if (startLen === undefined) continue;
    const f = P("tasks", "active", `${tid}.md`);
    if (!existsSync(f)) continue;
    const latest = readDoc(f).body;
    const added = latest.length > startLen ? latest.slice(startLen) : "";
    if ((added.includes(FOLLOW_UP) || CORRECTION.test(added)) && steerRunningTask(tid)) out.push(tid);
  }
  return out;
}
