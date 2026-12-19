import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BENCHMARKS, Store, setConfig } from '@tandemrun/core';
import { startDaemon } from '../src/server.ts';
import { PLAN, fake, makeRepo, slot, step, type Behavior, type Ctx } from '../../core/test/helpers.ts';

const benchOf = (c: Ctx) => BENCHMARKS.find((b) => c.prompt.startsWith(b.prompt));
const solveBench = (c: Ctx): Behavior => {
  const t = benchOf(c)!;
  if (t.mode === 'write') { const [n, b] = Object.entries(t.reference!)[0]!; return { writes: [n, b], reply: 'done' }; }
  return { reply: ({ 'research-config': '5 days in src/env.js', 'research-callchain': 'handleSignup createUser notifyUser sendEmail', 'review-bug': 'REQUEST_CHANGES xs.length - 1 divides wrongly', 'review-clean': 'APPROVE' } as Record<string, string>)[t.id]! };
};

process.env.TANDEMRUN_HOME = mkdtempSync(join(tmpdir(), 'fhome-'));
const UI = 'http://localhost:4318';
const isPlan = (c: Ctx) => /Plan the work/.test(c.prompt);

let d: Awaited<ReturnType<typeof startDaemon>>;
let agy: (c: Ctx) => Behavior = () => ({ writes: ['feature.txt', 'hello'] });
let plan = PLAN([step('s1', 'agy', 'write'), step('s2', 'claude', 'read', ['s1'])]);

before(async () => {
  setConfig({ requireTrust: false });   // most tests are about runs, not about the trust prompt (it has its own test below)
  d = await startDaemon({
    port: 0, uiOrigins: [UI], store: new Store(':memory:'),
    models: async () => ({ claude: [{ id: 'opus', label: 'Opus' }], agy: [{ id: 'gemini-x', label: 'Gemini X' }], codex: [] }),
    engine: {
      heartbeatMs: 60_000, taskTimeoutMs: 20_000,
      slots: { claude: [slot('claude:1')], agy: [slot('agy:1')], codex: [slot('codex:1')] },
      adapters: {
        claude: fake('claude', (c) => (benchOf(c) ? solveBench(c) : isPlan(c) ? { reply: plan } : { reply: 'APPROVE good' })),
        agy: fake('agy', (c) => agy(c)),
        codex: fake('codex', () => ({ reply: 'research' })),
      },
    },
  });
});
after(() => d.close());

