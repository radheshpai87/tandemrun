import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULTS, SlotPool, Store, runTask, type AgentId, type TandemrunConfig, type RunEvent } from '../src/index.ts';
import { PLAN, fake, makeEmptyRepo, makeRepo, slot, step, type Behavior, type Ctx } from './helpers.ts';
import { readFileSync, writeFileSync } from 'node:fs';

const cfg = (o: Partial<TandemrunConfig> = {}): TandemrunConfig => ({ ...DEFAULTS, stallMin: 1, ...o });
const isPlan = (c: Ctx) => /Plan the work/.test(c.prompt);
const isDecide = (c: Ctx) => /Decide what happens next/.test(c.prompt);

interface Rig { events: RunEvent[]; store: Store; pool: SlotPool; deps: any; headCalls: string[] }
function rig(handlers: { claude: (c: Ctx) => Behavior; agy?: (c: Ctx) => Behavior; codex?: (c: Ctx) => Behavior },
  slots: Partial<Record<AgentId, string[]>> = { claude: ['claude:1'], agy: ['agy:1'], codex: ['codex:1'] }): Rig {
  const events: RunEvent[] = []; const headCalls: string[] = [];
  const store = new Store(':memory:');
  const sl = Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, v!.map(slot)])) as any;
  const pool = new SlotPool(sl, store);
  const wrap = (f: (c: Ctx) => Behavior) => (c: Ctx) => { if (isPlan(c)) headCalls.push('plan'); if (isDecide(c)) headCalls.push('decide'); return f(c); };
  const deps = {
    store, pool, slots: sl, onEvent: (e: RunEvent) => events.push(e), heartbeatMs: 60_000,
    adapters: {
      claude: fake('claude', wrap(handlers.claude)),
      agy: fake('agy', handlers.agy ?? (() => ({ reply: 'built' }))),
      codex: fake('codex', handlers.codex ?? (() => ({ reply: 'research' }))),
    },
  };
  return { events, store, pool, deps, headCalls };
}
const stepEvents = (r: Rig, id: string) => ({
  start: r.events.findIndex((e) => e.kind === 'step_started' && e.id === id),
  end: r.events.findIndex((e) => e.kind === 'step_finished' && e.id === id),
});

test('engine: head plan -> parallel readers -> writer -> review; clean run skips the head decision call', async () => {
  const { repo, g } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c)
      ? { reply: PLAN([step('s1', 'codex', 'read'), step('s2', 'claude', 'read'), step('s3', 'agy', 'write', ['s1', 's2']), step('s4', 'claude', 'read', ['s3'])]) }
      : c.prompt.includes('YOUR GOAL: do s4') ? { reply: 'APPROVE looks right' } : { reply: 'notes' },
    codex: () => ({ reply: 'research', delay: 400 }),
    agy: () => ({ reply: 'built', writes: ['feature.txt', 'x'] }),
  });
  const report = await runTask(cfg(), { task: 'add feature', repoDir: repo, testCmd: 'test -f feature.txt' }, r.deps);

  assert.equal(report.ok, true, report.reason);
  assert.equal(report.planSource, 'head');
  assert.deepEqual(report.steps.map((s) => s.status), ['done', 'done', 'done', 'done']);
  // s1 (codex, slow) and s2 (claude) overlap: s2 started before s1 finished
  assert.ok(stepEvents(r, 's2').start < stepEvents(r, 's1').end, 'readers ran in parallel');
  // writer waited for both readers
  assert.ok(stepEvents(r, 's3').start > stepEvents(r, 's1').end && stepEvents(r, 's3').start > stepEvents(r, 's2').end);
  assert.deepEqual(r.headCalls, ['plan'], 'no decide call on a clean run');
  assert.equal(r.events.find((e) => e.kind === 'decision' && (e as any).by === 'kernel') !== undefined, true);
  // isolation + per-step commit
  assert.equal(existsSync(join(repo, 'feature.txt')), false);
  assert.match(g('log', '--format=%s', `${report.branch}`, '-1'), /tandemrun s3 \(agy\)/);
  assert.equal(r.store.getRun(report.id)!.status, 'done');
  assert.equal(r.store.listSteps(report.id).length, 4);
  assert.ok(r.store.listEvents(report.id).length >= 10);
});

