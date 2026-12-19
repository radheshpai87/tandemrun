import { isValidTheme } from './theme.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AgentId } from './types.ts';
import { MODEL_RE } from './safe.ts';

export type UiMode = 'cli' | 'web';
export type Autonomy = 'unattended' | 'approve';
/** When finished work goes into the user's project by itself: never, only for brand-new (empty) projects, or always. */
export type AutoMerge = 'never' | 'new' | 'always';

export interface AgentSettings {
  /** Model name or alias passed to the agent's CLI. Empty = the CLI's own default. */
  model: string;
  /** Reasoning effort. Empty = the CLI's own default. Valid values differ per agent (see EFFORTS). */
  effort: string;
}
export interface Instructions {
  /** House rules added to every step's prompt, for every agent. */
  global: string;
  /** Extra guidance only for the head agent's planning and decisions. */
  head: string;
  /** Extra rules per agent. */
  byAgent: Record<string, string>;
}

/** Effort scales the three CLIs accept. */
export const EFFORTS: Record<AgentId, string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high'],
};

export const VERBOSITY = ['quiet', 'normal', 'detailed', 'full'] as const;
export type Verbosity = (typeof VERBOSITY)[number];
export const VERBOSITY_INFO: Record<Verbosity, { label: string; hint: string }> = {
  quiet: { label: 'Quiet', hint: 'plan, who is working, and the result' },
  normal: { label: 'Normal', hint: 'plus every action an agent takes (reading, editing, running)' },
  detailed: { label: 'Detailed', hint: 'plus what each agent says, the head’s reasoning and full step results' },
  full: { label: 'Everything', hint: 'plus command output, file edits and the agents’ thoughts' },
};
export const isVerbosity = (v: unknown): v is Verbosity => (VERBOSITY as readonly string[]).includes(v as string);

export interface TandemrunConfig {
  /** Interface. Switchable any time: `tandemrun ui cli|web`. */
  ui: UiMode;
  /** Which agent is the head/conductor. */
  head: AgentId;
  /** Which agent handles each pipeline role. */
  roles: { research: AgentId; build: AgentId; review: AgentId };
  /** unattended = run without asking (always inside worktree + sandbox). approve = ask first. */
  autonomy: Autonomy;
  /** When a successful run is merged into the project without asking. Default: only for brand-new projects. */
  autoMerge: AutoMerge;
  /** Hard per-step wall-clock limit, minutes. */
  stageTimeoutMin: number;
  /** Kill an agent that produces no output for this many minutes. */
  stallMin: number;
  /** Max read-only steps running at once (writers always run alone). */
  maxParallel: number;
  /** How many times the head may add steps after seeing results. */
  maxRounds: number;
  /** Hard cap on steps in a run, including head-added ones. */
  maxSteps: number;
  /** What the head is told each agent is good at. Phase 3 replaces these with measured scores. */
  strengths: Record<string, string>;
  /** Per-agent model + effort. Custom agents appear here once loaded (see withAgents). */
  agents: Record<string, AgentSettings>;
  instructions: Instructions;
  /** Tell the head the measured calibration scores and use them for the fallback plan. */
  useCalibration: boolean;
  /** Colour theme for the terminal and the browser: a name from theme.ts, "terminal", "system", "omarchy", or a #rrggbb accent. Empty = not chosen yet (the first run asks). */
  theme: string;
  /** Give interface work (and its review) to the agent best at design, and hold it to a design brief. */
  designRouting: boolean;
  /** How much of what the agents do and say is shown while a run goes: quiet, normal, detailed or full. */
  verbosity: Verbosity;
  /** Folders you have said agents may work in (and everything inside them). */
  trusted: string[];
  /** Ask before agents work in a folder for the first time. */
  requireTrust: boolean;
}

export const DEFAULTS: TandemrunConfig = {
  ui: 'cli',
  head: 'claude',
  roles: { research: 'codex', build: 'agy', review: 'claude' },
  autonomy: 'unattended',
  autoMerge: 'new',
  stageTimeoutMin: 15,
  stallMin: 5,
  maxParallel: 3,
  maxRounds: 2,
  maxSteps: 10,
  strengths: {
    codex: 'research, reading code, web search, analysis, comparing options. Weak at writing code.',
    agy: 'writing and fixing code, implementing features, writing tests. Weak at visual/frontend design.',
    claude: 'planning, review, frontend/UI design, tricky debugging; strong at everything.',
  },
  agents: { claude: { model: '', effort: '' }, agy: { model: '', effort: '' }, codex: { model: '', effort: '' } },
  instructions: { global: '', head: '', byAgent: { claude: '', agy: '', codex: '' } },
  useCalibration: true,
  theme: '',
  verbosity: 'detailed',
  designRouting: true,
  trusted: [],
  requireTrust: true,
};