const base = () => `http://127.0.0.1:${d.port}`;
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base() + path, { method, headers: { 'content-type': 'application/json', origin: UI, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (r: Response) => r.json() as Promise<any>;
const waitFor = async <T>(fn: () => Promise<T | false>, ms = 15000): Promise<T> => {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting'); await new Promise((r) => setTimeout(r, 100)); }
};
const waitRun = (id: string, pred: (v: any) => boolean) => waitFor(async () => { const v = await json(await call('GET', `/api/runs/${id}`)); return pred(v) ? v : false; });

test('security: wrong Host, wrong Origin, and non-JSON posts are rejected; allowed origin gets CORS', async () => {
  // (fetch silently ignores a custom Host header, so use raw http to really send a rebinding-style one)
  const evilHost = await new Promise<number>((ok) => {
    request({ host: '127.0.0.1', port: d.port, path: '/api/health', headers: { host: 'evil.example:80' } }, (r) => { r.resume(); ok(r.statusCode ?? 0); }).end();
  });
  assert.equal(evilHost, 403);
  assert.equal((await call('GET', '/api/health', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(base() + '/api/runs', { method: 'POST', headers: { 'content-type': 'text/plain', origin: UI }, body: '{"task":"x"}' })).status, 415);
  const ok = await call('GET', '/api/health');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), UI);
  const pre = await fetch(base() + '/api/runs', { method: 'OPTIONS', headers: { origin: UI } });
  assert.equal(pre.status, 204);
  assert.equal((await fetch(base() + '/api/health')).status, 200, 'non-browser clients (no Origin) still work');
});

test('runs: friendly errors for empty task, missing folder, not-a-repo, no commits', async () => {
  const code = async (b: object) => (await json(await call('POST', '/api/runs', b))).code;
  assert.equal(await code({ task: '  ' }), 'empty_task');
  assert.equal(await code({ task: 'x', repo: '/definitely/not/here' }), 'missing');
  const plain = mkdtempSync(join(tmpdir(), 'plain-'));
  assert.equal(await code({ task: 'x', repo: plain }), 'not_git');
  const st = await json(await call('GET', `/api/repo?path=${encodeURIComponent(plain)}`));
  assert.equal(st.isRepo, false);
  assert.equal((await call('POST', '/api/repo/init', { path: plain })).status, 200);
  assert.equal((await json(await call('GET', `/api/repo?path=${encodeURIComponent(plain)}`))).hasCommit, true);
});

test('config: valid patch applies, invalid is rejected', async () => {
  const ok = await call('PUT', '/api/config', { head: 'codex', roles: { build: 'claude' }, maxParallel: 2 });
  assert.equal(ok.status, 200);
  const c = await json(ok);
  assert.deepEqual([c.head, c.roles.build, c.maxParallel], ['codex', 'claude', 2]);
  assert.equal((await call('PUT', '/api/config', { head: 'gpt' })).status, 422);
  assert.equal((await call('PUT', '/api/config', { evil: 1 })).status, 422);
  assert.equal((await call('PUT', '/api/config', { maxParallel: 999 })).status, 422);
  await call('PUT', '/api/config', { head: 'claude', roles: { build: 'agy' }, maxParallel: 3 });
});

test('full flow: start run -> SSE stream -> diff -> merge into the user branch', async () => {
  const { repo, g } = makeRepo();
  const r = await call('POST', '/api/runs', { task: 'add a feature', repo, testCmd: 'test -f feature.txt' });
  assert.equal(r.status, 201);
  const { id } = await json(r);

  // SSE: replays from the start and ends by itself when the run is over
  const sse = await fetch(`${base()}/api/runs/${id}/events`, { headers: { origin: UI } });
  const text = await sse.text();
  assert.match(text, /event: end/);
  const kinds = [...text.matchAll(/^data: (.*)$/gm)].map((m) => { try { return JSON.parse(m[1]!).kind as string; } catch { return ''; } });
  for (const k of ['run_started', 'plan', 'step_started', 'step_finished', 'verify', 'run_finished']) assert.ok(kinds.includes(k), `stream has ${k}`);
  const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));

  const v = await waitRun(id, (x) => x.run.status === 'done');
  assert.equal(v.run.ok, 1);
  assert.equal(v.steps.length, 2);
  assert.equal(v.verify.ok, true);

  const diff = await json(await call('GET', `/api/runs/${id}/diff`));
  assert.deepEqual(diff.files, [{ status: 'A', path: 'feature.txt' }]);
  assert.match(diff.diff, /\+hello/);

  // dirty project -> refused, nothing changes
  writeFileSync(join(repo, 'README.md'), 'edited');
  const refused = await call('POST', `/api/runs/${id}/merge`, {});
  assert.equal(refused.status, 409);
  assert.equal((await json(refused)).code, 'dirty');
  g('checkout', '--', 'README.md');
  writeFileSync(join(repo, 'notes.txt'), 'my own untracked scratch file'); // must not block the merge

  const merged = await call('POST', `/api/runs/${id}/merge`, {});
  assert.equal(merged.status, 200);
  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'hello');
  assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'my own untracked scratch file', 'untracked files untouched');
  assert.equal(g('branch', '--list', 'tandemrun/*').trim(), '', 'branch cleaned up');
  assert.equal((await json(await call('GET', `/api/runs/${id}`))).run.status, 'merged');
  // the branch is gone, but the page can still show what the merge brought in
  const after = await json(await call('GET', `/api/runs/${id}/diff`));
  assert.equal(after.merged, true);
  assert.deepEqual(after.files, [{ status: 'A', path: 'feature.txt' }]);
  assert.match(after.diff, /\+hello/);
});

test('discard removes the branch and worktree and leaves the project untouched', async () => {
  const { repo, g } = makeRepo();
  const { id } = await json(await call('POST', '/api/runs', { task: 't', repo }));
  const v = await waitRun(id, (x) => x.run.status === 'done');
  assert.equal((await call('POST', `/api/runs/${id}/discard`, {})).status, 200);
  assert.equal((await call('GET', `/api/runs/${id}/diff`)).status, 410, 'a discarded run has nothing to show');
  assert.equal(g('branch', '--list', 'tandemrun/*').trim(), '');
  assert.equal(existsSync(v.run.worktree), false);
  assert.equal(existsSync(join(repo, 'feature.txt')), false);
});

