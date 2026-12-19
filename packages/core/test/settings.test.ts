import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, PRESETS, agy, bestAgent, claude, codex, effectiveHead, fallbackPlan, loadConfig, matchingPreset, measuredLine, planPrompt, presetPatch, validateConfigPatch, type TandemrunConfig } from '../src/index.ts';

const cur = (): TandemrunConfig => structuredClone(DEFAULTS);
const slot = { id: 'x', label: 'x', prefix: ['x'] };
const o = (extra: object) => ({ prompt: 'p', cwd: '/w', mode: 'read' as const, timeoutMs: 1000, ...extra });

test('config validation: model, effort, strengths, instructions, useCalibration', () => {
  const v = validateConfigPatch({ agents: { claude: { model: 'opus', effort: 'high' }, codex: { effort: 'medium' } }, strengths: { agy: ' fast coder ' },
    instructions: { global: 'Use TypeScript.', byAgent: { agy: 'No new deps.' } }, useCalibration: false }, cur());
  assert.ok(v.ok);
  if (!v.ok) return;
  assert.deepEqual(v.value.agents!.claude, { model: 'opus', effort: 'high' });
  assert.equal(v.value.agents!.codex!.effort, 'medium');
  assert.equal(v.value.agents!.agy!.model, '', 'untouched agents keep their settings');
  assert.equal(v.value.strengths!.agy, 'fast coder');
  assert.equal(v.value.instructions!.byAgent.agy, 'No new deps.');
  assert.equal(v.value.instructions!.byAgent.claude, '');
  assert.equal(v.value.useCalibration, false);
});

test('config validation rejects flag injection, bad efforts, unknown agents, oversize text', () => {
  const bad = (p: object) => validateConfigPatch(p, cur());
  for (const model of ['--dangerously-skip-permissions', '-m evil', 'a b', 'x;rm -rf /', '$(id)', 'a'.repeat(200)])
    assert.equal(bad({ agents: { claude: { model } } }).ok, false, `model ${model}`);
  assert.equal(bad({ agents: { codex: { effort: 'max' } } }).ok, false, 'codex has no "max"');
  assert.equal(bad({ agents: { agy: { effort: 'none' } } }).ok, true, 'agy accepts "none"');
  assert.equal(bad({ agents: { gpt: { model: 'x' } } }).ok, false);
  assert.equal(bad({ instructions: { global: 'x'.repeat(4001) } }).ok, false);
  assert.equal(bad({ strengths: { claude: 'x'.repeat(601) } }).ok, false);
  assert.equal(bad({ useCalibration: 'yes' }).ok, false);
});