test('engine: writers never overlap each other', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c)
      ? { reply: PLAN([step('w1', 'agy', 'write'), step('w2', 'agy', 'write'), step('s3', 'claude', 'read', ['w1', 'w2'])]) }
      : { reply: 'APPROVE' },
    agy: (c) => ({ delay: 300, writes: [c.prompt.includes('do w1') ? 'a.txt' : 'b.txt', '1'] }),
  }, { claude: ['claude:1'], agy: ['agy:1', 'agy:2'] });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.ok(stepEvents(r, 'w2').start > stepEvents(r, 'w1').end, 'w2 waited for w1 even with a free slot');
  assert.deepEqual(report.changedFiles.sort(), ['a.txt', 'b.txt']);
});

test('engine: invalid head plan twice -> fallback plan, run still completes', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: 'I refuse to output JSON' } : { reply: 'APPROVE fine' },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.equal(report.planSource, 'fallback');
  assert.equal(report.ok, true, report.reason);
  assert.equal(r.headCalls.filter((h) => h === 'plan').length, 2, 'one repair retry');
});

test('engine: failing tests -> head adds a fix step -> round 2 passes', async () => {
  const { repo } = makeRepo();
  let decided = 0;
  const r = rig({
    claude: (c) => {
      if (isPlan(c)) return { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) };
      if (isDecide(c)) { decided++; return { reply: JSON.stringify({ action: 'add_steps', reason: 'tests fail', steps: [step('f1', 'agy', 'write', ['s1']), step('f2', 'claude', 'read', ['f1'])] }) }; }
      return { reply: 'APPROVE' };
    },
    agy: (c) => ({ writes: c.prompt.includes('do f1') ? ['ok.txt', '1'] : ['other.txt', '1'] }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo, testCmd: 'test -f ok.txt' }, r.deps);
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.rounds, 1);
  assert.equal(decided, 1);
  assert.deepEqual(r.events.filter((e) => e.kind === 'verify').map((e: any) => e.ok), [false, true]);
});

test('engine: the kernel overrides a head that says "done" while tests fail', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write')]) } : { reply: JSON.stringify({ action: 'done', reason: 'looks good to me' }) },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo, testCmd: 'exit 1' }, r.deps);
  assert.equal(report.ok, false);
  assert.match(report.reason, /tests are failing/);
});

test('engine: gives up after maxRounds of fixes', async () => {
  const { repo } = makeRepo();
  let n = 0;
  const r = rig({
    claude: (c) => {
      if (isPlan(c)) return { reply: PLAN([step('s1', 'agy', 'write')]) };
      if (isDecide(c)) return { reply: JSON.stringify({ action: 'add_steps', reason: 'retry', steps: [step(`r${++n}`, 'agy', 'write', ['s1'])] }) };
      return { reply: 'APPROVE' };
    },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  const report = await runTask(cfg({ maxRounds: 1 }), { task: 't', repoDir: repo, testCmd: 'exit 1' }, r.deps);
  assert.equal(report.ok, false);
  assert.match(report.reason, /after 1 rounds/);
});

test('engine: quota on one AGY account fails over to the next and cools the first', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: (c) => c.slot.id === 'agy:1' ? { quota: true } : { writes: ['f.txt', '1'] },
  }, { claude: ['claude:1'], agy: ['agy:1', 'agy:2'] });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.equal(report.ok, true, report.reason);
  assert.deepEqual(report.steps[0]!.attempts, ['agy:1', 'agy:2']);
  assert.ok(r.events.some((e) => e.kind === 'step_failover'));
  assert.ok(r.pool.status().find((s) => s.slot.id === 'agy:1')!.state.cooldownUntil > Date.now());
});

test('engine: a failed dependency skips dependents; head gives up -> run not ok', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'codex', 'read'), step('s2', 'agy', 'write', ['s1'])]) }
      : { reply: JSON.stringify({ action: 'give_up', reason: 'research is unavailable' }) },
    codex: () => ({ fail: true }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.deepEqual(report.steps.map((s) => s.status), ['failed', 'skipped']);
  assert.equal(report.ok, false);
  assert.equal(report.reason, 'research is unavailable');
});