test('approve mode: run waits for the browser; declining cancels cleanly', async () => {
  await call('PUT', '/api/config', { autonomy: 'approve' });
  try {
    const { repo } = makeRepo();
    const { id } = await json(await call('POST', '/api/runs', { task: 't', repo }));
    const v = await waitRun(id, (x) => x.awaitingApproval);
    assert.equal(v.plan.steps.length, 2);
    assert.equal(v.steps.length, 0, 'nothing ran yet');
    assert.equal((await call('POST', `/api/runs/${id}/approve`, { approve: false })).status, 200);
    const done = await waitRun(id, (x) => x.run.status === 'cancelled');
    assert.equal(done.run.ok, 0);
    assert.equal((await call('POST', `/api/runs/${id}/approve`, { approve: true })).status, 409);
  } finally { await call('PUT', '/api/config', { autonomy: 'unattended' }); }
});

test('stop button: cancel kills the running agent, keeps the branch, marks cancelled', async () => {
  const prev = agy; agy = () => ({ hang: true });
  try {
    const { repo, g } = makeRepo();
    const { id } = await json(await call('POST', '/api/runs', { task: 't', repo }));
    await waitRun(id, (x) => x.steps.some((s: any) => s.status === 'running'));
    assert.equal((await json(await call('GET', `/api/runs/${id}`))).controllable, true);
    assert.equal((await call('POST', `/api/runs/${id}/cancel`, {})).status, 200);
    const v = await waitRun(id, (x) => x.run.status === 'cancelled');
    assert.match(v.run.reason, /stopped by user/);
    assert.match(g('branch', '--list', 'tandemrun/*'), /tandemrun\//);
    assert.equal((await call('POST', `/api/runs/${id}/cancel`, {})).status, 409);
  } finally { agy = prev; }
});

test('state: agents with slots and pool health; pool reset endpoint', async () => {
  const s = await json(await call('GET', '/api/state'));
  assert.deepEqual(s.agents.map((a: any) => a.agent).sort(), ['agy', 'claude', 'codex']);
  assert.equal(s.agents.find((a: any) => a.agent === 'agy').slots[0].id, 'agy:1');
  assert.equal((await call('POST', '/api/pool/reset', {})).status, 200);
});

test('merge: an untracked file that collides with the incoming change is refused safely', async () => {
  const { repo } = makeRepo();
  const { id } = await json(await call('POST', '/api/runs', { task: 't', repo }));
  await waitRun(id, (x) => x.run.status === 'done');
  writeFileSync(join(repo, 'feature.txt'), 'precious user content');
  const r = await call('POST', `/api/runs/${id}/merge`, {});
  assert.equal(r.status, 409);
  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'precious user content', 'user file survives');
  assert.equal((await json(await call('GET', `/api/runs/${id}`))).run.status, 'done', 'run is still mergeable later');
});

test('settings via API: model/effort/instructions/strengths validate and persist; injection rejected', async () => {
  const ok = await call('PUT', '/api/config', { agents: { claude: { model: 'opus', effort: 'high' } }, instructions: { global: 'Use TS.' }, strengths: { agy: 'fast' }, useCalibration: false });
  assert.equal(ok.status, 200);
  const c = await json(ok);
  assert.deepEqual(c.agents.claude, { model: 'opus', effort: 'high' });
  assert.equal(c.instructions.global, 'Use TS.');
  for (const bad of [{ agents: { claude: { model: '--dangerously-skip-permissions' } } }, { agents: { codex: { effort: 'max' } } }, { instructions: { global: 'x'.repeat(4001) } }])
    assert.equal((await call('PUT', '/api/config', bad)).status, 422);
  await call('PUT', '/api/config', { agents: { claude: { model: '', effort: '' } }, instructions: { global: '' }, useCalibration: true });
});

test('presets: list, apply (keeps models), reflected in state', async () => {
  await call('PUT', '/api/config', { agents: { claude: { model: 'opus' } } });
  const list = await json(await call('GET', '/api/presets'));
  assert.deepEqual(list.map((p: any) => p.name), ['fast', 'balanced', 'thorough']);
  const cfg = await json(await call('POST', '/api/presets/apply', { name: 'thorough' }));
  assert.equal(cfg.agents.claude.effort, 'high');
  assert.equal(cfg.agents.claude.model, 'opus');
  assert.equal((await json(await call('GET', '/api/state'))).preset, 'thorough');
  assert.equal((await call('POST', '/api/presets/apply', { name: 'bogus' })).status, 422);
  await call('POST', '/api/presets/apply', { name: 'balanced' });
  await call('PUT', '/api/config', { agents: { claude: { model: '' } } });
});

test('models endpoint: lists per agent plus the effort scales', async () => {
  const m = await json(await call('GET', '/api/models'));
  assert.equal(m.agy[0].id, 'gemini-x');
  assert.deepEqual(m.efforts.codex, ['low', 'high'], 'efforts come from each agent\'s own declaration');
});

