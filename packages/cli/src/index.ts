#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { startDaemon } from '@tandemrun/daemon';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startShell } from './shell.ts';
import { changeLines, resultLines, sayLines, shows, textBlock, thoughtLines } from './feed.ts';
import { agentc, agentHex, box, c, clip, frameNo, hints, out, paintWith, sessionHints, setTheme, spin, spinner, tilde } from './ui.ts';

import { parseArgs } from 'node:util';
import {
  loadRegistry, detectAll, effectiveHead, mergeRun, loadConfig, pingAgents, runDoctor, resolveRunSettings, pluginDir, parseAgentSpec, findSpecFile, withAgents, detectTestCmd, repoStatus,
  renderLaunchdPlist, renderSystemdUnit, serviceCommands, serviceFile, runTask, runCalibration, setConfig, configDir, Store, SlotPool,
  isTrusted, trustFolder, isValidTheme, isVerbosity, VERBOSITY, VERBOSITY_INFO, type Verbosity, THEME_NAMES, PRESETS, matchingPreset, presetPatch, validateConfigPatch, benchmarksFor, EFFORTS, SKILLS,
  type AgentId, type CalibrationProgress, type TandemrunConfig, type RunEvent, type Slot, type UiMode,
} from '@tandemrun/core';

const AGENTS: AgentId[] = ['claude', 'agy', 'codex'];

/** One place for Ctrl-C / SIGTERM: run registered cleanups, then exit. (Agents are also killed by core on exit.) */
const cleanups: (() => void | Promise<void>)[] = [];
let shuttingDown = false;
async function shutdown(code: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const fn of cleanups) { try { await fn(); } catch { /* keep going */ } }
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { console.error(c.dim('\ninterrupted — stopping')); void shutdown(130); });

const HELP = `${c.b('tandemrun')} — one head agent coordinating Claude Code, AGY and Codex

  tandemrun                       start in your chosen interface (cli: an interactive session; web: the browser)
  tandemrun shell                 the interactive session, whatever your chosen interface
  tandemrun web [--no-open]       start the browser interface
  tandemrun run "<task>"          plan with the head agent and run   [--test "<cmd>"] [--repo <dir>]
  tandemrun agents                show detected agents and AGY account slots
  tandemrun pool [reset [slot]]   slot health: cooldowns, usage; reset clears them
  tandemrun runs                  recent runs
  tandemrun show <run-id>         steps and timeline of a run
  tandemrun merge <run-id>        put a finished run's work into your project
  tandemrun ping [--all]          send a tiny test prompt to each agent (--all: every slot)
  tandemrun ui [cli|web]          show or switch the interface (can switch any time)
  tandemrun theme [name]          colours: tandem ember ocean violet forest mono terminal system omarchy #rrggbb
  tandemrun verbosity [level]     how much of the agents' work is shown: quiet normal detailed full
  tandemrun trust [folder]        let agents work in this folder (asked the first time)
  tandemrun calibrate [--full] [--agent <id>]   measure each agent on small benchmark tasks (uses some quota)
  tandemrun scores                show the measured scores
  tandemrun presets               list presets  |  tandemrun preset <fast|balanced|thorough>  apply one
  tandemrun config                show settings
  tandemrun config <key> <value>  set one. Keys:
      head | research | build | review | autonomy | automerge (never|new|always) | verbosity (quiet|normal|detailed|full) | design (on|off) | timeout | parallel | rounds | stall | calibration (on/off)
      model.<agent> | effort.<agent> | rules.global | rules.head | rules.<agent> | strength.<agent>
      (use "" to clear, e.g. tandemrun config model.claude "")

  tandemrun doctor                check your setup and tell me what to fix
  tandemrun init                  create a .tandemrun.json for this project (tests, rules)
  tandemrun agent list|new|check|remove   manage custom agents (JSON files in ~/.config/tandemrun/agents)
  tandemrun service install|uninstall|status|print   keep Tandemrun running in the background
  tandemrun --version

Tests are auto-detected (npm test, pytest, go test, cargo test, make test); pass --test "<cmd>" to override or --test "" for none.
Flags: --ui cli|web  override the interface for this run only`;

async function slotsByAgent(): Promise<Partial<Record<AgentId, Slot[]>>> {
  const out: Partial<Record<AgentId, Slot[]>> = {};
  for (const d of await detectAll()) out[d.agent] = d.slots;
  return out;
}

async function cmdAgents() {
  const cfg = loadConfig();
  const reg = loadRegistry();
  const det = await detectAll(reg.adapters);
  const head = effectiveHead(cfg.head, det.filter((d) => d.slots.length).map((d) => d.agent), (id) => Boolean(reg.adapters[id]?.meta.canRead));
  for (const d of det) {
    const role = [d.agent === head ? 'HEAD' : '', ...Object.entries(cfg.roles).filter(([, a]) => a === d.agent).map(([r]) => r)].filter(Boolean).join(', ');
    console.log(`${d.slots.length ? c.ok('●') : c.bad('○')} ${c.b(d.agent)}  ${c.dim(role)}`);
    if (!d.slots.length) console.log(c.dim('    not installed'));
    for (const s of d.slots) console.log(`    ${s.id.padEnd(8)} ${c.dim(s.label)}`);
  }
}

async function cmdPing(all: boolean) {
  const reg = loadRegistry();
  const slots = await slotsByAgent();
  for (const id of reg.ids()) if (!(slots[id]?.length)) console.log(`${c.bad('✘')} ${id}: not installed`);
  for (const r of await pingAgents(reg, slots, { all })) console.log(`${r.ok ? c.ok('✔') : c.bad('✘')} ${r.slot.padEnd(8)} ${(r.ms / 1000).toFixed(1)}s  ${r.ok ? c.dim(r.detail) : c.bad(r.detail)}`);
}