test('engine: approve mode asks first; declining runs nothing and cleans up', async () => {
  const { repo, g } = makeRepo();
  const r = rig({ claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write')]) } : { reply: 'APPROVE' } });
  let asked: any = null;
  const report = await runTask(cfg({ autonomy: 'approve' }), { task: 't', repoDir: repo }, { ...r.deps, approve: async (p: any) => { asked = p; return false; } });
  assert.equal(report.cancelled, true);
  assert.equal(asked.steps.length, 1);
  assert.equal(report.steps.length, 0);
  assert.equal(g('branch', '--list', 'tandemrun/*').trim(), '', 'branch removed');
  assert.equal(r.store.getRun(report.id)!.status, 'cancelled');
});

test('engine: approve mode runs when accepted', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  const report = await runTask(cfg({ autonomy: 'approve' }), { task: 't', repoDir: repo }, { ...r.deps, approve: async () => true });
  assert.equal(report.ok, true, report.reason);
});

test('engine: head not installed -> another agent becomes the head', async () => {
  const { repo } = makeRepo();
  const r = rig({ claude: () => ({}), agy: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'codex', 'read', ['s1'])]) } : { writes: ['f.txt', '1'] },
    codex: () => ({ reply: 'APPROVE' }) }, { agy: ['agy:1'], codex: ['codex:1'] });
  const report = await runTask(cfg({ head: 'claude' }), { task: 't', repoDir: repo }, r.deps);
  assert.equal(report.ok, true, report.reason);
  const planning = r.events.find((e) => e.kind === 'planning') as any;
  assert.equal(planning.head, 'agy');
});

test('engine: stopping a run kills its agent, skips the rest, keeps the branch', async () => {
  const { repo, g } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: () => ({ hang: true }),
  });
  const ac = new AbortController();
  r.deps.signal = ac.signal;
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 700);
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.ok(Date.now() - t0 < 6000, 'did not wait for the hung agent');
  assert.equal(report.cancelled, true);
  assert.equal(report.ok, false);
  assert.equal(report.steps.find((s) => s.id === 's2')!.status, 'skipped');
  assert.equal(r.store.getRun(report.id)!.status, 'cancelled');
  assert.match(g('branch', '--list', 'tandemrun/*'), /tandemrun\//, 'branch kept');
});

test('engine: setup command runs in the worktree before planning; failure is a warning only', async () => {
  const { repo } = makeRepo();
  const mk = () => rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  let r = mk();
  let report = await runTask(cfg(), { task: 't', repoDir: repo, setupCmd: 'echo installed > deps.txt' }, r.deps);
  const setup = r.events.find((e) => e.kind === 'setup') as any;
  assert.equal(setup.ok, true);
  assert.equal(r.events.findIndex((e) => e.kind === 'setup') < r.events.findIndex((e) => e.kind === 'plan'), true);
  assert.equal(report.ok, true, report.reason);
  r = mk();
  report = await runTask(cfg(), { task: 't', repoDir: repo, setupCmd: 'exit 3' }, r.deps);
  assert.equal((r.events.find((e) => e.kind === 'setup') as any).ok, false);
  assert.equal(report.ok, true, 'run continues despite failed setup');
});

test('engine: run row records base, test command and the final reason', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: () => ({ writes: ['f.txt', '1'] }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo, testCmd: 'test -f f.txt' }, r.deps);
  const row = r.store.getRun(report.id)!;
  assert.equal(row.base, report.base);
  assert.equal(row.testCmd, 'test -f f.txt');
  assert.match(row.reason!, /review approved/);
});