test('adapters pass model and effort as separate args; unsafe values are dropped, never turned into flags', () => {
  const a = claude.build(slot, o({ model: 'opus', effort: 'high' })).args;
  assert.deepEqual(a.slice(a.indexOf('--model'), a.indexOf('--model') + 2), ['--model', 'opus']);
  assert.deepEqual(a.slice(a.indexOf('--effort'), a.indexOf('--effort') + 2), ['--effort', 'high']);
  const g = agy.build(slot, o({ model: 'gemini-4-hydrogen-high', effort: 'low' })).args;
  assert.ok(g.includes('--model') && g.includes('gemini-4-hydrogen-high') && g.includes('--effort'));
  const c = codex.build(slot, o({ model: 'gpt-x', effort: 'high' })).args;
  assert.ok(c.includes('--model') && c.includes('gpt-x'));
  assert.equal(c[c.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  for (const ad of [claude, agy, codex]) {
    const evil = ad.build(slot, o({ model: '--dangerously-skip-permissions', effort: '--x' })).args;
    assert.ok(!evil.some((x) => /dangerously|--x/.test(x)), `${ad.id} dropped unsafe values`);
  }
  assert.ok(!claude.build(slot, o({})).args.includes('--model'), 'no model flag when unset');
});

test('presets: patch keeps models, sets effort+limits; matchingPreset recognises and detects customisation', () => {
  const c = cur(); c.agents.claude!.model = 'opus';
  const patch = presetPatch('thorough', c);
  assert.equal(patch.agents!.claude!.model, 'opus');
  assert.equal(patch.agents!.agy!.effort, 'high');
  assert.equal(patch.maxRounds, PRESETS.thorough!.limits.maxRounds);
  const applied = { ...c, ...patch } as TandemrunConfig;
  assert.equal(matchingPreset(applied), 'thorough');
  assert.equal(matchingPreset({ ...applied, maxRounds: 1 }), null, 'customised');
  assert.equal(matchingPreset(cur()), 'balanced');
  assert.throws(() => presetPatch('nope', c));
});

test('loadConfig: an old config file without the new keys still loads with defaults', () => {
  process.env.TANDEMRUN_HOME = mkdtempSync(join(tmpdir(), 'fcfg-'));
  const c = loadConfig();
  assert.deepEqual(c.agents.claude, { model: '', effort: '' });
  assert.equal(c.useCalibration, true);
});

const scores = (claudeReview: number, agyCode: number, codexResearch: number) => ({
  claude: { at: 1, model: '', effort: '', stale: false, errors: 0, skills: { review: { score: claudeReview, n: 2, avgMs: 9000, samples: 1 }, research: { score: 0.6, n: 2, avgMs: 9000, samples: 1 } } },
  agy: { at: 1, model: '', effort: '', stale: false, errors: 0, skills: { code: { score: agyCode, n: 1, avgMs: 30000, samples: 1 }, bugfix: { score: agyCode, n: 1, avgMs: 30000, samples: 1 }, review: { score: 0.2, n: 1, avgMs: 1, samples: 1 } } },
  codex: { at: 1, model: '', effort: '', stale: false, errors: 0, skills: { research: { score: codexResearch, n: 2, avgMs: 20000, samples: 1 }, code: { score: 0.1, n: 1, avgMs: 1, samples: 1 } } },
});

test('bestAgent / fallbackPlan follow measured scores when two or more agents were measured', () => {
  const c = cur(); const avail: ('claude' | 'agy' | 'codex')[] = ['claude', 'agy', 'codex'];
  // codex measured best at research, agy best at code, claude best at review
  const s = scores(0.9, 0.95, 0.9);
  assert.equal(bestAgent('research', c, avail, s), 'codex');
  assert.equal(bestAgent('build', c, avail, s), 'agy');
  assert.equal(bestAgent('review', c, avail, s), 'claude');
  // reality differs from the stereotype: claude codes better than agy here
  const s2 = { ...scores(0.9, 0.3, 0.9), claude: { ...scores(0.9, 0.3, 0.9).claude, skills: { code: { score: 0.99, n: 1, avgMs: 1, samples: 1 }, review: { score: 0.9, n: 1, avgMs: 1, samples: 1 } } } };
  assert.equal(bestAgent('build', c, avail, s2), 'claude');
  const plan = fallbackPlan('t', c, avail, s2);
  assert.equal(plan.steps[1]!.agent, 'claude');
  // switched off / too little data -> configured roles
  assert.equal(bestAgent('build', { ...c, useCalibration: false }, avail, s2), 'agy');
  assert.equal(bestAgent('build', c, avail, { agy: s2.agy }), 'agy');
  assert.equal(bestAgent('build', c, avail, undefined), 'agy');
});

test('planPrompt tells the head the measured numbers and the user\'s house rules', () => {
  const c = cur(); c.instructions.global = 'Always write tests.'; c.instructions.head = 'Prefer small steps.';
  const p = planPrompt('do x', c, ['claude', 'agy', 'codex'], 'a.js', scores(0.9, 0.95, 0.9));
  assert.match(p, /measured here: .*code 95%/);
  assert.match(p, /Always write tests\./);
  assert.match(p, /Prefer small steps\./);
  assert.match(p, /prefer the agent that scored higher/);
  const off = planPrompt('do x', { ...c, useCalibration: false }, ['claude', 'agy'], 'a.js', scores(0.9, 0.95, 0.9));
  assert.ok(!/measured here/.test(off));
  assert.match(measuredLine('agy', { agy: { ...scores(1, 1, 1).agy, stale: true } }), /different model\/effort/);
  assert.equal(measuredLine('agy', {}), '');
});

test('autoMerge: accepts never | new | always and rejects anything else; the default is "new"', () => {
  assert.equal(DEFAULTS.autoMerge, 'new');
  for (const v of ['never', 'new', 'always']) assert.deepEqual(validateConfigPatch({ autoMerge: v }, cur()), { ok: true, value: { autoMerge: v } });
  const r = validateConfigPatch({ autoMerge: 'sometimes' }, cur()) as { ok: boolean; error?: string };
  assert.equal(r.ok, false); assert.match(String(r.error), /autoMerge must be/);
});

test('effectiveHead: uses configured head when installed and readable, otherwise picks first readable installed agent', () => {
  assert.equal(effectiveHead('claude', ['claude', 'agy', 'codex']), 'claude');
  assert.equal(effectiveHead('claude', ['codex', 'agy']), 'codex');
  assert.equal(effectiveHead('claude', ['agy']), 'agy');
  assert.equal(effectiveHead('claude', ['editonly', 'agy'], (id) => id !== 'editonly'), 'agy');
  assert.equal(effectiveHead('claude', []), 'claude');
});
