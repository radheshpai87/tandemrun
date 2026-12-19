import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import {
  PRESETS, SKILLS, BENCHMARKS, detectAll, effectiveHead, initRepo, loadConfig, loadRegistry, matchingPreset, pluginDir, pingAgents, presetPatch,
  isTrusted, readOmarchyTheme, trustFolder, MergeError, mergeRun, removeWorktree, repoStatus, resolveRunSettings, runCalibration, runDoctor, runTask, setConfig, SlotPool, Store, validateConfigPatch, withAgents,
  type AgentId, type CalibrationProgress, type EngineDeps, type Plan, type Registry, type RunEvent, type Slot,
} from '@tandemrun/core';

export interface DaemonOptions {
  port?: number;
  host?: string;
  /** Origins of the browser UI that may call this API (CSRF / DNS-rebinding defence). */
  uiOrigins?: string[];
  /** Folder new runs use when the request names none. */
  defaultRepo?: string;
  store?: Store;
  /** Test seam: replace real agents. */
  engine?: Pick<EngineDeps, 'adapters' | 'slots' | 'heartbeatMs'> & { taskTimeoutMs?: number };
  /** Test seam: replace the model lookup (the real one runs `agy models`). */
  models?: () => Promise<ModelLists>;
}

export interface ModelLists { claude: { id: string; label: string }[]; agy: { id: string; label: string }[]; codex: { id: string; label: string }[] }
const execFileP = promisify(execFile);

/** Models the user can pick. Claude takes aliases; AGY lists its own; Codex has no list command, so free text. */
async function realModels(): Promise<ModelLists> {
  const agy: ModelLists['agy'] = [];
  try {
    const { stdout } = await execFileP('agy', ['models'], { timeout: 30_000 });
    for (const line of stdout.split('\n')) { const [id, label] = line.split('\t'); if (id && label && /^[\w.\-:/]+$/.test(id)) agy.push({ id, label }); }
  } catch { /* agy missing or offline: the field stays free text */ }
  return {
    claude: ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1) + ' (latest)' })),
    agy, codex: [],
  };
}

interface Active { ac: AbortController; id: string; resolveApproval?: (v: boolean) => void }
class HttpError extends Error { status: number; code: string; constructor(status: number, code: string, msg: string) { super(msg); this.status = status; this.code = code; } }

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16_000_000 }).trim();
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'interrupted', 'merged', 'discarded']);