test('engine: per-agent model/effort and house rules reach the right agents; measured scores reach the head', async () => {
  const { repo } = makeRepo();
  const seen: Record<string, { model?: string; effort?: string; prompt: string }[]> = { claude: [], agy: [], codex: [] };
  const c = cfg();
  c.agents.agy = { model: 'gemini-4-hydrogen-high', effort: 'low' }; c.agents.claude = { model: 'opus', effort: '' };
  c.instructions.global = 'GLOBAL-RULE'; c.instructions.byAgent.agy = 'AGY-ONLY-RULE'; c.instructions.head = 'HEAD-RULE';
  const r = rig({
    claude: (x) => { seen.claude!.push(x); return isPlan(x) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' }; },
    agy: (x) => { seen.agy!.push(x); return { writes: ['f.txt', '1'] }; },
  });
  r.store.addCalibration({ runId: 'c', at: 1, agent: 'agy', slot: 'agy:1', taskId: 'code-roman', skill: 'code', status: 'ok', score: 0.93, durationMs: 1000, tokens: 1, model: 'gemini-4-hydrogen-high', effort: 'low', detail: '' });
  await runTask(c, { task: 't', repoDir: repo }, r.deps);
  assert.deepEqual([seen.agy![0]!.model, seen.agy![0]!.effort], ['gemini-4-hydrogen-high', 'low']);
  assert.equal(seen.claude![0]!.model, 'opus');
  assert.equal(seen.claude![0]!.effort, undefined, 'empty effort means no flag');
  assert.match(seen.agy![0]!.prompt, /GLOBAL-RULE/); assert.match(seen.agy![0]!.prompt, /AGY-ONLY-RULE/);
  const planCall = seen.claude!.find((x) => /Plan the work/.test(x.prompt))!;
  assert.match(planCall.prompt, /HEAD-RULE/); assert.match(planCall.prompt, /code 93%/);
  const reviewCall = seen.claude!.find((x) => /YOUR GOAL: do s2/.test(x.prompt))!;
  assert.match(reviewCall.prompt, /GLOBAL-RULE/); assert.ok(!/AGY-ONLY-RULE/.test(reviewCall.prompt), 'agent-specific rules stay with their agent');
});

test('engine: a write step that reports success but changes nothing is flagged, and the run is not ok', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) }
      : isDecide(c) ? { reply: JSON.stringify({ action: 'give_up', reason: 'nothing was built' }) } : { reply: 'APPROVE' },
    agy: () => ({ reply: 'I fixed everything!' }), // claims success, edits nothing
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  const s1 = report.steps.find((s) => s.id === 's1')!;
  assert.equal(s1.status, 'done');
  assert.equal(s1.changed, false);
  assert.match(s1.summary, /reported success but changed no files/);
  assert.equal((r.events.find((e) => e.kind === 'step_finished' && (e as any).id === 's1') as any).changed, false);
  assert.equal(report.ok, false);
  assert.ok(r.headCalls.includes('decide'), 'the head is consulted instead of the run being called clean');
});

test('engine: write steps are told how to edit and not to claim unmade changes', async () => {
  const { repo } = makeRepo();
  const prompts: string[] = [];
  const r = rig({ claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE' },
    agy: (c) => { prompts.push(c.prompt); return { writes: ['f.txt', '1'] }; } });
  await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.match(prompts[0]!, /file-editing tools/);
  assert.match(prompts[0]!, /do not claim you ran it/);
});

test('engine: agents’ tool activity reaches the run as step_activity (and narration as step_say) for plan steps', async () => {
  const { repo } = makeRepo();
  const r = rig({
    claude: (c) => isPlan(c)
      ? { acts: ['Reading README.md'], reply: PLAN([step('s1', 'codex', 'read'), step('s2', 'claude', 'read', ['s1'])]) }
      : { reply: 'APPROVE fine' },
    codex: () => ({ acts: ['Reading src/a.ts', 'Searching for "x"', 'Searching for "x"'], reply: 'found it' }),
  });
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  const acts = r.events.filter((e): e is Extract<RunEvent, { kind: 'step_activity' }> => e.kind === 'step_activity');
  assert.deepEqual(acts.filter((e) => e.id === 's1').map((e) => e.label), ['Reading src/a.ts', 'Searching for "x"'], 'repeats dropped');
  assert.ok(acts.some((e) => !new Set(r.events.filter((x) => x.kind === 'step_started').map((x: any) => x.id)).has(e.id)), 'the head’s own activity is reported under its call id');
  const says = r.events.filter((e) => e.kind === 'step_say') as Extract<RunEvent, { kind: 'step_say' }>[];
  assert.ok(says.some((e) => e.id === 's1' && e.text === 'found it'));
  const stepIds = new Set(r.events.filter((e) => e.kind === 'step_started').map((e: any) => e.id));
  assert.deepEqual(says.filter((e) => !stepIds.has(e.id)).map((e) => e.id), [], 'no narration for head calls (it is raw JSON)');
  // persisted, so a page opened later (or `tandemrun show`) can replay it
  assert.ok(r.store.listEvents(report.id).some((e) => e.kind === 'step_activity'));
});

// ---- automatic merge into the project root
const writerRig = () => rig({
  claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE fine' },
  agy: () => ({ writes: ['site.html', '<h1>hi</h1>'] }),
});

