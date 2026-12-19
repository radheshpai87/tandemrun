import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadRegistry, withAgents } from './registry.ts';
import { WRITE_RULES } from './prompts.ts';
import { DESIGN_REVIEW, DESIGN_RULES, isUiStep, routeDesign } from './design.ts';
import { agentSettings, dataDir, effectiveHead, type TandemrunConfig } from './config.ts';
import {
  decisionPrompt, extractJson, fallbackPlan, houseRules, planPrompt, repairPrompt, validateDecision, validatePlan,
  type Decision, type Digest, type Plan, type PlanStep,
} from './plan.ts';
import { PoolExhausted, SlotPool, type Outcome } from './pool.ts';
import { killAgents, runAgent } from './runner.ts';
import { Store } from './store.ts';
import { isEmptyBase, mergeRun } from './merge.ts';
import type { AccessMode, Adapter, AgentEvent, AgentId, RunResult, Slot, ActivityKind } from './types.ts';
import {
  changedFiles, commitAll, createWorktree, diffAgainstBase, listFiles, removeWorktree, type Worktree,
} from './worktree.ts';

const execFileP = promisify(execFile);

export type RunEvent =
  | { kind: 'run_started'; runId: string; branch: string; task: string }
  | { kind: 'planning'; head: AgentId }
  | { kind: 'plan'; source: 'head' | 'fallback'; note?: string; steps: PlanStep[] }
  | { kind: 'awaiting_approval' }
  | { kind: 'cancelled'; reason: string }
  | { kind: 'setup'; ok: boolean; cmd: string; output: string }
  | { kind: 'step_waiting'; id: string; agent: AgentId; reason: string }
  | { kind: 'step_started'; id: string; agent: AgentId; slot: string; mode: AccessMode }
  | { kind: 'step_failover'; id: string; from: string; reason: string }
  | { kind: 'step_heartbeat'; id: string; agent: AgentId; elapsedSec: number; idleSec: number }
  /** What the agent is doing right now (a tool call). Throttled and capped per attempt. */
  | { kind: 'step_activity'; id: string; agent: AgentId; act: ActivityKind; label: string }
  /** The agent's latest narration, clipped. Only for plan steps (not the head's JSON). */
  | { kind: 'step_say'; id: string; agent: AgentId; text: string }
  /** One complete message from the agent, in full (clipped only when huge). For the detailed views. */
  | { kind: 'step_message'; id: string; agent: AgentId; text: string }
  /** What a tool returned, what an edit changed, or what the agent was thinking. For the "everything" views. */
  | { kind: 'step_detail'; id: string; agent: AgentId; detail: 'result' | 'thought' | 'change'; text: string; ok?: boolean }
  | { kind: 'step_finished'; id: string; agent: AgentId; ok: boolean; status: StepStatus; summary: string; durationMs: number; changed?: boolean }
  | { kind: 'verify'; ok: boolean; cmd: string; output: string }
  | { kind: 'deciding'; round: number }
  | { kind: 'decision'; round: number; action: Decision['action']; reason: string; by: 'head' | 'kernel' }
  /** The finished work was merged into the project automatically. */
  | { kind: 'merged'; into: string; auto: boolean; commit?: string }
  | { kind: 'merge_skipped'; reason: string }
  | { kind: 'run_finished'; ok: boolean; reason: string };

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface StepResult {
  id: string; agent: AgentId; mode: AccessMode; goal: string; round: number;
  status: StepStatus; slot?: string; summary: string; text: string; durationMs: number; attempts: string[];
  /** Write steps only: did the step actually change any file? (An agent can claim success without editing.) */
  changed?: boolean;
}

export interface RunReport {
  id: string; task: string; branch: string; worktree: string; base: string;
  ok: boolean; reason: string; planSource: 'head' | 'fallback'; rounds: number;
  steps: StepResult[]; changedFiles: string[]; cancelled?: boolean;
  /** Set when the work was merged into the project automatically (see the autoMerge setting). */
  merged?: { into: string };
}