test('calibration via API: start -> progress -> scores; double start refused; stop works', async () => {
  const start = await call('POST', '/api/calibration/start', { mode: 'quick', agents: ['claude'] });
  assert.equal(start.status, 202);
  assert.equal((await call('POST', '/api/calibration/start', { mode: 'quick' })).status, 409, 'only one at a time');
  const state = await waitFor(async () => { const v = await json(await call('GET', '/api/calibration')); return v.job && !v.job.running ? v : false; });
  assert.equal(state.job.progress.done, 4);
  assert.equal(state.scores.claude.skills.code.score, 1);
  assert.equal(state.scores.claude.skills.review.score, 1);
  assert.ok(state.tasks.length >= 7 && state.skills.includes('bugfix'));
  assert.equal(state.details.claude.length, 4);
  assert.equal((await call('POST', '/api/calibration/cancel', {})).status, 409, 'nothing running');
});

test('calibration via API: cancel kills it quickly', async () => {
  const prev = agy; agy = () => ({ hang: true });
  try {
    await call('POST', '/api/calibration/start', { mode: 'quick', agents: ['agy'] });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await call('POST', '/api/calibration/cancel', {})).status, 200);
    const v = await waitFor(async () => { const x = await json(await call('GET', '/api/calibration')); return x.job && !x.job.running ? x : false; }, 8000);
    assert.equal(v.job.progress.cancelled, true);
  } finally { agy = prev; }
});

test('doctor: structured checks with fixes; ping reports per agent', async () => {
  const d1 = await json(await call('GET', '/api/doctor'));
  assert.equal(typeof d1.ready, 'boolean');
  assert.ok(d1.checks.some((c: any) => c.id === 'node') && d1.checks.some((c: any) => c.id === 'git'));
  const ping = await json(await call('POST', '/api/doctor/ping', { agent: 'claude' }));
  assert.equal(ping.results.length, 1);
  assert.equal(ping.results[0].agent, 'claude');
});

test('repo info: project .tandemrun.json is surfaced (test source, warnings) and its test command is what the run uses', async () => {
  const { repo, g } = makeRepo();
  writeFileSync(join(repo, '.tandemrun.json'), JSON.stringify({ test: 'test -f feature.txt', rules: 'Be careful.', autonomy: 'unattended' }));
  g('add', '-A'); g('commit', '-q', '-m', 'add tandemrun config');
  const info = await json(await call('GET', `/api/repo?path=${encodeURIComponent(repo)}`));
  assert.equal(info.testCmd, 'test -f feature.txt');
  assert.equal(info.testSource, 'project');
  assert.equal(info.project.file, '.tandemrun.json');
  assert.ok(info.project.warnings.some((w: string) => w.includes('"autonomy"')), 'a repo cannot change autonomy');
  const { id } = await json(await call('POST', '/api/runs', { task: 't', repo }));
  const v = await waitRun(id, (x) => x.run.status === 'done');
  assert.equal(v.run.testCmd, 'test -f feature.txt');
  assert.equal(v.verify.cmd, 'test -f feature.txt');
  // typing a command in the UI still wins over the project file
  const { id: id2 } = await json(await call('POST', '/api/runs', { task: 't', repo, testCmd: 'true' }));
  assert.equal((await waitRun(id2, (x) => x.run.status === 'done')).run.testCmd, 'true');
});