test('auto-merge: a brand-new (empty) project gets the finished files in its root by default', async () => {
  const { repo, g } = makeEmptyRepo();
  const r = writerRig();
  const report = await runTask(cfg(), { task: 'make a site', repoDir: repo }, r.deps);
  assert.ok(report.ok);
  assert.deepEqual(report.merged, { into: 'main' });
  assert.equal(readFileSync(join(repo, 'site.html'), 'utf8'), '<h1>hi</h1>');
  assert.equal(r.store.getRun(report.id)!.status, 'merged');
  assert.ok(r.events.some((e) => e.kind === 'merged'));
  assert.equal(existsSync(report.worktree), false, 'no hidden worktree left to dig through');
  assert.equal(g('status', '--porcelain').trim(), '');
});

test('auto-merge: an existing project is left alone by default (review first)', async () => {
  const { repo } = makeRepo();
  const r = writerRig();
  const report = await runTask(cfg(), { task: 't', repoDir: repo }, r.deps);
  assert.ok(report.ok); assert.equal(report.merged, undefined);
  assert.equal(existsSync(join(repo, 'site.html')), false);
  assert.equal(r.store.getRun(report.id)!.status, 'done');
});

test('auto-merge: "always" merges into an existing project; "never" keeps even a new project for review', async () => {
  const a = makeRepo(); const ra = writerRig();
  const always = await runTask(cfg({ autoMerge: 'always' }), { task: 't', repoDir: a.repo }, ra.deps);
  assert.deepEqual(always.merged, { into: 'main' }); assert.ok(existsSync(join(a.repo, 'site.html')));
  const b = makeEmptyRepo(); const rb = writerRig();
  const never = await runTask(cfg({ autoMerge: 'never' }), { task: 't', repoDir: b.repo }, rb.deps);
  assert.equal(never.merged, undefined); assert.equal(existsSync(join(b.repo, 'site.html')), false);
});

test('auto-merge: uncommitted changes in the project skip the merge with a reason, and the run is still kept for review', async () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, 'README.md'), 'my work in progress');
  const r = writerRig();
  const report = await runTask(cfg({ autoMerge: 'always' }), { task: 't', repoDir: repo }, r.deps);
  assert.ok(report.ok); assert.equal(report.merged, undefined);
  const skipped = r.events.find((e) => e.kind === 'merge_skipped') as Extract<RunEvent, { kind: 'merge_skipped' }>;
  assert.match(skipped.reason, /uncommitted changes/);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'my work in progress');
  assert.equal(existsSync(report.worktree), true);
});

test('auto-merge: a run that changed nothing, or failed, is never merged', async () => {
  const { repo } = makeEmptyRepo();
  const r = rig({ claude: (c) => isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write')]) } : { reply: 'APPROVE' }, agy: () => ({ reply: 'did nothing' }) });
  const report = await runTask(cfg({ autoMerge: 'always' }), { task: 't', repoDir: repo }, r.deps);
  assert.equal(report.merged, undefined);
});

// ---- follow-up runs
test('follow-up: builds on the earlier run\'s unmerged branch and tells the agents what it continues', async () => {
  const { repo } = makeRepo();
  const first = writerRig();
  const r1 = await runTask(cfg(), { task: 'make a site', repoDir: repo }, first.deps);
  assert.ok(r1.ok && !r1.merged);
  const seen: string[] = [];
  const second = rig({
    claude: (c) => { seen.push(JSON.stringify(c)); return isPlan(c) ? { reply: PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]) } : { reply: 'APPROVE fine' }; },
    agy: () => ({ writes: ['more.txt', 'x'] }),
  });
  const r2 = await runTask(cfg(), { task: 'add a footer', repoDir: repo, fromBranch: r1.branch, context: 'make a site' }, second.deps);
  assert.ok(r2.ok, r2.reason);
  assert.ok(existsSync(join(r2.worktree, 'site.html')), 'earlier work is in the new checkout');
  assert.ok(seen.join('').includes('continues earlier work on: make a site'));
  assert.deepEqual(r2.changedFiles, ['more.txt']);
});

test('follow-up: a vanished branch falls back to the project\'s current state', async () => {
  const { repo } = makeRepo();
  const r = writerRig();
  const report = await runTask(cfg(), { task: 't', repoDir: repo, fromBranch: 'tandemrun/nope', context: 'x' }, r.deps);
  assert.ok(report.ok);
});