const fmtS = (ms: number) => (ms / 1000).toFixed(1) + 's';
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
/** Live "lanes": one track per agent. The filled part is finished steps; a glow runs along the rest while it works. */
interface Lane { total: number; done: number; active: Map<string, { label: string; t0: number }> }
const lanes = new Map<string, Lane>();
let headNote = '';
const agentOf = (slot: string) => slot.split(':')[0]!;
function lanesView(): string[] {
  const rows: string[] = [];
  if (headNote) rows.push(`  ${spinner()} ${headNote}`);
  const f = frameNo(); const W = 26;
  for (const [agent, L] of lanes) {
    const working = L.active.size > 0;
    const col = paintWith(agentHex(agent));
    const filled = L.total ? Math.round((L.done / L.total) * W) : 0;
    const rest = Math.max(1, W - filled); const pos = filled + (Math.floor(f / 1.4) % rest);
    let track = '';
    for (let i = 0; i < W; i++) {
      if (i < filled) track += col('━');
      else if (working && i === pos) track += col('●');
      else if (working && Math.abs(i - pos) === 1) track += col('╸');
      else track += c.dim('·');
    }
    const [id, a] = [...L.active.entries()].pop() ?? ['', undefined];
    const what = a ? `${c.dim(id)} ${a.label || 'working'} ${c.dim(Math.round((Date.now() - a.t0) / 1000) + 's' + (L.active.size > 1 ? ` +${L.active.size - 1}` : ''))}` : L.done >= L.total && L.total ? c.ok('done') : c.dim('waiting');
    rows.push(`  ${agentc(agent.padEnd(7))} ${track} ${c.dim(`${L.done}/${L.total}`)}  ${what}`);
  }
  return rows;
}

/** How much of the run is printed (set from the settings at the start of each run). */
let verbosity: Verbosity = 'detailed';
/** What each step has already said in full, so its final answer is not printed a second time. */
const said = new Map<string, string>();
const squash = (t: string) => t.replace(/\s+/g, '');
const emitLines = (lines: string[]) => { for (const l of lines) out(l); };

function render(e: RunEvent): void {
  switch (e.kind) {
    case 'run_started': lanes.clear(); said.clear(); headNote = ''; out(c.dim(`run ${e.runId} · branch ${e.branch}`)); break;
    case 'setup': out(`${e.ok ? c.ok('✔') : c.bad('✘')} dependencies ${e.ok ? 'installed' : 'failed to install (continuing)'} ${c.dim('(' + e.cmd + ')')}`); break;
    case 'planning': headNote = `${c.b('head')} ${agentc(e.head)} is planning the work…`; spin.set(lanesView); break;
    case 'plan':
      headNote = ''; lanes.clear();
      for (const st of e.steps) { const l = lanes.get(st.agent) ?? { total: 0, done: 0, active: new Map() }; l.total++; lanes.set(st.agent, l); }
      spin.stop();
      out(`\n${c.accent('◆')} ${c.b('Plan')} ${c.dim(`${e.steps.length} step${e.steps.length === 1 ? '' : 's'}`)}${e.source === 'fallback' ? c.bad('  fallback: the head gave no valid plan') : ''}${e.note ? c.dim('  ' + oneLine(e.note)) : ''}`);
      for (const s of e.steps) {
        const head = `  ${c.dim(s.id.padEnd(3))} ${agentc(s.agent.padEnd(7))} ${s.mode === 'write' ? c.warn('edit') : c.dim('read')}  `;
        if (shows(verbosity, 'detailed')) { out(head + c.dim(s.needs.length ? 'after ' + s.needs.join(', ') : 'starts right away')); emitLines(textBlock(s.goal, 8, 12)); }
        else out(head + clip(oneLine(s.goal), 70) + (s.needs.length ? c.dim('  after ' + s.needs.join(', ')) : ''));
      }
      if (shows(verbosity, 'detailed') && e.note) { out(c.dim('  head’s note:')); emitLines(textBlock(e.note, 4, 8)); }
      out();
      break;
    case 'awaiting_approval': spin.stop(); break;
    case 'cancelled': spin.stop(); out(c.bad(`cancelled: ${e.reason}`)); break;
    case 'step_waiting': out(c.dim(`  ${e.id} is waiting for a free ${e.agent} account…`)); break;
    case 'step_started': {
      const l = lanes.get(agentOf(e.slot)) ?? { total: 1, done: 0, active: new Map() }; lanes.set(agentOf(e.slot), l); l.active.set(e.id, { label: '', t0: Date.now() });
      out(`${c.accent('▸')} ${c.dim(e.id)} ${agentc(e.slot)}${e.mode === 'write' ? c.dim('  editing in an isolated worktree') : ''}`);
      spin.set(lanesView); break;
    }
    case 'step_failover': out(c.warn(`  ${e.id}: ${e.from} ${e.reason}, trying the next account…`)); break;
    case 'step_activity': { const a = lanes.get(agentOf(e.agent))?.active.get(e.id); if (a) a.label = e.label; if (shows(verbosity, 'normal')) out(c.dim(`    ┊ ${e.label}`)); break; }
    case 'step_say': break; // the latest words, for the browser's live view; the terminal prints each whole message below
    case 'step_message': if (shows(verbosity, 'detailed')) { said.set(e.id, (said.get(e.id) ?? '') + squash(e.text)); emitLines(sayLines(e.agent, e.text)); } break;
    case 'step_detail':
      if (!shows(verbosity, 'full')) break;
      emitLines(e.detail === 'change' ? changeLines(e.text) : e.detail === 'thought' ? thoughtLines(e.text) : resultLines(e.text, e.ok));
      break;
    case 'step_heartbeat': if (e.idleSec > 60) out(c.warn(`  ${e.id} (${e.agent}) has been quiet for ${e.idleSec}s`)); break;
    case 'step_finished': {
      let who = e.id;
      for (const [agent, l] of lanes) if (l.active.delete(e.id)) { l.done++; who = agent; }
      out(`${e.ok ? c.ok('✔') : c.bad('✘')} ${c.dim(e.id)} ${agentc(who)} ${e.ok ? 'done' : e.status} ${c.dim(fmtS(e.durationMs))}${e.ok || shows(verbosity, 'detailed') ? '' : c.dim('  ' + clip(plain(e.summary.split('\n')[0]!), 90))}`);
      if (shows(verbosity, 'detailed') && e.summary.trim() && e.status !== 'skipped' && !(said.get(e.id) ?? '').includes(squash(e.summary).slice(0, 400))) emitLines(textBlock(e.summary, 6, 24));
      break;
    }
    case 'verify': out(`${e.ok ? c.ok('✔') : c.bad('✘')} tests ${e.ok ? 'passed' : c.bad('failed')} ${c.dim('(' + e.cmd + ')')}`); if (e.output && (!e.ok ? shows(verbosity, 'normal') : shows(verbosity, 'full'))) emitLines(resultLines(e.output, e.ok, e.ok ? 12 : 24)); break;
    case 'deciding': headNote = `${c.b('head')} is deciding what to do next…`; spin.set(lanesView); break;
    case 'decision': headNote = ''; spin.stop(); out(`${c.accent('◆')} ${c.b('Head')} ${c.dim('→')} ${e.action}${e.by === 'kernel' ? c.dim(' (clean run)') : ''}${shows(verbosity, 'detailed') ? '' : ' ' + c.dim('· ' + clip(oneLine(e.reason), 110))}`); if (shows(verbosity, 'detailed')) emitLines(textBlock(e.reason, 4, 10)); break;
    case 'merged': out(`${c.ok('✔')} merged into your project ${c.dim('(' + e.into + ')')}`); break;
    case 'merge_skipped': out(c.dim(`  not merged automatically: ${e.reason}`)); break;
    case 'run_finished': spin.stop(); break;
  }
}

