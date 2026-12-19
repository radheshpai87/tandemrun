import type { AgentId, RunEvt, StepView } from './derive';

export type { AgentId } from './derive';

export class ApiError extends Error {
  code: string; status: number;
  constructor(message: string, code: string, status: number) { super(message); this.code = code; this.status = status; }
}

/** The daemon lives next to the UI on a fixed local port. */
export function apiBase(): string {
  if (typeof window === 'undefined') return '';
  return `${window.location.protocol}//${window.location.hostname}:4317`;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiBase() + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
  } catch {
    throw new ApiError("Can't reach Tandemrun. Start it with `tandemrun start` in a terminal.", 'offline', 0);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(j.error ?? res.statusText, j.code ?? 'error', res.status);
  return j as T;
}

export interface Config {
  ui: 'cli' | 'web'; head: AgentId; roles: { research: AgentId; build: AgentId; review: AgentId };
  autonomy: 'unattended' | 'approve'; autoMerge: 'never' | 'new' | 'always'; stageTimeoutMin: number; stallMin: number; maxParallel: number; maxRounds: number; maxSteps: number;
  strengths: Record<string, string>;
  agents: Record<string, { model: string; effort: string }>;
  instructions: { global: string; head: string; byAgent: Record<string, string> };
  useCalibration: boolean;
  theme: string; trusted: string[]; requireTrust: boolean; verbosity: 'quiet' | 'normal' | 'detailed' | 'full';
}
/** Colours of the machine's own theme (Omarchy), when there is one. */
export interface SystemColors { source: string; name: string; mode: 'dark' | 'light'; accent: string; background: string; foreground: string; muted: string; palette: Record<string, string> }
export interface SkillScore { score: number; n: number; avgMs: number; samples: number }
export interface AgentScores { at: number; model: string; effort: string; skills: Record<string, SkillScore>; errors: number; stale: boolean }
export interface CalOutcome { agent: AgentId; taskId: string; skill: string; status: 'ok' | 'error'; score: number; durationMs: number; detail: string; slot: string }
export interface CalProgress { runId: string; mode: 'quick' | 'full'; total: number; done: number; running: { agent: AgentId; taskId: string }[]; outcomes: CalOutcome[]; finished: boolean; cancelled: boolean }
export interface CalibrationView {
  scores: Partial<Record<AgentId, AgentScores>>; skills: string[];
  tasks: { id: string; skill: string; title: string; quick: boolean }[];
  details: Partial<Record<AgentId, { taskId: string; skill: string; status: string; score: number; durationMs: number; detail: string }[]>>;
  job: { running: boolean; progress: CalProgress | null; error: string } | null;
}
export interface ModelsView { [agent: string]: any; efforts: Record<string, string[]> }
export interface PresetView { name: string; label: string; description: string; active: boolean }
export interface SlotInfo { id: string; label: string; busy: boolean; uses: number; cooldownUntil: number; reason: string }
export interface AgentInfo { agent: AgentId; label: string; custom: boolean; canRead: boolean; efforts: string[]; installed: boolean; slots: SlotInfo[] }
export interface AppState { config: Config; effectiveHead?: AgentId; preset: string | null; agents: AgentInfo[]; agentErrors: { file: string; error: string }[]; agentsDir?: string; defaultRepo: string; activeRuns: string[] }
export interface DoctorCheck { id: string; status: 'ok' | 'warn' | 'fail' | 'info'; title: string; detail: string; fix?: string }
export interface DoctorView { checks: DoctorCheck[]; ready: boolean }
export interface PingResult { agent: string; slot: string; label: string; ok: boolean; ms: number; detail: string }
export interface RepoInfo {
  path: string; exists: boolean; isRepo: boolean; hasCommit: boolean; dirty: boolean; branch: string | null; testCmd: string | null; setupCmd: string | null;
  trusted?: boolean; testSource?: 'you' | 'project' | 'detected' | 'none'; project?: { file: string; warnings: string[]; rules: boolean } | null;
}
export interface RunRow {
  id: string; task: string; repo: string; branch: string; worktree: string; status: string; ok: number | null;
  startedAt: number; finishedAt: number | null; base: string | null; testCmd: string | null; reason: string | null; controllable?: boolean;
}
export interface RunView {
  run: RunRow; steps: Pick<StepView, 'id' | 'status' | 'summary'>[]; controllable: boolean; awaitingApproval: boolean;
  plan: { steps: unknown[] } | null; verify: { ok: boolean; cmd: string; output: string } | null;
}
export interface DiffResult { files: { status: string; path: string }[]; diff: string; truncated: boolean; branch: string; base: string }

export const api = {
  state: () => call<AppState>('GET', '/api/state'),
  repo: (path?: string) => call<RepoInfo>('GET', '/api/repo' + (path ? `?path=${encodeURIComponent(path)}` : '')),
  theme: () => call<{ theme: string; system: SystemColors | null }>('GET', '/api/theme'),
  trust: (repo: string) => call<{ ok: true }>('POST', '/api/trust', { repo }),
  initRepo: (path: string) => call<{ ok: true }>('POST', '/api/repo/init', { path }),
  runs: () => call<RunRow[]>('GET', '/api/runs?limit=25'),
  start: (b: { task: string; repo?: string; testCmd?: string; after?: string }) => call<{ id: string }>('POST', '/api/runs', b),
  run: (id: string) => call<RunView>('GET', `/api/runs/${id}`),
  diff: (id: string) => call<DiffResult>('GET', `/api/runs/${id}/diff`),
  cancel: (id: string) => call<{ ok: true }>('POST', `/api/runs/${id}/cancel`, {}),
  approve: (id: string, approve: boolean) => call<{ ok: true }>('POST', `/api/runs/${id}/approve`, { approve }),
  merge: (id: string) => call<{ ok: true; into: string }>('POST', `/api/runs/${id}/merge`, {}),
  discard: (id: string) => call<{ ok: true }>('POST', `/api/runs/${id}/discard`, {}),
  setConfig: (patch: Record<string, unknown>) => call<Config>('PUT', '/api/config', patch),
  models: () => call<ModelsView>('GET', '/api/models'),
  doctor: () => call<DoctorView>('GET', '/api/doctor'),
  ping: (agent?: string, all = false) => call<{ results: PingResult[] }>('POST', '/api/doctor/ping', { agent, all }),
  reloadAgents: () => call<{ agents: AgentInfo[]; agentErrors: { file: string; error: string }[] }>('POST', '/api/agents/reload', {}),
  presets: () => call<PresetView[]>('GET', '/api/presets'),
  applyPreset: (name: string) => call<Config>('POST', '/api/presets/apply', { name }),
  calibration: () => call<CalibrationView>('GET', '/api/calibration'),
  startCalibration: (mode: 'quick' | 'full', agents?: AgentId[]) => call<{ runId: string }>('POST', '/api/calibration/start', { mode, agents }),
  cancelCalibration: () => call<{ ok: true }>('POST', '/api/calibration/cancel', {}),
  resetPool: (slot?: string) => call<{ agents: AgentInfo[] }>('POST', '/api/pool/reset', { slot }),
};

/** Live event stream for one run. Replays from the start, so reconnects and reloads just work. */
export function openEvents(id: string, onEvent: (e: RunEvt) => void, onEnd: () => void): () => void {
  const es = new EventSource(`${apiBase()}/api/runs/${id}/events`);
  es.addEventListener('run', (m) => onEvent(JSON.parse((m as MessageEvent).data)));
  es.addEventListener('end', () => { es.close(); onEnd(); });
  return () => es.close();
}