export async function startDaemon(o: DaemonOptions = {}) {
  const store = o.store ?? new Store();
  const host = o.host ?? '127.0.0.1';
  const defaultRepo = resolve(o.defaultRepo ?? process.cwd());
  // Agents are loaded once and can be reloaded (a custom agent file was added or edited). Tests inject fakes via o.engine.
  let registry: Registry = loadRegistry();
  let slots: Partial<Record<AgentId, Slot[]>> = {};
  let pool = new SlotPool(slots, store);
  const adapters = () => o.engine?.adapters ?? registry.adapters;
  const refreshAgents = async () => {
    registry = loadRegistry();
    slots = o.engine?.slots ?? Object.fromEntries((await detectAll(adapters())).map((d) => [d.agent, d.slots])) as Partial<Record<AgentId, Slot[]>>;
    pool = new SlotPool(slots, store);
  };
  await refreshAgents();
  // Notice agents installed (or removed) while we are running, so nobody has to restart or "reload" anything.
  let lastDetect = Date.now();
  const redetect = async () => {
    if (o.engine?.slots || active.size || Date.now() - lastDetect < 4000) return;
    lastDetect = Date.now();
    const det = Object.fromEntries((await detectAll(adapters())).map((d) => [d.agent, d.slots])) as Partial<Record<AgentId, Slot[]>>;
    const ids = (x: Partial<Record<AgentId, Slot[]>>) => JSON.stringify(Object.entries(x).map(([k, v]) => [k, (v ?? []).map((sl) => sl.id)]).sort());
    if (ids(det) !== ids(slots)) { slots = det; pool = new SlotPool(slots, store); }
  };
  /** Saved settings plus an entry for every known agent (custom agents have no saved entry until configured). */
  const cfgNow = () => withAgents(loadConfig(), adapters());
  const known = () => ({ ids: Object.keys(adapters()), efforts: Object.fromEntries(Object.values(adapters()).map((a) => [a.id, a.meta.efforts])) });
  const active = new Map<string, Active>();
  let port = o.port ?? 4317;
  const allowedOrigins = () => o.uiOrigins ?? [`http://localhost:4318`, `http://127.0.0.1:4318`];

  let calJob: { ac: AbortController; progress: CalibrationProgress | null; error: string } | null = null;
  let modelsCache: { at: number; v: ModelLists } | null = null;

  // ---------- helpers
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = (req: IncomingMessage): Promise<any> => new Promise((ok, fail) => {
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 1_000_000) { fail(new HttpError(413, 'too_large', 'body too large')); req.destroy(); } });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { fail(new HttpError(400, 'bad_json', 'invalid JSON')); } });
    req.on('error', fail);
  });
  const mustRun = (idArg: string) => {
    const run = store.getRun(idArg);
    if (!run) throw new HttpError(404, 'not_found', 'run not found');
    return run;
  };
  const owned = (id: string) => active.get(id);

  const agentsView = () => {
    const status = pool.status();
    return Object.keys(adapters()).map((agent) => ({
      agent,
      label: adapters()[agent]!.meta.label, custom: !!adapters()[agent]!.meta.custom, canRead: adapters()[agent]!.meta.canRead, efforts: adapters()[agent]!.meta.efforts,
      installed: (slots[agent]?.length ?? 0) > 0,
      slots: status.filter((s) => s.agent === agent).map((s) => ({
        id: s.slot.id, label: s.slot.label, busy: s.busy, uses: s.state.uses,
        cooldownUntil: s.state.cooldownUntil > Date.now() ? s.state.cooldownUntil : 0, reason: s.state.cooldownUntil > Date.now() ? s.state.reason : '',
      })),
    }));
  };

  const runView = (id: string) => {
    const run = mustRun(id);
    const steps = store.listSteps(run.id);
    const events = store.listEvents(run.id);
    const mine = owned(run.id);
    const lastKind = events.at(-1)?.kind;
    return {
      run, steps,
      controllable: !!mine,
      awaitingApproval: !!mine?.resolveApproval && lastKind === 'awaiting_approval',
      plan: events.find((e) => e.kind === 'plan')?.data ?? null,
      verify: [...events].reverse().find((e) => e.kind === 'verify')?.data ?? null,
    };
  };

  // ---------- run lifecycle
  const startRun = (task: string, repoDir: string, testArg: string | undefined, withSetup: boolean, follow?: { fromBranch?: string; context?: string }) =>
    new Promise<string>((ok, fail) => {
      // The repository's own .tandemrun.json (rules, test command, limits) is layered on the user's settings.
      const rs = resolveRunSettings(cfgNow(), repoDir, { testCmd: testArg, known: known() });
      const cfg = rs.cfg; const testCmd = rs.testCmd;
      const ac = new AbortController();
      const holder: Active = { ac, id: '' };
      const onEvent = (e: RunEvent) => {
        if (e.kind === 'run_started') { holder.id = e.runId; active.set(e.runId, holder); ok(e.runId); }
      };
      runTask(cfg, { task, repoDir, testCmd, setupCmd: withSetup ? rs.setupCmd : undefined, ...follow }, {
        slots, store, pool, adapters: adapters(), heartbeatMs: o.engine?.heartbeatMs, signal: ac.signal, onEvent,
        approve: (_plan: Plan) => new Promise<boolean>((res) => { holder.resolveApproval = res; }),
      }).catch((e) => { if (!holder.id) fail(e); }).finally(() => { if (holder.id) active.delete(holder.id); });
    });

  // ---------- router
  const route = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const m = req.method ?? 'GET';
    const p = url.pathname;
    let g: RegExpMatchArray | null;

    if (m === 'GET' && p === '/api/health') return send(res, 200, { ok: true });
    if (m === 'GET' && p === '/api/state') {
      await redetect();
      const cfg = cfgNow();
      const installed = Object.entries(slots).filter(([, s]) => (s?.length ?? 0) > 0).map(([id]) => id);
      const effHead = effectiveHead(cfg.head, installed, (id) => Boolean(adapters()[id]?.meta.canRead));
      return send(res, 200, { config: cfg, effectiveHead: effHead, preset: matchingPreset(cfg, known().efforts), agents: agentsView(), agentErrors: registry.errors, agentsDir: pluginDir(), defaultRepo, activeRuns: [...active.keys()] });
    }

    if (m === 'GET' && p === '/api/doctor') { await redetect(); return send(res, 200, runDoctor({ registry: { ...registry, adapters: adapters(), ids: () => Object.keys(adapters()) }, slots, store })); }
    if (m === 'POST' && p === '/api/doctor/ping') {
      const b = await readJson(req);
      const reg = { ...registry, adapters: adapters(), ids: () => Object.keys(adapters()) };
      return send(res, 200, { results: await pingAgents(reg, slots, { all: b.all === true, only: typeof b.agent === 'string' ? b.agent : undefined }) });
    }
    if (m === 'POST' && p === '/api/agents/reload') {
      if (active.size || (calJob?.progress && !calJob.progress.finished)) throw new HttpError(409, 'busy', 'Wait for running tasks to finish, then reload.');
      await refreshAgents(); modelsCache = null;
      return send(res, 200, { agents: agentsView(), agentErrors: registry.errors });
    }

    if (m === 'GET' && p === '/api/models') {
      if (!modelsCache || Date.now() - modelsCache.at > 10 * 60_000) modelsCache = { at: Date.now(), v: await (o.models ?? realModels)() };
      return send(res, 200, { ...modelsCache.v, efforts: known().efforts });
    }

    if (m === 'GET' && p === '/api/presets') {
      const cur = matchingPreset(cfgNow(), known().efforts);
      return send(res, 200, Object.entries(PRESETS).map(([name, pr]) => ({ name, label: pr.label, description: pr.description, active: name === cur })));
    }
    if (m === 'POST' && p === '/api/presets/apply') {
      const b = await readJson(req);
      if (typeof b.name !== 'string' || !PRESETS[b.name]) throw new HttpError(422, 'unknown_preset', 'unknown preset');
      return send(res, 200, withAgents(setConfig(presetPatch(b.name, cfgNow(), known().efforts)), adapters()));
    }

    if (m === 'GET' && p === '/api/calibration') {
      const cfg = cfgNow();
      const scores = store.getScores(cfg.agents);
      return send(res, 200, {
        scores, skills: SKILLS,
        tasks: BENCHMARKS.map((b) => ({ id: b.id, skill: b.skill, title: b.title, quick: b.quick })),
        details: Object.fromEntries(Object.keys(scores).map((a) => [a, store.calibrationDetails(a)])),
        job: calJob ? { running: !!calJob.progress && !calJob.progress.finished, progress: calJob.progress, error: calJob.error } : null,
      });
    }
    if (m === 'POST' && p === '/api/calibration/start') {
      if (calJob?.progress && !calJob.progress.finished) throw new HttpError(409, 'already_running', 'A calibration is already running.');
      const b = await readJson(req);
      const mode = b.mode === 'full' ? 'full' : 'quick';
      const agents = Array.isArray(b.agents) ? (b.agents.filter((a: unknown) => a === 'claude' || a === 'agy' || a === 'codex') as AgentId[]) : undefined;
      const ac = new AbortController();
      const job = { ac, progress: null as CalibrationProgress | null, error: '' };
      calJob = job;
      const cfg = cfgNow();
      let resolved = false;
      return new Promise<void>((ok) => {
        runCalibration(cfg, { mode, agents }, {
          slots, store, pool, adapters: adapters(), signal: ac.signal, taskTimeoutMs: o.engine?.taskTimeoutMs,
          onProgress: (pr) => { job.progress = pr; if (!resolved) { resolved = true; send(res, 202, { runId: pr.runId, total: pr.total }); ok(); } },
        }).catch((e) => { job.error = (e as Error).message; if (!resolved) { resolved = true; send(res, 500, { error: job.error, code: 'calibration_failed' }); ok(); } });
      });
    }
    if (m === 'POST' && p === '/api/calibration/cancel') {
      if (!calJob?.progress || calJob.progress.finished) throw new HttpError(409, 'not_running', 'No calibration is running.');
      calJob.ac.abort();
      return send(res, 200, { ok: true });
    }

    if (m === 'PUT' && p === '/api/config') {
      const v = validateConfigPatch(await readJson(req), cfgNow(), known());
      if (!v.ok) throw new HttpError(422, 'invalid_config', v.error);
      return send(res, 200, withAgents(setConfig(v.value), adapters()));
    }

    // Colours: the saved choice, plus the Omarchy theme if this machine has one (so the browser can match it).
    if (m === 'GET' && p === '/api/theme') return send(res, 200, { theme: cfgNow().theme, system: readOmarchyTheme() });
    // "Trust this folder": agents may work in it (and below it) from now on.
    if (m === 'POST' && p === '/api/trust') {
      const b = await readJson(req);
      const st = repoStatus(resolve(typeof b.repo === 'string' && b.repo ? b.repo : defaultRepo));
      if (!st.exists) throw new HttpError(422, 'missing', 'That folder does not exist.');
      trustFolder(st.root ?? resolve(String(b.repo ?? defaultRepo)));
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/repo') {
      const dir = resolve(url.searchParams.get('path') || defaultRepo);
      const st = repoStatus(dir);
      const trusted = isTrusted(st.root ?? dir, cfgNow());
      if (!st.isRepo) return send(res, 200, { path: dir, ...st, trusted, testCmd: null, setupCmd: null, testSource: 'none', project: null });
      const rs = resolveRunSettings(cfgNow(), st.root!, { known: known() });
      return send(res, 200, { path: dir, ...st, trusted, testCmd: rs.testCmd ?? null, setupCmd: rs.setupCmd ?? null, testSource: rs.testSource,
        project: rs.project.path ? { file: '.tandemrun.json', warnings: rs.project.warnings, rules: !!rs.project.config.rules } : null });
    }
    if (m === 'POST' && p === '/api/repo/init') {
      const dir = resolve(String((await readJson(req)).path ?? ''));
      if (!existsSync(dir)) throw new HttpError(404, 'missing', 'folder does not exist');
      initRepo(dir);
      return send(res, 200, { ok: true });
    }

    if (m === 'GET' && p === '/api/runs') return send(res, 200, store.listRuns(Math.min(100, Number(url.searchParams.get('limit')) || 30)).map((r) => ({ ...r, controllable: active.has(r.id) })));
    if (m === 'POST' && p === '/api/runs') {
      const b = await readJson(req);
      const task = typeof b.task === 'string' ? b.task.trim() : '';
      if (!task) throw new HttpError(422, 'empty_task', 'Tell me what you want built.');
      if (task.length > 8000) throw new HttpError(422, 'task_too_long', 'task is too long');
      // "after" = continue an earlier run: same project, builds on its unmerged work, knows what it was for.
      const prev = typeof b.after === 'string' && b.after ? store.getRun(b.after) : undefined;
      if (typeof b.after === 'string' && b.after && !prev) throw new HttpError(404, 'not_found', 'That earlier run no longer exists.');
      if (prev && prev.status === 'running') throw new HttpError(409, 'busy', 'That run is still going. Send your follow-up when it finishes.');
      const dir = prev ? prev.repo : resolve(typeof b.repo === 'string' && b.repo ? b.repo : defaultRepo);
      const st = repoStatus(dir);
      if (!st.exists) throw new HttpError(422, 'missing', `Folder not found: ${dir}`);
      if (!st.isRepo) throw new HttpError(422, 'not_git', 'This folder is not a git repository yet.');
      if (!st.hasCommit) throw new HttpError(422, 'no_commit', 'This repository has no commits yet.');
      if (!isTrusted(st.root!, cfgNow())) throw new HttpError(403, 'untrusted', 'Agents may only work in folders you trust. Choose “Trust this folder” first.');
      const keep = prev && prev.status !== 'merged' && prev.status !== 'discarded';
      const id = await startRun(task, st.root!, typeof b.testCmd === 'string' ? b.testCmd : prev?.testCmd ?? undefined, b.setup !== false,
        prev ? { context: prev.task.slice(0, 600), ...(keep ? { fromBranch: prev.branch } : {}) } : undefined);
      return send(res, 201, { id });
    }

    if ((g = p.match(/^\/api\/runs\/([\w-]+)$/)) && m === 'GET') return send(res, 200, runView(g[1]!));

    if ((g = p.match(/^\/api\/runs\/([\w-]+)\/events$/)) && m === 'GET') {
      const run = mustRun(g[1]!);
      let after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0) || 0;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 1500\n\n');
      let closed = false; let idle = 0;
      req.on('close', () => { closed = true; });
      const tick = () => {
        if (closed) return;
        const evs = store.listEvents(run.id, after);
        for (const e of evs) { after = e.seq; res.write(`id: ${e.seq}\nevent: run\ndata: ${JSON.stringify({ seq: e.seq, t: e.t, ...e.data })}\n\n`); }
        const status = store.getRun(run.id)?.status;
        if (!evs.length && status && TERMINAL.has(status)) { res.write('event: end\ndata: {}\n\n'); res.end(); return; }
        if (!evs.length && ++idle % 35 === 0) res.write(': keepalive\n\n');
        setTimeout(tick, 400);
      };
      return tick();
    }

    if ((g = p.match(/^\/api\/runs\/([\w-]+)\/diff$/)) && m === 'GET') {
      const run = mustRun(g[1]!);
      if (!run.base || run.status === 'discarded' || !['done', 'failed', 'cancelled', 'interrupted', 'running', 'merged'].includes(run.status)) throw new HttpError(410, 'gone', 'This run was discarded.');
      try {
        // A merged run's branch is gone, so show what the merge brought in: the merge commit against its first parent
        // (or, for a brand-new project that was fast-forwarded, the recorded commit against where the run started).
        let from = run.base; let to = run.branch;
        if (run.status === 'merged') {
          const recorded = store.listEvents(run.id).find((e) => e.kind === 'merged')?.data?.commit as string | undefined;
          let found = recorded || git(run.repo, 'log', '--all', '--format=%H', '-n1', '--fixed-strings', `--grep=Merge Tandemrun run ${run.id}`).trim();
          // Older fast-forward merges (new projects) left no marker: take the newest commit made before the run finished.
          if (!found && run.finishedAt) found = git(run.repo, 'rev-list', '-n1', `--before=${Math.floor(run.finishedAt / 1000) + 120}`, 'HEAD', `^${run.base}`).trim();
          if (!found) throw new Error('no merge commit');
          to = found;
          if (git(run.repo, 'rev-list', '--parents', '-n1', found).trim().split(' ').length > 2) from = `${found}^1`;
        }
        const files = git(run.repo, 'diff', '--name-status', from, to).split('\n').filter(Boolean).map((l) => { const [status, ...rest] = l.split('\t'); return { status: status!, path: rest.join('\t') }; });
        let diff = git(run.repo, 'diff', '--no-color', from, to);
        const truncated = diff.length > 400_000;
        if (truncated) diff = diff.slice(0, 400_000);
        return send(res, 200, { files, diff, truncated, branch: run.branch, base: from, merged: run.status === 'merged' });
      } catch { throw new HttpError(410, 'gone', run.status === 'merged' ? 'The merge for this run can no longer be found.' : 'The branch for this run no longer exists.'); }
    }

    if ((g = p.match(/^\/api\/runs\/([\w-]+)\/(cancel|approve|merge|discard)$/)) && m === 'POST') {
      const run = mustRun(g[1]!); const action = g[2]!;
      const body = await readJson(req);
      const mine = owned(run.id);
      if (action === 'cancel') {
        if (!mine) throw new HttpError(409, 'not_controllable', run.status === 'running' ? 'This run belongs to another process (e.g. your terminal). Stop it there.' : 'This run is not running.');
        mine.ac.abort(); mine.resolveApproval?.(false);
        return send(res, 200, { ok: true });
      }
      if (action === 'approve') {
        if (!mine?.resolveApproval) throw new HttpError(409, 'nothing_to_approve', 'This run is not waiting for approval.');
        const fn = mine.resolveApproval; mine.resolveApproval = undefined; fn(body.approve === true);
        return send(res, 200, { ok: true });
      }
      if (!['done', 'failed', 'cancelled', 'interrupted'].includes(run.status)) throw new HttpError(409, 'not_finished', 'The run is still in progress.');
      if (action === 'merge') {
        let into: string; let commit: string;
        try { ({ into, commit } = mergeRun(run)); }
        catch (e) { if (e instanceof MergeError) throw new HttpError(409, e.code, e.message); throw e; }
        store.setRunStatus(run.id, 'merged');
        store.addEvent(run.id, 'merged', { kind: 'merged', into, auto: false, commit });   // so the run page can still show what was merged
        return send(res, 200, { ok: true, into });
      }
      // discard
      try { removeWorktree({ path: run.worktree, branch: run.branch, repo: run.repo, base: run.base ?? '' }, true); } catch { try { git(run.repo, 'branch', '-D', run.branch); } catch { /* already gone */ } }
      store.setRunStatus(run.id, 'discarded');
      return send(res, 200, { ok: true });
    }

    if (m === 'POST' && p === '/api/pool/reset') {
      const b = await readJson(req);
      pool.reset(typeof b.slot === 'string' ? b.slot : undefined);
      return send(res, 200, { agents: agentsView() });
    }
    throw new HttpError(404, 'not_found', 'no such endpoint');
  };

  // ---------- server with browser-origin protections
  const server: Server = createServer(async (req, res) => {
    try {
      const hostHdr = (req.headers.host ?? '').toLowerCase();
      if (hostHdr !== `127.0.0.1:${port}` && hostHdr !== `localhost:${port}`) throw new HttpError(403, 'bad_host', 'unexpected Host header');
      const origin = req.headers.origin;
      if (origin) {
        if (!allowedOrigins().includes(origin)) throw new HttpError(403, 'bad_origin', 'origin not allowed');
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'origin');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,PUT,OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
        return res.end();
      }
      if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').startsWith('application/json'))
        throw new HttpError(415, 'bad_content_type', 'send application/json'); // blocks "simple" cross-site form posts
      await route(req, res, new URL(req.url ?? '/', `http://${hostHdr}`));
    } catch (e) {
      const he = e instanceof HttpError ? e : new HttpError(500, 'internal', (e as Error).message);
      if (!res.headersSent) send(res, he.status, { error: he.message, code: he.code }); else res.end();
    }
  });

  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(o.port ?? 4317, host, () => ok()); });
  port = (server.address() as { port: number }).port;

  return {
    port, store, pool, active,
    close: async () => {
      for (const a of active.values()) a.ac.abort();
      server.closeAllConnections?.();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