async function confirm(plan: { steps: unknown[] }): Promise<boolean> {
  if (!process.stdin.isTTY) { console.log(c.bad('autonomy is "approve" but there is no terminal to ask; declining.')); return false; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  spin.stop();
  const a = (await rl.question(`\nRun this plan (${plan.steps.length} steps)? [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === 'y' || a === 'yes';
}

/** Terminal-friendly text: markdown links become their label. */
const plain = (t: string) => t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '');

export interface RunExtras { signal?: AbortSignal | undefined; approve?: ((plan: { steps: unknown[] }) => Promise<boolean>) | undefined; fromBranch?: string | undefined; context?: string | undefined }

/** Plans and runs one task in-process and prints the live feed. Returns null when it could not start (the reason is printed). */
async function execRun(task: string, repo: string, test: string | undefined, x: RunExtras = {}) {
  const reg = loadRegistry();
  const slots = await slotsByAgent();
  if (!Object.values(slots).some((l) => l?.length)) { console.error(c.bad('No agents found. Run "tandemrun doctor".')); return null; }
  const st = repoStatus(repo);
  if (!st.isRepo || !st.hasCommit) { console.error(c.bad(`${repo} is not a git project with at least one commit. In the browser, "Set it up for me" fixes this; or run: git init && git add -A && git commit -m init`)); return null; }
  if (!isTrusted(st.root!)) {
    if (!process.stdin.isTTY) { console.error(c.bad(`${tilde(st.root!)} is not a folder you have trusted yet. Run: tandemrun trust ${st.root}`)); return null; }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const yes = /^y/i.test((await rl.question(`${c.warn('?')} Agents will read and edit files in ${c.b(tilde(st.root!))} (on a separate branch; nothing reaches your files until you merge). Trust this folder? ${c.dim('[y/N]')} `)).trim());
    rl.close();
    if (!yes) { console.error(c.dim('Not trusted, so nothing was run.')); return null; }
    trustFolder(st.root!);
  }
  const known = { ids: reg.ids(), efforts: reg.efforts() };
  const rs = resolveRunSettings(withAgents(loadConfig(), reg.adapters), st.root!, { testCmd: test, known });
  verbosity = isVerbosity(process.env.TANDEMRUN_VERBOSITY) ? process.env.TANDEMRUN_VERBOSITY : rs.cfg.verbosity;
  for (const w of rs.project.warnings) console.log(c.dim(`.tandemrun.json: ${w}`));
  const store = new Store();
  try {
    const src = { you: '', project: ' (from .tandemrun.json)', detected: ' (auto-detected)', none: '' }[rs.testSource];
    console.log(c.dim(`autonomy: ${rs.cfg.autonomy}; tests: ${rs.testCmd ?? 'none found'}${src}; agents work in an isolated git worktree, never on your checkout.\n`));
    const report = await runTask(rs.cfg, { task, repoDir: st.root!, testCmd: rs.testCmd, setupCmd: rs.setupCmd, fromBranch: x.fromBranch, context: x.context },
      { slots, store, adapters: reg.adapters, onEvent: render, approve: x.approve ?? confirm, signal: x.signal });
    spin.stop();
    const lines: string[] = [c.dim(plain(report.reason))];
    for (const s of report.steps) lines.push(`${s.status === 'done' ? c.ok('✔') : c.bad('✘')} ${c.dim(s.id.padEnd(3))} ${agentc((s.slot ?? s.agent).padEnd(8))} ${c.dim(s.mode === 'write' ? 'edit' : 'read')}  ${clip(plain(s.summary.split('\n')[0]!), 62)}`);
    lines.push('');
    lines.push(`${c.dim('files changed')}  ${report.changedFiles.join(', ') || c.dim('(none)')}`);
    if (report.merged) lines.push(`${c.ok('merged')} into ${report.merged.into}: the files are in ${c.b(tilde(st.root!))}`);
    else if (!report.cancelled) { lines.push(`${c.dim('branch       ')}  ${report.branch}`); lines.push(`${c.dim('keep it      ')}  tandemrun merge ${report.id}`); }
    lines.push(`${c.dim('details      ')}  tandemrun show ${report.id}`);
    console.log('\n' + box(lines.map(hints), { title: report.ok ? c.ok('✔ Ready for your review') : report.cancelled ? c.warn('■ Stopped') : c.bad('✘ Needs attention'), tone: report.ok ? c.ok : report.cancelled ? c.warn : c.bad, width: Math.min(100, process.stdout.columns ? process.stdout.columns - 2 : 100) }));
    return report;
  } finally { spin.stop(); store.close(); }
}

async function cmdRun(task: string, repo: string, test?: string) {
  const report = await execRun(task, repo, test);
  process.exit(!report ? 2 : report.ok ? 0 : 1);
}

function cmdRuns() {
  const store = new Store();
  const runs = store.listRuns(15);
  if (!runs.length) console.log('no runs yet');
  for (const r of runs) {
    const icon = r.status === 'done' || r.status === 'merged' ? c.ok('✔') : r.status === 'running' ? '…' : c.bad('✘');
    console.log(`${icon} ${r.id}  ${r.status.padEnd(11)} ${c.dim(new Date(r.startedAt).toLocaleString())}  ${r.task.slice(0, 60)}`);
  }
  store.close();
}

function cmdMerge(idArg?: string) {
  const store = new Store();
  const run = store.getRun(idArg ?? '');
  if (!run) { console.error(c.bad('run not found (see: tandemrun runs)')); process.exit(2); }
  if (run.status === 'merged') { console.log('Already merged.'); store.close(); return; }
  if (!['done', 'failed', 'cancelled', 'interrupted'].includes(run.status)) { console.error(c.bad(`This run is ${run.status}; wait until it has finished.`)); process.exit(2); }
  try {
    const { into, commit } = mergeRun(run);
    store.setRunStatus(run.id, 'merged');
    store.addEvent(run.id, 'merged', { kind: 'merged', into, auto: false, commit });
    console.log(`${c.ok('✔')} merged into ${c.b(into)}: the files are in ${c.b(run.repo)}`);
  } catch (e) {
    console.error(c.bad((e as Error).message)); store.close(); process.exit(1);
  }
  store.close();
}

function cmdShow(idArg?: string) {
  const store = new Store();
  const run = store.getRun(idArg ?? '');
  if (!run) { console.error(c.bad('run not found (see: tandemrun runs)')); process.exit(2); }
  console.log(`${c.b(run.id)}  ${run.status}  ${c.dim(run.branch)}\n${run.task}\n`);
  for (const s of store.listSteps(run.id)) console.log(`  ${s.id.padEnd(4)} ${(s.slot ?? s.agent).padEnd(8)} ${s.status.padEnd(8)} ${c.dim(s.summary.split('\n')[0]!.slice(0, 90))}`);
  console.log(c.dim('\ntimeline:'));
  const t0 = run.startedAt;
  for (const e of store.listEvents(run.id)) {
    if (e.kind === 'step_heartbeat' || e.kind === 'step_say') continue;
    const d = e.data;
    console.log(c.dim(`  +${((e.t - t0) / 1000).toFixed(1).padStart(6)}s `) + e.kind + c.dim(d.id ? ' ' + d.id : d.action ? ' ' + d.action : '') + (d.label ? c.dim(': ' + d.label) : ''));
  }
  store.close();
}

async function cmdPool(sub?: string, slotId?: string) {
  const store = new Store();
  const pool = new SlotPool(await slotsByAgent(), store);
  if (sub === 'reset') { pool.reset(slotId); console.log(slotId ? `reset ${slotId}` : 'reset all slots'); store.close(); return; }
  for (const { slot, state } of pool.status()) {
    const cool = state.cooldownUntil > Date.now();
    const why = !cool ? c.ok('ready') : state.reason === 'login' ? c.bad('needs login') : c.bad(`cooling ${Math.ceil((state.cooldownUntil - Date.now()) / 60000)}m (quota)`);
    console.log(`  ${slot.id.padEnd(9)} ${why.padEnd(cool ? 28 : 16)} ${c.dim(`used ${state.uses}×  ${slot.label}`)}`);
  }
  store.close();
}

async function cmdStart() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.log(HELP); return; }
  await startShell({ version: ownVersion(), execRun, switchToWeb: () => { setConfig({ ui: 'web' }); return cmdWeb(true); }, cleanups });
}

const API_PORT = 4317, WEB_PORT = 4318;
const up = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } };

async function cmdWeb(open: boolean) {
  const webDir = findWebDir();
  if (!webDir) { console.error(c.bad('The web interface is missing from this install. Reinstall Tandemrun (npm install -g tandemrun).')); process.exit(1); }
  const packaged = !existsSync(join(webDir, 'app')); // an installed package ships the prebuilt UI, not its sources
  const url = `http://localhost:${WEB_PORT}`;
  const alreadyApi = await up(`http://127.0.0.1:${API_PORT}/api/health`);
  const alreadyWeb = await up(`http://127.0.0.1:${WEB_PORT}/`);
  if (alreadyApi && alreadyWeb) { console.log(`Tandemrun is already running → ${c.b(url)}`); if (open) openBrowser(url); return; }
  if (alreadyApi || alreadyWeb) { console.error(c.bad(`Port ${alreadyApi ? API_PORT : WEB_PORT} is in use by something else. Stop it and try again.`)); process.exit(1); }

  const stale = packaged ? (existsSync(join(webDir, '.next', 'BUILD_ID')) ? 'fresh' : 'missing') : webBuildState(webDir);
  if (stale === 'missing' && packaged) { console.error(c.bad('The prebuilt interface is missing from this install. Reinstall Tandemrun.')); process.exit(1); }
  if (stale !== 'fresh') {
    console.log(c.b(stale === 'missing' ? 'First run:' : 'Update found:') + ' building the interface (about 30 seconds)…');
    const b = spawnSync('npm', ['run', 'build', '-w', '@tandemrun/web'], { cwd: resolve(webDir, '..', '..'), stdio: 'inherit' });
    if (b.status !== 0) { console.error(c.bad('Could not build the interface.')); process.exit(1); }
  }
  const daemon = await startDaemon({ port: API_PORT, defaultRepo: process.cwd(), uiOrigins: [`http://localhost:${WEB_PORT}`, `http://127.0.0.1:${WEB_PORT}`] });
  const nextBin = createRequire(join(webDir, 'package.json')).resolve('next/dist/bin/next');
  const web = spawn(process.execPath, [nextBin, 'start', '-p', String(WEB_PORT), '-H', '127.0.0.1'], { cwd: webDir, stdio: 'ignore' });
  cleanups.push(async () => {
    const n = daemon.active.size;
    if (n) console.log(c.dim(`${n} running task${n > 1 ? 's' : ''} will be marked interrupted; their branches are kept.`));
    web.kill('SIGTERM');
    await daemon.close();
  });
  process.on('exit', () => { try { web.kill('SIGKILL'); } catch { /* already gone */ } }); // safety net if we die abruptly
  const stop = () => shutdown(0);
  web.on('exit', (code) => { if (!shuttingDown) { console.error(c.bad(`web server exited (${code})`)); void shutdown(1); } });

  for (let i = 0; i < 60 && !(await up(`http://127.0.0.1:${WEB_PORT}/`)); i++) await new Promise((r) => setTimeout(r, 500));
  if (!(await up(`http://127.0.0.1:${WEB_PORT}/`))) { console.error(c.bad('The interface did not start.')); await stop(); return; }
  console.log(`${c.ok('●')} Tandemrun is running → ${c.b(url)}`);
  console.log(c.dim(`  project: ${process.cwd()}\n  Tasks run while this stays open. Press Ctrl+C to stop.`));
  if (open) openBrowser(url);
  await new Promise(() => {}); // serve until a signal
}

/** The built UI is stale if any source file is newer than the build. */
/** The UI lives at <package>/web when installed, and at packages/web in a source checkout. */
function findWebDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of [['..', 'web'], ['..', '..', 'web']]) {
    const dir = resolve(here, ...rel);
    if (existsSync(join(dir, 'package.json'))) return dir;
  }
  return null;
}

function ownVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++, dir = dirname(dir)) {
    try { const v = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version; if (v) return v; } catch { /* keep walking up */ }
  }
  return 'unknown';
}