export interface EngineDeps {
  adapters?: Record<AgentId, Adapter>;
  slots: Partial<Record<AgentId, Slot[]>>;
  store: Store;
  pool?: SlotPool;
  onEvent?: (e: RunEvent) => void;
  /** Called when cfg.autonomy === 'approve'. Return false to cancel before anything runs. */
  approve?: (plan: Plan) => Promise<boolean>;
  /** How long a step may wait for a busy/cooling slot before failing. */
  poolWaitMs?: number;
  heartbeatMs?: number;
  /** Abort to stop the run: kills this run's agents, skips pending steps, keeps the branch. */
  signal?: AbortSignal;
}

export interface RunOptions {
  task: string; repoDir: string;
  /** Run by the kernel after write steps (never supplied by an LLM). */
  testCmd?: string;
  /** Run once in the fresh worktree before planning (e.g. install dependencies). */
  setupCmd?: string;
  /** Follow-up: continue from this earlier run. `fromBranch` is its unmerged branch (if any), `context` its task. */
  fromBranch?: string;
  context?: string;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n…[truncated]' : s);
const newId = () => new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 6);
const verdictOf = (t: string): 'approve' | 'changes' | null =>
  /^\s*APPROVE\b/i.test(t) ? 'approve' : /^\s*REQUEST_CHANGES\b/i.test(t) ? 'changes' : null;