/** Deep-merge saved settings over the defaults so older config files keep working. */
function withDefaults(raw: any): TandemrunConfig {
  const d = DEFAULTS;
  return {
    ...d, ...raw,
    verbosity: isVerbosity(raw?.verbosity) ? raw.verbosity : d.verbosity,
    roles: { ...d.roles, ...(raw?.roles ?? {}) },
    strengths: { ...d.strengths, ...(raw?.strengths ?? {}) },
    agents: Object.fromEntries([...new Set([...Object.keys(d.agents), ...Object.keys(raw?.agents ?? {})])].map((a) => [a, { model: '', effort: '', ...(d.agents[a] ?? {}), ...(raw?.agents?.[a] ?? {}) }])),
    instructions: { ...d.instructions, ...(raw?.instructions ?? {}), byAgent: { ...d.instructions.byAgent, ...(raw?.instructions?.byAgent ?? {}) } },
  };
}

/** The project used to be called Foundry (briefly Musterd): move an old folder over once, so nobody loses settings or scores. */
const LEGACY_NAMES = ['foundry', 'musterd'];
function adoptLegacy(dir: string): string {
  if (basename(dir) !== 'tandemrun' || existsSync(dir)) return dir;
  for (const name of LEGACY_NAMES) {
    const old = join(dirname(dir), name);
    if (!existsSync(old)) continue;
    try { renameSync(old, dir); } catch { /* read-only or busy: start fresh */ }
    break;
  }
  return dir;
}
export function configDir(): string {
  return process.env.TANDEMRUN_HOME ?? adoptLegacy(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'tandemrun'));
}
export function dataDir(): string {
  return process.env.TANDEMRUN_DATA ?? adoptLegacy(join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tandemrun'));
}
const configPath = () => join(configDir(), 'config.json');

export function loadConfig(): TandemrunConfig {
  try {
    return withDefaults(JSON.parse(readFileSync(configPath(), 'utf8')));
  } catch { return withDefaults({}); }
}

export function saveConfig(c: TandemrunConfig): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(c, null, 2) + '\n');
}

export function setConfig(patch: Partial<TandemrunConfig>): TandemrunConfig {
  const next = { ...loadConfig(), ...patch };
  saveConfig(next);
  return next;
}

const BUILTIN_IDS = ['claude', 'agy', 'codex'];

/** Which agents exist and which effort values each accepts (built-ins plus loaded custom agents). */
export interface KnownAgents { ids: string[]; efforts: Record<string, string[]> }
export const BUILTIN_KNOWN: KnownAgents = { ids: BUILTIN_IDS, efforts: EFFORTS };