function webBuildState(webDir: string): 'missing' | 'stale' | 'fresh' {
  const stamp = join(webDir, '.next', 'BUILD_ID');
  if (!existsSync(stamp)) return 'missing';
  const built = statSync(stamp).mtimeMs;
  const newest = (dir: string): number => {
    let m = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      m = Math.max(m, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
    }
    return m;
  };
  const sources = ['app', 'components', 'lib', 'public'].filter((d) => existsSync(join(webDir, d)));
  const latest = Math.max(statSync(join(webDir, 'package.json')).mtimeMs, statSync(join(webDir, 'next.config.ts')).mtimeMs, ...sources.map((d) => newest(join(webDir, d))));
  return latest > built ? 'stale' : 'fresh';
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* user can open the URL by hand */ }
}

function configPatch(key: string, value: string): Record<string, unknown> {
  const [k, sub] = key.split('.') as [string, string | undefined];
  const n = Number(value);
  switch (k) {
    case 'head': return { head: value };
    case 'research': case 'build': case 'review': return { roles: { [k]: value } };
    case 'autonomy': return { autonomy: value };
    case 'automerge': return { autoMerge: value };
    case 'verbosity': return { verbosity: value as Verbosity };
    case 'design': return { designRouting: value === 'on' || value === 'true' };
    case 'timeout': return { stageTimeoutMin: n };
    case 'parallel': return { maxParallel: n };
    case 'rounds': return { maxRounds: n };
    case 'stall': return { stallMin: n };
    case 'calibration': return { useCalibration: value === 'on' || value === 'true' };
    case 'model': case 'effort': return { agents: { [sub ?? '']: { [k]: value } } };
    case 'strength': return { strengths: { [sub ?? '']: value } };
    case 'rules': return sub === 'global' || sub === 'head' ? { instructions: { [sub]: value } } : { instructions: { byAgent: { [sub ?? '']: value } } };
    default: console.error(c.bad(`unknown key "${key}"`)); process.exit(2);
  }
}