test('custom agents: a JSON agent file shows up in state, can be configured, and reload picks up changes', async () => {
  const { mkdirSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'fhome-plug-'));
  const prev = process.env.TANDEMRUN_HOME; process.env.TANDEMRUN_HOME = home;
  mkdirSync(join(home, 'agents'));
  writeFileSync(join(home, 'agents', 'tinybot.json'), JSON.stringify({ id: 'tinybot', label: 'TinyBot', detect: 'node', command: ['node', 'x.js', '{prompt}'], read: null, write: [], efforts: ['fast', 'deep'] }));
  writeFileSync(join(home, 'agents', 'oops.json'), '{ broken');
  const d2 = await startDaemon({ port: 0, uiOrigins: [UI], store: new Store(':memory:'), engine: { slots: { claude: [slot('claude:1')], tinybot: [slot('tinybot:1')] } } });
  try {
    const c2 = (m: string, p: string, b?: unknown) => fetch(`http://127.0.0.1:${d2.port}${p}`, { method: m, headers: { 'content-type': 'application/json', origin: UI }, body: b === undefined ? undefined : JSON.stringify(b) });
    const st = await (await c2('GET', '/api/state')).json() as any;
    const tb = st.agents.find((a: any) => a.agent === 'tinybot');
    assert.deepEqual([tb.custom, tb.canRead, tb.installed, tb.label], [true, false, true, 'TinyBot']);
    assert.deepEqual(tb.efforts, ['fast', 'deep']);
    assert.equal(st.config.agents.tinybot.effort, '', 'defaults filled for the custom agent');
    assert.ok(st.agentErrors.some((e: any) => e.file === 'oops.json'));
    assert.equal((await c2('PUT', '/api/config', { agents: { tinybot: { effort: 'deep' } }, roles: { build: 'tinybot' } })).status, 200);
    assert.equal((await c2('PUT', '/api/config', { agents: { tinybot: { effort: 'high' } } })).status, 422, 'effort must be one the plugin declares');
    assert.equal((await c2('PUT', '/api/config', { agents: { nope: { model: 'x' } } })).status, 422);
    // add a second agent file, reload
    writeFileSync(join(home, 'agents', 'other.json'), JSON.stringify({ id: 'other', detect: 'node', command: ['node', '{prompt}'], read: [], write: [] }));
    assert.equal(((await (await c2('GET', '/api/state')).json()) as any).agents.some((a: any) => a.agent === 'other'), false);
    await c2('POST', '/api/agents/reload', {});
    // (slots are injected by the test seam, so the new agent is listed but not installed)
    assert.equal(((await (await c2('GET', '/api/state')).json()) as any).agents.find((a: any) => a.agent === 'other').installed, false);
  } finally { await d2.close(); process.env.TANDEMRUN_HOME = prev; }
});

test('trust: agents only work in folders you trust; trusting a folder covers the folders inside it', async () => {
  const { repo } = makeRepo();
  await call('PUT', '/api/config', { requireTrust: true });
  try {
    assert.equal((await json(await call('GET', `/api/repo?path=${encodeURIComponent(repo)}`))).trusted, false);
    const refused = await call('POST', '/api/runs', { task: 'x', repo });
    assert.equal(refused.status, 403);
    assert.equal((await json(refused)).code, 'untrusted');
    assert.equal((await call('POST', '/api/trust', { repo })).status, 200);
    assert.equal((await json(await call('GET', `/api/repo?path=${encodeURIComponent(repo)}`))).trusted, true);
    const ok = await call('POST', '/api/runs', { task: 'x', repo });
    assert.equal(ok.status, 201);
    await waitRun((await json(ok)).id, (v) => v.run.status !== 'running');
  } finally { await call('PUT', '/api/config', { requireTrust: false }); }
});

test('verbosity: only the four levels are accepted, and the choice is saved', async () => {
  assert.equal((await call('PUT', '/api/config', { verbosity: 'loud' })).status, 422);
  assert.equal((await call('PUT', '/api/config', { verbosity: 'full' })).status, 200);
  assert.equal((await json(await call('GET', '/api/state'))).config.verbosity, 'full');
  assert.equal((await call('PUT', '/api/config', { verbosity: 'detailed' })).status, 200);
});

test('theme: the setting is validated and saved, and the Omarchy colours (if any) are offered', async () => {
  assert.equal((await call('PUT', '/api/config', { theme: 'not-a-theme' })).status, 422);
  assert.equal((await call('PUT', '/api/config', { theme: '#12ab9f' })).status, 200);
  assert.equal((await json(await call('GET', '/api/theme'))).theme, '#12ab9f');
  assert.equal((await call('PUT', '/api/config', { theme: 'ocean' })).status, 200);
  const t = await json(await call('GET', '/api/theme'));
  assert.equal(t.theme, 'ocean'); assert.ok('system' in t);
});

test('/api/state keeps saved config.head and reports effectiveHead when configured head is not installed', async () => {
  const prevHome = process.env.TANDEMRUN_HOME;
  process.env.TANDEMRUN_HOME = mkdtempSync(join(tmpdir(), 'fhome-eff-'));
  const d3 = await startDaemon({ port: 0, uiOrigins: [UI], store: new Store(':memory:'), engine: { slots: { agy: [slot('agy:1')] } } });
  try {
    const st = await (await fetch(`http://127.0.0.1:${d3.port}/api/state`, { headers: { origin: UI } })).json() as any;
    assert.equal(st.config.head, 'claude');
    assert.equal(st.effectiveHead, 'agy');
  } finally {
    await d3.close();
    if (prevHome === undefined) delete process.env.TANDEMRUN_HOME; else process.env.TANDEMRUN_HOME = prevHome;
  }
});