/** Validate an untrusted config patch (from the browser). Only known keys, sane ranges. */
export function validateConfigPatch(raw: unknown, current: TandemrunConfig, known: KnownAgents = BUILTIN_KNOWN): { ok: true; value: Partial<TandemrunConfig> } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'body must be an object' };
  const r = raw as Record<string, unknown>;
  const out: Partial<TandemrunConfig> = {};
  const num = (k: string, min: number, max: number) => {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error(`${k} must be a number between ${min} and ${max}`);
    return Math.floor(v);
  };
  try {
    for (const k of Object.keys(r)) {
      switch (k) {
        case 'ui': if (r.ui !== 'cli' && r.ui !== 'web') throw new Error('ui must be "cli" or "web"'); out.ui = r.ui; break;
        case 'head': if (!known.ids.includes(r.head as string)) throw new Error('unknown head agent'); out.head = r.head as AgentId; break;
        case 'autonomy': if (r.autonomy !== 'unattended' && r.autonomy !== 'approve') throw new Error('autonomy must be "unattended" or "approve"'); out.autonomy = r.autonomy; break;
        case 'autoMerge': if (r.autoMerge !== 'never' && r.autoMerge !== 'new' && r.autoMerge !== 'always') throw new Error('autoMerge must be "never", "new" or "always"'); out.autoMerge = r.autoMerge; break;
        case 'designRouting': if (typeof r.designRouting !== 'boolean') throw new Error('designRouting must be true or false'); out.designRouting = r.designRouting; break;
        case 'verbosity': if (!isVerbosity(r.verbosity)) throw new Error('verbosity must be "quiet", "normal", "detailed" or "full"'); out.verbosity = r.verbosity; break;
        case 'roles': {
          const ro = r.roles as Record<string, unknown>;
          const next = { ...current.roles };
          for (const role of ['research', 'build', 'review'] as const)
            if (ro && role in ro) { if (!known.ids.includes(ro[role] as string)) throw new Error(`unknown agent for role ${role}`); next[role] = ro[role] as AgentId; }
          out.roles = next; break;
        }
        case 'theme': if (typeof r.theme !== 'string' || !isValidTheme(r.theme)) throw new Error('theme must be a theme name, "terminal", "system", "omarchy" or a #rrggbb colour'); out.theme = r.theme; break;
        case 'requireTrust': if (typeof r.requireTrust !== 'boolean') throw new Error('requireTrust must be true or false'); out.requireTrust = r.requireTrust; break;
        case 'trusted': {
          if (!Array.isArray(r.trusted) || r.trusted.length > 500 || r.trusted.some((p) => typeof p !== 'string' || !p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p) || p.length > 1000)) throw new Error('trusted must be a list of absolute folder paths');
          out.trusted = [...new Set(r.trusted as string[])]; break;
        }
        case 'useCalibration': if (typeof r.useCalibration !== 'boolean') throw new Error('useCalibration must be true or false'); out.useCalibration = r.useCalibration; break;
        case 'agents': {
          const a = r.agents as Record<string, any>;
          const next = structuredClone(current.agents);
          for (const id of Object.keys(a ?? {})) {
            if (!known.ids.includes(id)) throw new Error(`unknown agent "${id}"`);
            const v = a[id] ?? {};
            const cur = (next[id] ??= { model: '', effort: '' });
            if ('model' in v) {
              if (typeof v.model !== 'string' || (v.model !== '' && !MODEL_RE.test(v.model))) throw new Error(`invalid model name for ${id}`);
              cur.model = v.model;
            }
            if ('effort' in v) {
              const allowed = known.efforts[id] ?? [];
              if (typeof v.effort !== 'string' || (v.effort !== '' && !allowed.includes(v.effort))) throw new Error(allowed.length ? `effort for ${id} must be one of: ${allowed.join(', ')} (or empty for default)` : `${id} has no effort setting`);
              cur.effort = v.effort;
            }
          }
          out.agents = next; break;
        }
        case 'strengths': {
          const st = r.strengths as Record<string, unknown>;
          const next = { ...current.strengths };
          for (const id of Object.keys(st ?? {})) {
            if (!known.ids.includes(id)) throw new Error(`unknown agent "${id}"`);
            if (typeof st[id] !== 'string' || (st[id] as string).length > 600) throw new Error(`strengths for ${id} must be text up to 600 characters`);
            next[id] = (st[id] as string).trim();
          }
          out.strengths = next; break;
        }
        case 'instructions': {
          const ins = r.instructions as any;
          const next = structuredClone(current.instructions);
          const text = (v: unknown, max: number, what: string) => { if (typeof v !== 'string' || v.length > max) throw new Error(`${what} must be text up to ${max} characters`); return v.trim(); };
          if (ins && 'global' in ins) next.global = text(ins.global, 4000, 'house rules');
          if (ins && 'head' in ins) next.head = text(ins.head, 2000, 'head guidance');
          for (const id of Object.keys(ins?.byAgent ?? {})) {
            if (!known.ids.includes(id)) throw new Error(`unknown agent "${id}"`);
            next.byAgent[id] = text(ins.byAgent[id], 2000, `${id} rules`);
          }
          out.instructions = next; break;
        }
        case 'stageTimeoutMin': out.stageTimeoutMin = num(k, 1, 240); break;
        case 'stallMin': out.stallMin = num(k, 1, 120); break;
        case 'maxParallel': out.maxParallel = num(k, 1, 8); break;
        case 'maxRounds': out.maxRounds = num(k, 0, 5); break;
        case 'maxSteps': out.maxSteps = num(k, 2, 30); break;
        default: throw new Error(`unknown setting "${k}"`);
      }
    }
  } catch (e) { return { ok: false, error: (e as Error).message }; }
  return { ok: true, value: out };
}

/** Safe accessors: custom agents may not have an entry until they have been configured. */
export const agentSettings = (cfg: TandemrunConfig, id: string): AgentSettings => cfg.agents[id] ?? { model: '', effort: '' };
export const agentRules = (cfg: TandemrunConfig, id: string): string => cfg.instructions.byAgent[id] ?? '';

/** Pick the head agent that will actually run: the configured head if it is installed and can read, otherwise the first installed agent that can read (or configuredHead if none are). */
export function effectiveHead(configuredHead: AgentId, installed: AgentId[], canRead: (id: AgentId) => boolean = () => true): AgentId {
  if (installed.includes(configuredHead) && canRead(configuredHead)) return configuredHead;
  return installed.find(canRead) ?? configuredHead;
}