function cmdConfig(key?: string, value?: string) {
  const cfg = loadConfig();
  if (!key) {
    console.log(JSON.stringify(cfg, null, 2) + c.dim(`\n(${configDir()}/config.json)`));
    const p = matchingPreset(cfg); console.log(c.dim(`preset: ${p ?? 'custom'}`));
    return;
  }
  if (value == null) { console.error('usage: tandemrun config <key> <value>'); process.exit(2); }
  const v = validateConfigPatch(configPatch(key, value), cfg);
  if (!v.ok) { console.error(c.bad(v.error)); process.exit(2); }
  console.log(JSON.stringify(setConfig(v.value), null, 2));
}

function cmdPresets() {
  const cfg = loadConfig(); const cur = matchingPreset(cfg);
  for (const [name, p] of Object.entries(PRESETS)) console.log(`${name === cur ? c.ok('●') : '○'} ${c.b(name.padEnd(9))} ${p.label} — ${c.dim(p.description)}`);
  if (!cur) console.log(c.dim('\n(your current settings are customised)'));
}
function cmdPreset(name?: string) {
  if (!name || !PRESETS[name]) { console.error(c.bad(`usage: tandemrun preset <${Object.keys(PRESETS).join('|')}>`)); process.exit(2); }
  setConfig(presetPatch(name, loadConfig()));
  console.log(`applied preset ${c.b(name)}`);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
function printScores(store: Store) {
  const cfg = loadConfig();
  const scores = store.getScores(cfg.agents);
  const agentsWith = Object.keys(scores);
  if (!agentsWith.length) { console.log('No measurements yet. Run: tandemrun calibrate'); return; }
  console.log(c.dim('agent     ' + SKILLS.map((k) => k.padEnd(9)).join('') + 'avg time   measured with'));
  for (const a of ['claude', 'codex', 'agy']) {
    const sc = scores[a]; if (!sc) continue;
    const row = SKILLS.map((k) => (sc.skills[k] ? pct(sc.skills[k]!.score) : '–').padEnd(9)).join('');
    const vals = Object.values(sc.skills); const avg = vals.length ? Math.round(vals.reduce((x, v) => x + v.avgMs, 0) / vals.length / 1000) : 0;
    const used = [sc.model || 'default model', sc.effort ? `effort ${sc.effort}` : ''].filter(Boolean).join(', ');
    console.log(`${c.b(a.padEnd(9))} ${row}${(vals.length ? avg + 's' : '–').padEnd(11)}${c.dim(used)}${sc.stale ? c.bad('  (settings changed since — re-run calibrate)') : ''}${sc.errors ? c.bad(`  ${sc.errors} task(s) errored`) : ''}`);
  }
  console.log(c.dim(`\n${cfg.useCalibration ? 'The head is told these numbers when planning.' : 'Calibration is OFF: the head ignores these numbers (tandemrun config calibration on).'}`));
}

async function cmdCalibrate(full: boolean, only?: string) {
  const cfg = loadConfig();
  const slots = await slotsByAgent();
  const agents = (Object.keys(slots) as AgentId[]).filter((a) => slots[a]?.length && (!only || a === only));
  if (only && !agents.length) { console.error(c.bad(`agent "${only}" not found/installed`)); process.exit(2); }
  const tasks = benchmarksFor(full ? 'full' : 'quick');
  console.log(`Calibrating ${agents.map((a) => c.b(a)).join(', ')} on ${tasks.length} tasks each (${full ? 'full' : 'quick'}).`);
  console.log(c.dim('This runs real agent calls (a few minutes, uses some quota) in throw-away folders; your projects are not touched.\n'));
  const store = new Store();
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  let seen = 0;
  const final = await runCalibration(cfg, { mode: full ? 'full' : 'quick', agents }, {
    slots, store, signal: ac.signal,
    onProgress: (p: CalibrationProgress) => {
      for (; seen < p.outcomes.length; seen++) {
        const o = p.outcomes[seen]!;
        console.log(`${o.status === 'ok' ? (o.score >= 0.99 ? c.ok('✔') : o.score > 0 ? c.dim('◐') : c.bad('✘')) : c.bad('!')} ${o.agent.padEnd(7)} ${o.taskId.padEnd(19)} ${o.status === 'ok' ? pct(o.score).padStart(4) : 'err '} ${c.dim(`${(o.durationMs / 1000).toFixed(0)}s  ${o.detail.slice(0, 90)}`)}`);
      }
    },
  });
  console.log('');
  printScores(store);
  store.close();
  process.exit(final.cancelled ? 130 : 0);
}

function bad(v: string): never { console.error(c.bad(`invalid value "${v}"`)); process.exit(2); }


const portFree = (port: number) => new Promise<boolean>((ok) => { const t = createServer().once('error', () => ok(false)).once('listening', () => t.close(() => ok(true))); t.listen(port, '127.0.0.1'); });

async function cmdDoctor() {
  const reg = loadRegistry();
  const store = new Store();
  const { checks, ready } = runDoctor({ registry: reg, slots: await slotsByAgent(), store });
  const mark = { ok: c.ok('✔'), warn: '\x1b[33m!\x1b[0m', fail: c.bad('✘'), info: c.dim('·') } as const;
  const fixes: string[] = []; const optional: string[] = [];
  for (const k of checks) {
    console.log(`${mark[k.status]} ${c.b(k.title)}  ${c.dim(k.detail)}`);
    if (k.fix && k.status !== 'ok') (k.status === 'info' ? optional : fixes).push(`  → ${k.fix}`);
  }
  // CLI-only: are the browser ports free (or already ours)?
  const running = await fetch('http://127.0.0.1:4317/api/health', { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
  if (running) console.log(`${mark.ok} ${c.b('Tandemrun is running')}  ${c.dim('http://localhost:4318')}`);
  else for (const p of [4317, 4318]) if (!(await portFree(p))) { console.log(`${mark.warn} ${c.b(`Port ${p} is in use`)}  ${c.dim('browser mode needs 4317 and 4318')}`); fixes.push(`  → Stop whatever is using port ${p}.`); }
  if (fixes.length) console.log('\n' + c.b('To fix:') + '\n' + fixes.join('\n'));
  if (optional.length) console.log('\n' + c.b('Optional:') + '\n' + optional.join('\n'));
  console.log(ready ? `\n${c.ok('Ready.')} Try: tandemrun web   (or: tandemrun run "<what you want built>")` : `\n${c.bad('Not ready yet.')} Fix the items marked ✘ above.`);
  store.close();
  process.exit(ready ? 0 : 1);
}

function shellWords(line: string): string[] {
  const out: string[] = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

function cmdAgent(sub: string | undefined, id: string | undefined, command: string | undefined) {
  const dir = pluginDir();
  const reg = loadRegistry();
  switch (sub) {
    case undefined: case 'list': {
      for (const aid of reg.ids()) { const a = reg.adapters[aid]!; console.log(`${a.meta.custom ? c.b('custom ') : c.dim('built-in')} ${aid.padEnd(10)} ${a.meta.label}${a.meta.canRead ? '' : c.dim('  (edit-only)')}`); }
      for (const e of reg.errors) console.log(`${c.bad('✘')} ${e.file}: ${e.error}`);
      console.log(c.dim(`\ncustom agents live in ${dir}  ·  create one: tandemrun agent new <id> --command "mytool --prompt {prompt}"`));
      return;
    }
    case 'new': {
      if (!id || !command) { console.error('usage: tandemrun agent new <id> --command "<cli> <flags> {prompt}"'); process.exit(2); }
      const words = shellWords(command);
      const spec = { id, label: id[0]!.toUpperCase() + id.slice(1), detect: words[0], command: words, promptVia: 'arg', read: null, write: [], output: { format: 'text' }, strengths: 'Describe what this agent is good at: the planner reads this.' };
      const v = parseAgentSpec(spec);
      if (!v.ok) { console.error(c.bad(v.error)); process.exit(2); }
      const file = join(dir, `${id}.json`);
      if (existsSync(file)) { console.error(c.bad(`${file} already exists`)); process.exit(2); }
      mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(spec, null, 2) + '\n');
      console.log(`created ${c.b(file)}\n`);
      console.log(`It starts as ${c.b('edit-only')} ("read": null): the planner will only give it steps that change files. If your CLI has a strictly read-only mode,`);
      console.log(`put its flags in "read" (e.g. ["--sandbox","read-only"]). Then: ${c.b(`tandemrun agent check ${id}`)}   ·   docs: docs/agents.md`);
      return;
    }
    case 'remove': {
      if (!id) { console.error('usage: tandemrun agent remove <id>'); process.exit(2); }
      const f = findSpecFile(dir, id);
      if (!f) { console.error(c.bad(`no custom agent "${id}" in ${dir} (built-in agents cannot be removed)`)); process.exit(2); }
      rmSync(f); console.log(`removed ${f}`); return;
    }
    default: console.error('usage: tandemrun agent list | new <id> --command "…" | check <id> | remove <id>'); process.exit(2);
  }
}

async function cmdAgentCheck(id?: string) {
  if (!id) { console.error('usage: tandemrun agent check <id>'); process.exit(2); }
  const reg = loadRegistry();
  const err = reg.errors.find((e) => e.file === `${id}.json` || e.file === id);
  if (err) { console.log(`${c.bad('✘')} ${err.file}: ${err.error}`); process.exit(1); }
  const a = reg.adapters[id];
  if (!a) { console.error(c.bad(`unknown agent "${id}"`)); process.exit(2); }
  const slots = await a.detect();
  console.log(`${c.ok('✔')} definition is valid (${a.meta.canRead ? 'can run read-only' : 'edit-only'})`);
  if (!slots.length) { console.log(`${c.bad('✘')} the program was not found on PATH`); process.exit(1); }
  console.log(`${c.ok('✔')} found, ${slots.length} account${slots.length > 1 ? 's' : ''}\n${c.dim('sending one tiny test prompt…')}`);
  const r = await pingAgents(reg, { [id]: slots }, { all: true, only: id });
  for (const x of r) console.log(`${x.ok ? c.ok('✔') : c.bad('✘')} ${x.slot} ${(x.ms / 1000).toFixed(1)}s ${x.ok ? c.dim('answered: ' + x.detail) : c.bad(x.detail)}`);
  process.exit(r.every((x) => x.ok) ? 0 : 1);
}

function cmdInit(dirArg: string) {
  const st = repoStatus(dirArg);
  if (!st.isRepo) { console.error(c.bad('Run this inside a git project.')); process.exit(2); }
  const file = join(st.root!, '.tandemrun.json');
  if (existsSync(file)) { console.error(c.bad(`${file} already exists`)); process.exit(2); }
  const body = { test: detectTestCmd(st.root!) ?? '', rules: '' };
  writeFileSync(file, JSON.stringify(body, null, 2) + '\n');
  console.log(`created ${c.b(file)}\n  test:  command Tandemrun runs to check the work (auto-detected: ${body.test || 'none found'})\n  rules: house rules for every agent in this project, e.g. "Use TypeScript. Add a test for each fix."\nCommit it so your team shares it. More options: docs/configuration.md`);
}

function cmdService(sub: string | undefined, dir: string | undefined, dry: boolean) {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : null;
  if (!platform) { console.error(c.bad('Background service files are supported on Linux (systemd) and macOS (launchd).')); process.exit(2); }
  const cliFile = fileURLToPath(import.meta.url);
  const opts = { node: process.execPath, cli: cliFile, dir: resolve(dir ?? homedir()), path: process.env.PATH ?? '/usr/bin:/bin', logDir: join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tandemrun') };
  const file = serviceFile(platform);
  const body = platform === 'darwin' ? renderLaunchdPlist(opts) : renderSystemdUnit(opts);
  const cmds = serviceCommands(platform, file);
  const run = (list: string[][]) => { for (const [bin, ...args] of list) { const r = spawnSync(bin!, args, { stdio: 'inherit' }); if (r.status !== 0) { console.error(c.bad(`"${[bin, ...args].join(' ')}" failed`)); process.exit(1); } } };
  switch (sub) {
    case 'print': console.log(`# ${file}\n${body}\n# then:\n${cmds.enable.map((x) => x.join(' ')).join('\n')}`); return;
    case 'install':
      if (dry) { console.log(`would write ${file}\nwould run:\n${cmds.enable.map((x) => '  ' + x.join(' ')).join('\n')}`); return; }
      mkdirSync(dirname(file), { recursive: true }); mkdirSync(opts.logDir, { recursive: true }); writeFileSync(file, body);
      console.log(`wrote ${file}`); run(cmds.enable);
      console.log(`${c.ok('●')} Tandemrun now starts at login and keeps running in the background → http://localhost:4318\n  default folder: ${opts.dir}  ·  stop it: tandemrun service uninstall`); return;
    case 'uninstall':
      if (dry) { console.log(`would run:\n${cmds.disable.map((x) => '  ' + x.join(' ')).join('\n')}\nwould delete ${file}`); return; }
      try { run(cmds.disable); } catch { /* not loaded */ }
      rmSync(file, { force: true }); console.log(`removed ${file}`); return;
    case 'status': console.log(existsSync(file) ? `installed: ${file}` : 'not installed'); if (existsSync(file) && platform === 'linux') spawnSync('systemctl', ['--user', 'status', SERVICE_NAME_CLI, '--no-pager'], { stdio: 'inherit' }); return;
    default: console.error('usage: tandemrun service install|uninstall|status|print [--dir <default folder>] [--dry-run]'); process.exit(2);
  }
}
const SERVICE_NAME_CLI = 'tandemrun';

async function main() {
  if (process.env.TANDEMRUN_SHELL) sessionHints();
  setTheme(loadConfig().theme || 'tandem');
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { version: { type: 'boolean', short: 'v' }, dir: { type: 'string' }, command: { type: 'string' }, 'dry-run': { type: 'boolean' }, full: { type: 'boolean' }, agent: { type: 'string' }, ui: { type: 'string' }, 'no-open': { type: 'boolean' }, test: { type: 'string' }, repo: { type: 'string' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const [cmd, a, b] = positionals;
  if (values.version) { console.log(ownVersion()); return; }
  if (values.help || cmd === 'help') { console.log(HELP); return; }
  switch (cmd) {
    case undefined: case 'start': {
      const ui = (values.ui ?? loadConfig().ui) as UiMode;
      if (ui !== 'cli' && ui !== 'web') bad(String(ui));
      return ui === 'web' ? cmdWeb(!values['no-open']) : cmdStart();
    }
    case 'theme': {
      if (!a) { const t = loadConfig().theme || 'tandem'; console.log(`theme: ${c.b(t)}   ${c.dim('available: ' + [...THEME_NAMES, 'system', 'omarchy', '#rrggbb'].join(' · '))}`); return; }
      if (!isValidTheme(a)) { console.error(c.bad(`unknown theme "${a}". Try: ${[...THEME_NAMES, 'system', 'omarchy', '#rrggbb'].join(', ')}`)); process.exit(2); }
      setConfig({ theme: a }); setTheme(a); console.log(`${c.ok('✔')} theme set to ${c.b(a)}`); return;
    }
    case 'verbosity': {
      if (!a) { const v = loadConfig().verbosity; console.log(`verbosity: ${c.b(v)}   ${c.dim(VERBOSITY_INFO[v].hint)}\n` + VERBOSITY.map((x) => `  ${x === v ? c.ok('●') : c.dim('○')} ${x.padEnd(9)} ${c.dim(VERBOSITY_INFO[x].hint)}`).join('\n')); return; }
      if (!isVerbosity(a)) { console.error(c.bad(`unknown level "${a}". Choose: ${VERBOSITY.join(', ')}`)); process.exit(2); }
      setConfig({ verbosity: a }); console.log(`${c.ok('✔')} verbosity set to ${c.b(a)} ${c.dim('· ' + VERBOSITY_INFO[a].hint)}`); return;
    }
    case 'trust': {
      const dir = resolve(a ?? process.cwd()); const st = repoStatus(dir);
      if (!st.exists) { console.error(c.bad('that folder does not exist')); process.exit(2); }
      trustFolder(st.root ?? dir); console.log(`${c.ok('✔')} trusted ${c.b(tilde(st.root ?? dir))}`); return;
    }
    case 'shell': return cmdStart();
    case 'web': return cmdWeb(!values['no-open']);
    case 'run': if (!a) { console.error('usage: tandemrun run "<task>"'); process.exit(2); }
      return cmdRun(a, resolve(values.repo ?? process.cwd()), values.test);
    case 'agents': return cmdAgents();
    case 'pool': return cmdPool(a, b);
    case 'runs': return cmdRuns();
    case 'show': return cmdShow(a);
    case 'merge': return cmdMerge(a);
    case 'ping': return cmdPing(!!values.all);
    case 'ui': {
      if (!a) { console.log(`interface: ${c.b(loadConfig().ui)}   (switch: tandemrun ui cli | tandemrun ui web)`); return; }
      if (a !== 'cli' && a !== 'web') bad(a);
      setConfig({ ui: a });
      console.log(`interface set to ${c.b(a)}. ` + c.dim(a === 'web' ? 'Running `tandemrun` now opens the browser.' : 'Running `tandemrun` now stays in the terminal.'));
      return;
    }
    case 'config': return cmdConfig(a, b);
    case 'doctor': return cmdDoctor();
    case 'init': return cmdInit(process.cwd());
    case 'agent': return a === 'check' ? cmdAgentCheck(b) : cmdAgent(a, b, values.command);
    case 'service': return cmdService(a, values.dir, !!values['dry-run']);
    case 'presets': return cmdPresets();
    case 'preset': return cmdPreset(a);
    case 'scores': { const st = new Store(); printScores(st); st.close(); return; }
    case 'calibrate': return cmdCalibrate(!!values.full, values.agent);
    default: console.error(HELP); process.exit(2);
  }
}
main().catch((e) => { console.error(c.bad(String(e?.message ?? e))); process.exit(1); });