export async function runTask(cfgIn: TandemrunConfig, opts: RunOptions, deps: EngineDeps): Promise<RunReport> {
  const { store } = deps;
  const adaptersMap = deps.adapters ?? loadRegistry().adapters;
  const cfg = withAgents(cfgIn, adaptersMap);
  const canRead = (a: AgentId) => adaptersMap[a]?.meta.canRead !== false;
  const pool = deps.pool ?? new SlotPool(deps.slots, store);
  const available = (Object.keys(deps.slots) as AgentId[]).filter((a) => (deps.slots[a]?.length ?? 0) > 0);
  if (!available.length) throw new Error('no agents available');
  // The head plans and decides in read-only mode, so it must be an agent that can be run read-only.
  const picked = effectiveHead(cfg.head, available, canRead);
  const head: AgentId | undefined = available.includes(picked) && canRead(picked) ? picked : undefined;
  if (!head) throw new Error('no available agent can run read-only steps, so nothing can plan the work');

  const id = newId();
  // What the agents are told. A follow-up carries the earlier request so "also add X" makes sense.
  const goal = opts.context ? `${opts.task}\n\n(This continues earlier work on: ${opts.context}. That work is already in this checkout.)` : opts.task;
  const wt: Worktree = createWorktree(opts.repoDir, id, opts.fromBranch);
  store.createRun({ id, task: opts.task, repo: wt.repo, branch: wt.branch, worktree: wt.path, base: wt.base, testCmd: opts.testCmd });
  const aborted = () => deps.signal?.aborted === true;
  deps.signal?.addEventListener('abort', () => killAgents(id), { once: true });
  const emit = (e: RunEvent) => { store.addEvent(id, e.kind, e); deps.onEvent?.(e); };
  emit({ kind: 'run_started', runId: id, branch: wt.branch, task: opts.task });

  const steps = new Map<string, StepResult & { def: PlanStep }>();
  const order: string[] = [];
  let currentDiff = '';
  let files: string[] = [];
  let lastVerify: { ok: boolean; out: string } | null = null;
  let planSource: 'head' | 'fallback' = 'head';
  let rounds = 0;

  const finish = (ok: boolean, reason: string, cancelled = false): RunReport => {
    store.finishRun(id, cancelled ? 'cancelled' : ok ? 'done' : 'failed', ok, reason);
    emit({ kind: 'run_finished', ok, reason });
    const report: RunReport = {
      id, task: opts.task, branch: wt.branch, worktree: wt.path, base: wt.base, ok, reason, planSource, rounds, cancelled,
      steps: order.map((i) => { const { def: _d, ...r } = steps.get(i)!; return r; }), changedFiles: files,
    };
    // Finished and successful: put the work into the project straight away when the user asked for that
    // (or when the project was brand new, so there was nothing to protect).
    const policy = cfg.autoMerge ?? 'new';
    if (ok && !cancelled && changedFiles(wt).length > 0 && (policy === 'always' || (policy === 'new' && isEmptyBase(wt.repo, wt.base)))) {
      try {
        const { into, commit } = mergeRun({ id, task: opts.task, repo: wt.repo, branch: wt.branch, worktree: wt.path, base: wt.base });
        store.setRunStatus(id, 'merged');
        emit({ kind: 'merged', into, auto: true, commit });
        report.merged = { into };
      } catch (e) {
        emit({ kind: 'merge_skipped', reason: (e as Error).message });
      }
    }
    return report;
  };

  /** Run one prompt on an agent, failing over across its slots. Used by steps AND head calls. */
  const execute = async (
    stepId: string, agent: AgentId, prompt: string, mode: AccessMode, onSlot?: (s: Slot) => void,
  ): Promise<{ result: RunResult | null; slot?: Slot; attempts: string[]; error?: string }> => {
    const attempts: string[] = [];
    const maxTries = (deps.slots[agent]?.length ?? 0) + 1;
    for (let i = 0; i < maxTries; i++) {
      let lease;
      try {
        const t = setTimeout(() => emit({ kind: 'step_waiting', id: stepId, agent, reason: 'all slots busy or cooling down' }), 50);
        try { lease = await pool.acquire(agent, deps.poolWaitMs ?? 120_000); } finally { clearTimeout(t); }
      } catch (e) {
        return { result: null, attempts, error: e instanceof PoolExhausted ? e.message : String((e as Error).message) };
      }
      attempts.push(lease.slot.id);
      onSlot?.(lease.slot);
      let lastActivity = Date.now();
      const began = Date.now();
      const hb = setInterval(() => emit({ kind: 'step_heartbeat', id: stepId, agent,
        elapsedSec: Math.round((Date.now() - began) / 1000), idleSec: Math.round((Date.now() - lastActivity) / 1000) }), deps.heartbeatMs ?? 20_000);
      hb.unref?.();
      let result: RunResult;
      const feed = makeFeed(emit, stepId, agent, steps.has(stepId));
      try {
        const adapter = adaptersMap[agent];
        if (!adapter) throw new Error(`unknown agent "${agent}"`);
        result = await runAgent(adapter, lease.slot, {
          prompt, cwd: wt.path, mode, tag: id, model: agentSettings(cfg, agent).model || undefined, effort: agentSettings(cfg, agent).effort || undefined, timeoutMs: cfg.stageTimeoutMin * 60_000, stallMs: cfg.stallMin * 60_000,
          onActivity: () => { lastActivity = Date.now(); },
        }, feed.onEvent);
      } finally { clearInterval(hb); feed.flush(); }
      const login = result.events.some((e) => e.type === 'error' && /needs login/.test(e.message));
      const outcome: Outcome = result.ok ? 'ok' : result.rateLimited ? 'quota' : login ? 'login' : 'error';
      pool.release(lease, outcome);
      if (outcome === 'quota' || outcome === 'login') {
        emit({ kind: 'step_failover', id: stepId, from: lease.slot.id, reason: outcome === 'quota' ? 'out of quota' : 'needs login' });
        continue;
      }
      return { result, slot: lease.slot, attempts };
    }
    return { result: null, attempts, error: `every ${agent} slot failed (quota/login)` };
  };

  /** Ask the head for JSON, validate, and retry once with the rejection reason. */
  const askHead = async <T>(label: string, prompt: string, validate: (raw: unknown) => { ok: true; value: T } | { ok: false; error: string }): Promise<T | null> => {
    let p = prompt;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { result, error } = await execute(label, head, p, 'read');
      let why = error ?? (result && !result.ok ? `head call failed: ${result.events.find((e) => e.type === 'error') ? (result.events.find((e) => e.type === 'error') as any).message : 'unknown'}` : '');
      if (!why && result) {
        try {
          const v = validate(extractJson(result.text));
          if (v.ok) return v.value;
          why = v.error;
        } catch (e) { why = (e as Error).message; }
      }
      if (error || (result && !result.ok)) return null; // transport failure: do not burn a repair retry
      p = repairPrompt(prompt, why);
    }
    return null;
  };

  const refreshChanges = () => { files = changedFiles(wt); currentDiff = clip(diffAgainstBase(wt), 12000); };

  const runStep = async (s: StepResult & { def: PlanStep }): Promise<void> => {
    const def = s.def;
    const needed = def.needs.map((n) => steps.get(n)!);
    const sawWrite = needed.some((n) => n.mode === 'write');
    const ui = cfg.designRouting !== false && isUiStep(def.goal, goal);
    const uiReview = ui && def.mode === 'read' && sawWrite;
    const ctx = needed.map((n) => `--- output of ${n.id} (${n.agent}) ---\n${clip(n.text || n.summary, 3000)}`).join('\n\n');
    const prompt = [
      `You are step "${def.id}" in a team of coding agents working on a git repository (your current directory).`,
      def.mode === 'read'
        ? 'Do NOT modify any files. Inspect, research or review only.'
        : (ui ? 'You may edit files in the current directory only. Do not run destructive commands. When done, summarise what you built and the design direction you chose in <=120 words.\n' + DESIGN_RULES + '\n'
          : 'You may edit files in the current directory only. Make the smallest correct change. Do not run destructive commands. When done, summarise what you changed in <=100 words.\n') + WRITE_RULES,
      `OVERALL TASK: ${goal}`,
      houseRules(cfg, false, def.agent).trim(),
      `YOUR GOAL: ${def.goal}`,
      ctx && `CONTEXT FROM EARLIER STEPS:\n${ctx}`,
      def.mode === 'read' && sawWrite
        ? `CHANGES SO FAR (git diff):\n${currentDiff || '(none)'}\nTEST RESULT (run by the system): ${lastVerify ? (lastVerify.ok ? 'passed' : 'FAILED\n' + clip(lastVerify.out, 1500)) : 'not run'}\n` +
          (uiReview ? DESIGN_REVIEW + '\n' : '') + 'Your reply MUST start with APPROVE or REQUEST_CHANGES on the first line, then short reasons.'
        : '',
    ].filter(Boolean).join('\n\n');

    s.status = 'running';
    const began = Date.now();
    const r = await execute(def.id, def.agent, prompt, def.mode, (slot) => {
      s.slot = slot.id;
      store.upsertStep({ runId: id, id: def.id, round: s.round, agent: def.agent, slot: slot.id, mode: def.mode, goal: def.goal, status: 'running', startedAt: Date.now() });
      emit({ kind: 'step_started', id: def.id, agent: def.agent, slot: slot.id, mode: def.mode });
    });
    s.attempts = r.attempts;
    s.durationMs = Date.now() - began;
    if (r.result?.ok) { s.status = 'done'; s.text = r.result.text; s.summary = clip(r.result.text, 600); }
    else {
      const err = r.error ?? (r.result?.events.find((e) => e.type === 'error') as { message: string } | undefined)?.message ?? r.result?.stderrTail.trim().split('\n').pop() ?? 'failed';
      s.status = 'failed'; s.summary = `failed: ${err}`; s.text = r.result?.text ?? '';
    }
    if (def.mode === 'write') {
      s.changed = commitAll(wt, `tandemrun ${def.id} (${def.agent}${s.status === 'done' ? '' : ', failed — partial'}): ${def.goal.slice(0, 60)}`);
      refreshChanges();
      // An agent can report success without having edited anything; make that visible to the head, the UI and the CLI.
      if (s.status === 'done' && !s.changed) s.summary = '⚠ reported success but changed no files. ' + s.summary;
    }
    store.upsertStep({ runId: id, id: def.id, round: s.round, agent: def.agent, slot: s.slot ?? null, mode: def.mode, goal: def.goal, status: s.status, summary: s.summary, endedAt: Date.now() });
    emit({ kind: 'step_finished', id: def.id, agent: def.agent, ok: s.status === 'done', status: s.status, summary: s.summary, durationMs: s.durationMs, changed: s.changed });
  };

  const addSteps = (defs: PlanStep[], round: number) => {
    for (const def of defs) {
      steps.set(def.id, { def, id: def.id, agent: def.agent, mode: def.mode, goal: def.goal, round, status: 'pending', summary: '', text: '', durationMs: 0, attempts: [] });
      order.push(def.id);
      store.upsertStep({ runId: id, id: def.id, round, agent: def.agent, slot: null, mode: def.mode, goal: def.goal, status: 'pending' });
    }
  };

  /** DAG scheduler: readers in parallel, writers strictly alone, plan order respected. */
  const executeRound = async (round: number) => {
    const running = new Map<string, Promise<void>>();
    const mine = () => order.map((i) => steps.get(i)!).filter((s) => s.round === round);
    for (;;) {
      if (aborted()) {
        for (const s of mine()) if (s.status === 'pending') {
          s.status = 'skipped'; s.summary = 'skipped: stopped by user';
          store.upsertStep({ runId: id, id: s.id, round, agent: s.agent, slot: null, mode: s.mode, goal: s.goal, status: 'skipped', summary: s.summary, endedAt: Date.now() });
        }
        if (running.size) await Promise.allSettled(running.values());
        return;
      }
      for (const s of mine()) {
        if (s.status !== 'pending') continue;
        const bad = s.def.needs.map((n) => steps.get(n)!).find((n) => n.status === 'failed' || n.status === 'skipped');
        if (bad) {
          s.status = 'skipped'; s.summary = `skipped: dependency ${bad.id} ${bad.status}`;
          store.upsertStep({ runId: id, id: s.id, round, agent: s.agent, slot: null, mode: s.mode, goal: s.goal, status: 'skipped', summary: s.summary, endedAt: Date.now() });
          emit({ kind: 'step_finished', id: s.id, agent: s.agent, ok: false, status: 'skipped', summary: s.summary, durationMs: 0 });
        }
      }
      const pending = mine().filter((s) => s.status === 'pending');
      if (!pending.length && !running.size) return;
      const writerRunning = [...running.keys()].some((k) => steps.get(k)!.mode === 'write');
      for (const s of pending) {
        if (!s.def.needs.every((n) => steps.get(n)!.status === 'done')) continue; // not ready yet
        if (s.mode === 'write') { if (!running.size) start(s); break; }  // writer waits for quiet; nothing leapfrogs it
        if (writerRunning || running.size >= cfg.maxParallel) break;
        start(s);
      }
      if (!running.size) {
        // Nothing runnable and nothing running: remaining steps are blocked on unfinished deps (cannot happen with validated plans).
        for (const s of mine()) if (s.status === 'pending') { s.status = 'skipped'; s.summary = 'skipped: unresolved dependencies'; }
        return;
      }
      await Promise.race(running.values());
    }
    function start(s: StepResult & { def: PlanStep }) {
      const p = runStep(s).catch((e) => { s.status = 'failed'; s.summary = `failed: ${(e as Error).message}`; }).finally(() => running.delete(s.id));
      running.set(s.id, p);
    }
  };

  const runVerify = async (): Promise<{ ok: boolean; out: string } | null> => {
    if (!opts.testCmd) return null;
    let r: { ok: boolean; out: string };
    try {
      const { stdout, stderr } = await execFileP('sh', ['-c', opts.testCmd], { cwd: wt.path, timeout: cfg.stageTimeoutMin * 60_000, maxBuffer: 4_000_000 });
      r = { ok: true, out: clip(stdout + stderr, 3000) };
    } catch (e: any) { r = { ok: false, out: clip(String(e.stdout ?? '') + String(e.stderr ?? e.message), 3000) }; }
    emit({ kind: 'verify', ok: r.ok, cmd: opts.testCmd, output: r.out });
    return r;
  };

  try {
    // ---- 0. setup (fresh worktrees have no node_modules etc.); failure is a warning, not fatal
    if (opts.setupCmd) {
      try {
        const { stdout, stderr } = await execFileP('sh', ['-c', opts.setupCmd], { cwd: wt.path, timeout: 10 * 60_000, maxBuffer: 4_000_000 });
        emit({ kind: 'setup', ok: true, cmd: opts.setupCmd, output: clip(stdout + stderr, 1500) });
      } catch (e: any) {
        emit({ kind: 'setup', ok: false, cmd: opts.setupCmd, output: clip(String(e.stderr ?? e.message), 1500) });
      }
    }

    // ---- 1. plan
    emit({ kind: 'planning', head });
    const rules = { available, maxSteps: cfg.maxSteps, canRead };
    const scores = cfg.useCalibration ? store.getScores(cfg.agents) : undefined;
    let plan = await askHead<Plan>('plan', planPrompt(goal, cfg, available, listFiles(wt), scores, canRead), (raw) => validatePlan(raw, rules));
    if (!plan) { plan = fallbackPlan(goal, cfg, available, scores, canRead); planSource = 'fallback'; }
    const routed = routeDesign(plan.steps, goal, cfg, available, canRead);
    if (routed.moved.length) plan = { ...plan, steps: routed.steps, note: `interface work (${routed.moved.join(', ')}) goes to ${routed.steps.find((x) => x.id === routed.moved[0])!.agent} for design quality` };
    if (aborted()) { emit({ kind: 'cancelled', reason: 'stopped by user' }); return finish(false, 'stopped by user', true); }
    emit({ kind: 'plan', source: planSource, note: plan.note, steps: plan.steps });

    if (cfg.autonomy === 'approve') {
      emit({ kind: 'awaiting_approval' });
      const yes = deps.approve ? await deps.approve(plan) : false;
      if (!yes) {
        emit({ kind: 'cancelled', reason: aborted() ? 'stopped by user' : 'plan declined' });
        removeWorktree(wt, true);
        return finish(false, aborted() ? 'stopped by user' : 'cancelled before running (plan declined)', true);
      }
    }

    // ---- 2. execute, verify, supervise
    addSteps(plan.steps, 0);
    for (let round = 0; ; round++) {
      rounds = round;
      await executeRound(round);
      refreshChanges();
      if (aborted()) { emit({ kind: 'cancelled', reason: 'stopped by user' }); return finish(false, 'stopped by user (work so far is kept on the branch)', true); }
      if ([...steps.values()].some((s) => s.mode === 'write' && s.status === 'done')) lastVerify = await runVerify();

      const all = order.map((i) => steps.get(i)!);
      const anyBad = all.some((s) => s.status === 'failed' || s.status === 'skipped');
      const verdicts = all.map((s) => (s.status === 'done' ? verdictOf(s.text) : null)).filter(Boolean);
      const lastVerdict = verdicts.at(-1) ?? null;
      const wrote = all.some((s) => s.mode === 'write' && s.status === 'done');
      const testsOk = lastVerify ? lastVerify.ok : true;
      const clean = !anyBad && testsOk && wrote && files.length > 0 && lastVerdict === 'approve';

      let decision: Decision; let by: 'head' | 'kernel' = 'kernel';
      if (clean) decision = { action: 'done', reason: 'all steps succeeded, tests passed, review approved' };
      else {
        emit({ kind: 'deciding', round });
        by = 'head';
        const digest: Digest = {
          task: goal, round, changedFiles: files,
          verify: lastVerify ? (lastVerify.ok ? 'passed' : 'FAILED:\n' + clip(lastVerify.out, 800)) : 'not configured',
          remainingSteps: cfg.maxSteps - order.length,
          steps: all.map((s) => ({ id: s.id, agent: s.agent, mode: s.mode, status: s.status, goal: s.goal, summary: s.summary })),
        };
        const dr = { available, maxSteps: cfg.maxSteps, existingIds: order, canRead };
        decision = (await askHead<Decision>(`decide-${round}`, decisionPrompt(digest, cfg, available), (raw) => validateDecision(raw, dr)))
          ?? { action: 'give_up', reason: 'head could not produce a valid decision' };
      }
      emit({ kind: 'decision', round, action: decision.action, reason: decision.reason, by });

      if (decision.action === 'add_steps') {
        if (round >= cfg.maxRounds) return finish(false, `still failing after ${cfg.maxRounds} rounds of fixes`);
        addSteps(routeDesign(decision.steps, goal, cfg, available, canRead).steps, round + 1);
        continue;
      }
      // The kernel has the final word: the head cannot declare success over failing tests or no changes.
      if (decision.action === 'done') {
        if (!testsOk) return finish(false, 'head said done but the tests are failing');
        if (!wrote || files.length === 0) return finish(false, 'head said done but nothing was changed');
        return finish(true, decision.reason);
      }
      return finish(false, decision.reason);
    }
  } catch (e) {
    store.finishRun(id, 'failed', false);
    emit({ kind: 'run_finished', ok: false, reason: `engine error: ${(e as Error).message}` });
    throw e;
  }
}

export { dataDir };


const clipSay = (s: string, n = 400) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? '…' + t.slice(-(n - 1)) : t; };
/** Keep the start and the end of long output; the middle is what nobody reads. */
export const clipOutput = (s: string, n = 1600) => { const t = s.replace(/\r/g, '').trimEnd(); return t.length > n ? t.slice(0, Math.round(n * 0.7)) + `\n… ${t.length - n} characters left out …\n` + t.slice(-Math.round(n * 0.3)) : t; };

/**
 * Forwards an agent's parsed events to the run as `step_activity` (tool calls), `step_say` (the latest narration, throttled),
 * `step_message` (each whole message) and `step_detail` (tool output, edits, thoughts).
 * Repeats are dropped and each attempt is capped, so a chatty agent cannot flood the event log.
 */
export function makeFeed(emit: (e: RunEvent) => void, id: string, agent: AgentId, withSay: boolean, now: () => number = Date.now, maxActivity = 150, sayEveryMs = 1200, maxDetail = 120) {
  let last = '', lastChange = '', count = 0, say = '', sayAt = 0, sayDirty = false, pending = '', details = 0, messages = 0;
  const pushSay = () => { if (withSay && sayDirty && say.trim()) { emit({ kind: 'step_say', id, agent, text: clipSay(say) }); sayAt = now(); sayDirty = false; } };
  const pushMessage = (t: string) => { if (withSay && t.trim() && messages++ < 80) emit({ kind: 'step_message', id, agent, text: clipOutput(t, 6000) }); };
  const flushPending = () => { if (pending) { pushMessage(pending); pending = ''; } };
  return {
    onEvent(e: AgentEvent) {
      if (e.type === 'activity') {
        flushPending();
        if (e.label === last || count >= maxActivity) return;
        last = e.label; count++;
        emit({ kind: 'step_activity', id, agent, act: e.act, label: e.label });
      } else if (e.type === 'text') {
        say = e.delta ? say + e.text : e.text; sayDirty = true;
        if (e.delta) pending += e.text; else { flushPending(); pushMessage(e.text); }
        if (now() - sayAt >= sayEveryMs) pushSay();
      } else if (e.type === 'detail' && details < maxDetail && !(e.kind === 'change' && e.text === lastChange)) {
        flushPending(); details++; if (e.kind === 'change') lastChange = e.text;
        const text = clipOutput(e.text, e.kind === 'thought' ? 1200 : 1600);
        if (text) emit({ kind: 'step_detail', id, agent, detail: e.kind, text, ...(e.ok === undefined ? {} : { ok: e.ok }) });
      }
    },
    flush() { flushPending(); pushSay(); },
  };
}
