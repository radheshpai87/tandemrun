import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { arch, cpus, homedir, hostname, platform, release, totalmem, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  configDir, detectAll, detectTestCmd, effectiveHead, isTrusted, loadConfig, loadRegistry, matchingPreset, PRESETS, readOmarchyTheme, repoStatus, setConfig, Store, THEMES, trustFolder, VERBOSITY, VERBOSITY_INFO, type TandemrunConfig, type Verbosity,
} from '@tandemrun/core';
import { guard, readLine, select, type Item } from './input.ts';
import { agentc, box, c, clip, cols, currentTheme, logo, mark, paintWith, sessionHints, setTheme, spin, swatches, tilde, vlen } from './ui.ts';

interface RunReportLite { id: string; branch: string; base: string; ok: boolean; cancelled?: boolean | undefined; merged?: { into: string } | undefined; changedFiles: string[] }
export interface ShellDeps {
  version: string;
  execRun(task: string, repo: string, test: string | undefined, x?: { signal?: AbortSignal | undefined; approve?: ((plan: { steps: unknown[] }) => Promise<boolean>) | undefined; fromBranch?: string | undefined; context?: string | undefined }): Promise<RunReportLite | null>;
  switchToWeb(): Promise<unknown>;
  cleanups: (() => void | Promise<void>)[];
}

/** Existing `tandemrun <name>` commands: run as-is, so everything in the CLI works from inside the session. */
const PASS = ['agents', 'pool', 'runs', 'show', 'doctor', 'config', 'scores', 'presets', 'ping', 'calibrate', 'agent', 'init', 'service', 'merge'];
const LOCAL: Record<string, string> = {
  menu: 'the main menu (Tab on an empty line)', help: 'what you can do here', new: 'forget the conversation; the next message starts fresh',
  cd: 'change project or folder', projects: 'list git projects nearby', settings: 'change settings', theme: 'change the colours', verbosity: 'how much of the agents’ work you see', preset: 'fast, balanced or thorough', ui: 'terminal or browser',
  trust: 'trust this folder so agents may work here', setup: 'turn this folder into a git project', welcome: 'run the first-time setup again',
  diff: 'show what the last run changed', merge: 'put the last run’s work into your project', runs: 'recent runs', show: 'steps and timeline of a run',
  agents: 'detected agents and accounts', pool: 'account health', doctor: 'check your setup', config: 'show or change a setting', scores: 'measured agent scores',
  ping: 'send each agent a test message', calibrate: 'measure the agents', agent: 'manage custom agents', init: 'create .tandemrun.json here', service: 'run in the background',
  test: 'how the work is checked', web: 'open the browser interface', clear: 'clear the screen', exit: 'leave',
};
const NAMES = Object.keys(LOCAL).sort();
/** Typed as-is, these run as real shell commands. Deliberately leaves out words that are also plain English ("make", "test", "code", "find"…). */
const SHELL_WORDS = new Set(['git', 'gh', 'ls', 'll', 'la', 'cat', 'pwd', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno', 'python', 'python3', 'pip', 'pip3', 'pytest', 'cargo', 'rustc', 'docker', 'kubectl', 'grep', 'rg', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'echo', 'vim', 'nvim', 'nano', 'curl', 'wget', 'which', 'whoami', 'env', 'sudo', 'kill', 'ps', 'df', 'du']);

/** Is this line a real shell command (git status, npm test…) rather than a request for the agents? Plain English like "make a site" is never a command. */
export function looksLikeShellCommand(line: string): boolean {
  const first = line.trim().split(/\s+/)[0] ?? '';
  return SHELL_WORDS.has(first) || first.startsWith('./') || /^\w+=\S/.test(first);
}

const words = (line: string): string[] => { const out: string[] = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m; while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]!); return out; };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const expand = (p: string, base: string) => resolve(base, p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
const subdirs = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => join(dir, d.name)); } catch { return []; } };
const projectsIn = (dir: string) => subdirs(dir).filter((p) => existsSync(join(p, '.git')));
/** Repos nested below `dir` (two levels): used to refuse turning a folder of projects into one project. */
function nestedRepos(dir: string): string[] {
  const hits: string[] = [];
  for (const a of subdirs(dir)) { if (existsSync(join(a, '.git'))) hits.push(a); else for (const b of subdirs(a)) if (existsSync(join(b, '.git'))) hits.push(b); }
  return hits;
}

// ---- what this machine is (for the welcome panel)
function osName(): string {
  try { const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readFileSync('/etc/os-release', 'utf8')); if (m) return m[1]!; } catch { /* not linux */ }
  return `${platform()} ${arch()}`;
}
const first = (cmd: string, args: string[]) => new Promise<string>((res) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }); let s = ''; const t = setTimeout(() => { p.kill(); res(''); }, 2500);
  p.stdout.on('data', (d) => { s += d; }); p.on('error', () => { clearTimeout(t); res(''); }); p.on('close', () => { clearTimeout(t); res(/\d+\.\d+(?:\.\d+)?/.exec(s)?.[0] ?? ''); });
});

export async function startShell(d: ShellDeps): Promise<void> {
  sessionHints();
  let repo = resolve(process.cwd());
  let prevDir = repo;
  let testOverride: string | undefined;                                // undefined = auto-detect
  let last: { report: RunReportLite; task: string } | null = null;     // the conversation so far
  let armedExit = 0; let hinted = false;
  const cfg = (): TandemrunConfig => loadConfig();

  // history: only what was typed in the main box (menu answers never go in)
  const histFile = join(configDir(), 'shell-history');
  let history: string[] = [];
  try { history = readFileSync(histFile, 'utf8').split('\n').filter(Boolean).slice(-300); } catch { /* first session */ }
  const remember = (line: string) => {
    if (history[history.length - 1] === line) return;
    history.push(line); try { appendFileSync(histFile, line.replace(/\n/g, ' ') + '\n'); } catch { /* history is a nicety */ }
  };

  const root = () => repoStatus(repo).root ?? repo;
  const branchOf = () => { const s = repoStatus(repo); return s.isRepo ? s.branch ?? 'detached' : null; };
  const testsLabel = () => testOverride !== undefined ? (testOverride || 'none') : (repoStatus(repo).root ? detectTestCmd(repoStatus(repo).root!) ?? 'none found' : '—');
  const themeLabel = () => { const s = cfg().theme; const t = currentTheme(); return s === 'system' ? 'System (terminal colours)' : s.startsWith('#') ? `Custom ${s}` : t.label; };

  // ---- the welcome panel (neofetch style): the rings on the left, this machine and this project on the right
  async function panel() {
    const conf = cfg(); const st = repoStatus(repo); const reg = loadRegistry(); const det = await detectAll(reg.adapters);
    const head = effectiveHead(conf.head, det.filter((a) => a.slots.length).map((a) => a.agent), (id) => Boolean(reg.adapters[id]?.meta.canRead));
    const bins: Record<string, string> = { claude: 'claude', codex: 'codex', agy: 'agy' };
    const vers = await Promise.all(det.map((a) => (a.slots.length && bins[a.agent] ? first(bins[a.agent]!, ['--version']) : Promise.resolve(''))));
    const gitV = await first('git', ['--version']);
    const key = (k: string) => c.accent(k.padEnd(9));
    const title = `${c.b(c.accent(userInfo().username))}${c.dim('@')}${c.b(c.accent(hostname().split('.')[0]!))}`;
    const trust = isTrusted(root(), conf);
    const right: string[] = [title, c.dim('─'.repeat(Math.min(34, vlen(title) + 14))),
      `${key('OS')}${osName()}`,
      `${key('Shell')}${basename(process.env.SHELL ?? 'sh')}${c.dim(' · ' + (process.env.TERM_PROGRAM ?? process.env.TERM ?? 'terminal'))}`,
      `${key('Runtime')}node ${process.version.slice(1)}${gitV ? c.dim(' · git ' + gitV) : ''}`,
      `${key('Machine')}${cpus().length} cores${c.dim(' · ' + Math.round(totalmem() / 1024 ** 3) + ' GB memory')}`,
      '',
      `${key('Project')}${c.b(tilde(repo))}${st.isRepo ? c.dim('  ' + (st.branch ?? 'detached') + (st.dirty ? ' · uncommitted changes (never touched)' : '')) : c.warn('  not a git project yet')}`,
      `${key('Trust')}${trust ? c.ok('✔ trusted') : c.warn('not trusted yet') + c.dim('  /trust')}`,
      `${key('Tests')}${testsLabel()}`,
      `${key('Style')}${conf.autonomy === 'approve' ? 'asks before running a plan' : 'runs on its own'}${c.dim(' · ' + (conf.autoMerge === 'always' ? 'merges automatically' : conf.autoMerge === 'never' ? 'you merge' : 'merges new projects'))}`,
      `${key('Theme')}${themeLabel()}`,
      `${key('Detail')}${VERBOSITY_INFO[conf.verbosity].label}${c.dim('  /verbosity')}`,
      '', c.accent('Agents'),
      ...det.map((a, i) => {
        const n = a.slots.length;
        const meta = n ? `${vers[i] ? c.dim('v' + vers[i]) + '  ' : ''}${c.dim(n === 1 ? '1 account' : `${n} accounts`)}${a.agent === head ? c.accent('  head') : ''}` : c.dim('not installed');
        return `  ${n ? c.ok('●') : c.bad('○')} ${n ? agentc(a.agent.padEnd(7)) : c.dim(a.agent.padEnd(7))} ${meta}`;
      }),
      '', swatches()];
    const W = cols() - 1;
    const left = cols() >= 92 ? mark(30, 8) : [];
    const lines: string[] = [];
    if (left.length) {
      const pad = Math.max(0, Math.floor((right.length - left.length) / 2));
      for (let i = 0; i < right.length; i++) lines.push((left[i - pad] ?? ' '.repeat(30)) + '   ' + right[i]!);
    } else lines.push(...right);
    console.log(box(lines, { title: `${c.accent('◆')} ${c.b('tandem')} ${c.dim('· ' + basename(repo))}`, width: W + 1, tone: c.accent }));
    if (!det.some((a) => a.slots.length)) console.log(c.warn('\n  No coding agents found yet.') + c.dim('  Install Claude Code, Codex or AGY and sign in once; Tandemrun notices on its own.'));
    if (!st.isRepo || !st.hasCommit) {
      const near = [...projectsIn(repo), ...projectsIn(dirname(repo))].length;
      console.log(c.warn('\n  This folder isn’t a git project with a commit yet.') + c.dim(near ? '  /cd lists the ones nearby, or /setup makes this one.' : '  /setup makes it one, or /cd to a project.'));
    }
  }
  async function welcome(clear = true) {
    if (clear) process.stdout.write('\x1b[2J\x1b[3J\x1b[H');   // the session takes the whole terminal
    console.log('\n' + logo());
    console.log(c.dim(`\n  ${d.version}  ·  one head agent coordinating Claude Code, AGY and Codex\n`));
    await panel();
    console.log(`\n  ${c.dim('Type what you want built · / for commands · ! for a shell command · Tab for the menu')}`);
  }

  // ---- small helpers for questions
  const ask = async (title: string, placeholder = ''): Promise<string> => (await readLine({ ctx: () => c.b(title), hint: () => c.dim('Enter to confirm · Esc to cancel'), placeholder, history: [], suggest: () => [] })) ?? '';
  const choose = (title: string, items: Item[], o: Parameters<typeof select>[2] = {}) => select(title, items, o);
  const self = (args: string[]) => new Promise<void>((res) => {
    const p = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], { cwd: repo, stdio: 'inherit' });
    p.on('exit', () => res()); p.on('error', () => res());
  });
  const lastId = (given?: string) => given ?? last?.report.id ?? new Store().listRuns(1)[0]?.id;
  const swatch = (hex: string) => paintWith(hex)('██');

  // ---- trust
  async function ensureTrusted(): Promise<boolean> {
    const conf = cfg(); const dir = root();
    if (isTrusted(dir, conf)) return true;
    console.log('\n' + box([
      `${c.b(tilde(dir))}`, '',
      'Tandemrun’s agents will read and edit files in this folder.',
      'Edits happen on a separate git branch in a hidden worktree, and nothing',
      'reaches your files until you merge (new, empty projects are merged for you).', '',
      c.dim('Only trust folders you recognise. Trusting a folder also covers the folders inside it.'),
    ], { title: c.warn('◆ Do you trust this folder?'), tone: c.warn }));
    const v = await choose('Trust this folder?', [{ value: 'yes', label: 'Yes, trust it', hint: 'agents may work here' }, { value: 'no', label: 'No, just look around', hint: 'you can still browse and use commands' }], { initial: 'yes' });
    if (v === 'yes') { trustFolder(dir); console.log(c.ok('  ✔ ') + `Trusted ${c.b(tilde(dir))}`); return true; }
    console.log(c.dim('  Not trusted. Tasks will not run here until you use /trust.')); return false;
  }

  // ---- themes and the first-run wizard
  async function pickTheme(): Promise<string | undefined> {
    const before = cfg().theme || 'tandem'; const omarchy = readOmarchyTheme();
    const items: Item[] = [
      { value: 'terminal', label: 'Terminal colours', hint: 'uses your terminal’s own colours, so it follows its theme' },
      ...Object.values(THEMES).filter((t) => !t.ansi).map((t) => ({ value: t.name, label: `${swatch(t.accent)} ${t.label}`, hint: t.blurb })),
      ...(omarchy ? [{ value: 'omarchy', label: `${swatch(omarchy.accent)} Omarchy · ${omarchy.name}`, hint: 'matches your Omarchy theme' }] : []),
      { value: 'custom', label: 'Custom colour…', hint: 'any #rrggbb accent' },
    ];
    const v = await choose('Choose a colour theme', items, { initial: before, onMove: (x) => { if (x !== 'custom') setTheme(x); }, footer: '↑↓ preview · Enter choose · Esc keep the current one' });
    if (!v) { setTheme(before); return undefined; }
    if (v === 'custom') {
      const hex = (await ask('Accent colour (like #ff6b35)', '#')).trim();
      if (!/^#[0-9a-fA-F]{6}$/.test(hex)) { console.log(c.dim('  That is not a #rrggbb colour. Theme unchanged.')); setTheme(before); return undefined; }
      setTheme(hex); return hex;
    }
    setTheme(v); return v;
  }
  async function settingsMenu() {
    const conf = cfg();
    const reg = loadRegistry();
    const det = await detectAll(reg.adapters);
    const head = effectiveHead(conf.head, det.filter((a) => a.slots.length).map((a) => a.agent), (id) => Boolean(reg.adapters[id]?.meta.canRead));
    const key = await choose('Settings', [
      { value: 'theme', label: 'Colour theme', hint: themeLabel() },
      { value: 'preset', label: 'Preset', hint: matchingPreset(conf) ?? 'customised' },
      { value: 'head', label: 'Head agent', hint: head },
      { value: 'autonomy', label: 'Run style', hint: conf.autonomy === 'approve' ? 'asks before running a plan' : 'runs on its own' },
      { value: 'automerge', label: 'Merging', hint: conf.autoMerge === 'always' ? 'automatic' : conf.autoMerge === 'never' ? 'you merge' : 'automatic for new projects' },
      { value: 'verbosity', label: 'How much I see', hint: VERBOSITY_INFO[conf.verbosity].label },
      { value: 'ui', label: 'Interface', hint: conf.ui === 'web' ? 'browser' : 'terminal' },
      { value: 'trust', label: 'Folder trust', hint: conf.requireTrust ? 'asks before agents work in a new folder' : 'off' },
    ]);
    if (!key) return;
    if (key === 'theme') return themeMenu();
    if (key === 'preset') return presetMenu();
    if (key === 'verbosity') return verbosityMenu();
    if (key === 'trust') { setConfig({ requireTrust: !conf.requireTrust }); console.log(c.dim(`  Folder trust is now ${conf.requireTrust ? 'off' : 'on'}.`)); return; }
    const opts: Record<string, Item[]> = {
      head: det.filter((a) => a.slots.length && reg.adapters[a.agent]?.meta.canRead !== false).map((a) => ({ value: a.agent, label: a.agent })),
      autonomy: [{ value: 'unattended', label: 'Runs on its own', hint: 'recommended' }, { value: 'approve', label: 'Asks before running a plan' }],
      automerge: [{ value: 'new', label: 'Merge new projects automatically', hint: 'recommended' }, { value: 'always', label: 'Always merge finished work' }, { value: 'never', label: 'Never: I merge myself' }],
      ui: [{ value: 'cli', label: 'Terminal' }, { value: 'web', label: 'Browser' }],
    };
    const v = await choose(key === 'ui' ? 'Interface' : key === 'head' ? 'Head agent' : key === 'autonomy' ? 'Run style' : 'Merging', opts[key]!);
    if (!v) return;
    if (key === 'ui') setConfig({ ui: v as 'cli' | 'web' }); else await self(['config', key, v]);
    console.log(c.ok('  ✔ ') + 'Saved.');
  }
  /** quiet / normal / detailed / full: what a run prints while it works. */
  async function pickVerbosity(initial: Verbosity): Promise<Verbosity | undefined> {
    return (await choose('How much do you want to see while agents work?', VERBOSITY.map((v) => ({ value: v, label: VERBOSITY_INFO[v].label, hint: VERBOSITY_INFO[v].hint + (v === 'detailed' ? '  (recommended)' : '') })), { initial })) as Verbosity | undefined;
  }
  async function verbosityMenu() { const v = await pickVerbosity(cfg().verbosity); if (v) { setConfig({ verbosity: v }); console.log(c.ok('  ✔ ') + `You will see: ${VERBOSITY_INFO[v].label.toLowerCase()}. ${c.dim('Applies from the next run.')}`); } }
  async function themeMenu() { const v = await pickTheme(); if (v) { setConfig({ theme: v }); console.log(c.ok('  ✔ ') + `Theme: ${themeLabel()}`); } }
  async function presetMenu() {
    const cur = matchingPreset(cfg());
    const v = await choose('Choose a preset', Object.entries(PRESETS).map(([name, p]) => ({ value: name, label: `${name}${name === cur ? '  ✔' : ''}`, hint: p.description })), { initial: cur ?? 'balanced' });
    if (v) await self(['preset', v]);
  }

  /** First launch (and /welcome): theme, interface, head agent, run style and trust, once the agents have been detected. */
  async function wizard() {
    process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    console.log('\n' + logo()); console.log(c.dim(`\n  ${d.version}  ·  welcome! A quick setup, about 20 seconds. You can change everything later with /settings.\n`));
    const reg = loadRegistry();
    const det = (await detectAll(reg.adapters)).filter((a) => a.slots.length);
    const readableDet = det.filter((a) => reg.adapters[a.agent]?.meta.canRead !== false);
    await panel();
    const patch: Partial<TandemrunConfig> = {};
    const theme = await pickTheme(); patch.theme = theme ?? 'tandem'; if (!theme) setTheme('tandem');
    const ui = await choose('Which interface do you want when you type `tandemrun`?', [{ value: 'cli', label: 'Terminal', hint: 'this interactive session' }, { value: 'web', label: 'Browser', hint: 'opens a web page (`tandemrun web`)' }], { initial: 'cli' });
    if (ui) patch.ui = ui as 'cli' | 'web';
    if (readableDet.length > 1) {
      const rec = readableDet.find((a) => a.agent === 'claude') ?? readableDet[0]!;
      const head = await choose('Which agent should plan the work (the head)?', readableDet.map((a) => ({ value: a.agent, label: a.agent, hint: a.agent === rec.agent ? 'recommended: strongest planner' : (a.slots.length > 1 ? `${a.slots.length} accounts` : '') })), { initial: rec.agent });
      if (head) patch.head = head;
    } else if (readableDet.length === 1) patch.head = readableDet[0]!.agent;
    const style = await choose('How should it run?', [{ value: 'unattended', label: 'On its own', hint: 'recommended: always in an isolated worktree, you review before it reaches your files' }, { value: 'approve', label: 'Ask me before each plan runs' }], { initial: 'unattended' });
    if (style) patch.autonomy = style as 'unattended' | 'approve';
    patch.verbosity = (await pickVerbosity('detailed')) ?? 'detailed';
    setConfig(patch);
    await ensureTrusted();
    console.log('\n' + c.ok('  ✔ ') + 'All set. ' + c.dim('/settings changes any of this, /welcome runs it again.'));
    await new Promise((r) => setTimeout(r, 700));
  }

  // ---- changing folders
  async function changeDir(arg: string | undefined) {
    let to: string | undefined;
    if (arg === '-') to = prevDir;
    else if (arg) to = expand(arg, repo);
    else {
      const seen = new Set<string>(); const items: Item[] = [];
      const add = (list: string[], where: string) => { for (const p of list) if (!seen.has(p) && p !== repo) { seen.add(p); items.push({ value: p, label: basename(p), hint: `${where}  ${tilde(dirname(p))}` }); } };
      add(projectsIn(repo), 'here'); add(projectsIn(dirname(repo)), 'beside'); add(projectsIn(join(homedir(), 'Projects')), '~/Projects'); add(projectsIn(homedir()), '~');
      items.unshift({ value: '..', label: '..', hint: 'one folder up' }); items.push({ value: '~type', label: 'Type a path…', hint: '' });
      const v = await choose('Change project', items);
      if (!v) return;
      to = v === '~type' ? expand((await ask('Folder', '~/Projects/…')).trim() || '.', repo) : v === '..' ? dirname(repo) : v;
    }
    if (!isDir(to)) { console.log(c.bad(`  no such folder: ${tilde(to)}`)); return; }
    prevDir = repo; repo = to; last = null; testOverride = undefined;
    try { process.chdir(to); } catch { /* keep going */ }
    await welcome(false);
    await ensureTrusted();
  }
  function projects() {
    const seen = new Set<string>(); let n = 0;
    for (const [name, list] of [['here', projectsIn(repo)], ['beside this folder', projectsIn(dirname(repo))], ['~/Projects', projectsIn(join(homedir(), 'Projects'))]] as const) {
      const fresh = list.filter((p) => !seen.has(p) && p !== repo); if (!fresh.length) continue;
      console.log('\n  ' + c.dim(name));
      for (const p of fresh.slice(0, 40)) { seen.add(p); n++; console.log(`  ${c.accent('•')}  ${basename(p)}${c.dim('  ' + tilde(dirname(p)))}`); }
    }
    console.log(n ? c.dim('\n  /cd opens a picker.') : c.dim('\n  No git projects found nearby. /cd <path> to go somewhere else.'));
  }
  function setup() {
    const st = repoStatus(repo);
    if (st.isRepo && st.hasCommit) { console.log(c.dim('  This folder is already a git project.')); return; }
    const inner = nestedRepos(repo);
    if (inner.length) { console.log(c.warn(`  This looks like a folder of projects (${inner.length} git projects inside, e.g. ${basename(inner[0]!)}), not one project.`) + c.dim('\n  /cd lets you pick one. I won’t run git init here.')); return; }
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=Tandemrun', '-c', 'user.email=tandemrun@localhost', ...a], { cwd: repo, encoding: 'utf8' });
    if (!st.isRepo) g('init', '-q', '-b', 'main');
    g('add', '-A');
    const r = g('commit', '-q', '--allow-empty', '-m', 'Initial snapshot');
    console.log(r.status === 0 ? c.ok('  ✔ ') + 'This folder is now a git project with a first snapshot.' : c.bad('  could not create the snapshot: ' + (r.stderr || '').trim().split('\n')[0]));
  }

  // ---- running things
  async function doTask(text: string) {
    if (!(await detectAll()).some((a) => a.slots.length)) {
      console.log('\n' + box([
        'No coding agents found on this computer. Tandemrun coordinates agents you already have.', '',
        `${c.b('Claude Code')}  npm install -g @anthropic-ai/claude-code   ${c.dim('then run: claude')}`,
        `${c.b('Codex')}        npm install -g @openai/codex               ${c.dim('then run: codex')}`,
        `${c.b('AGY')}          install AGY, then run: agy`, '',
        c.dim('Sign in once in each, then type your request again: no restart needed. /doctor checks everything.'),
      ], { title: c.warn('◆ Nothing to work with yet'), tone: c.warn })); return;
    }
    if (!(await ensureTrusted())) return;
    const abort = new AbortController();
    const release = guard(() => { spin.stop(); console.log(c.dim('\n  stopping the run…')); abort.abort(); });
    const cont = last;
    if (cont) console.log(c.dim(`  continuing: ${clip(cont.task.replace(/\s+/g, ' '), 80)}   (/new to start fresh)`));
    try {
      const report = await d.execRun(text, repo, testOverride, {
        signal: abort.signal,
        approve: async (plan) => { release(); const v = await choose(`Run this plan (${plan.steps.length} steps)?`, [{ value: 'yes', label: 'Yes, run it' }, { value: 'no', label: 'No, cancel' }], { initial: 'yes' }); return v === 'yes'; },
        ...(cont ? { context: cont.task.slice(0, 600), ...(cont.report.merged ? {} : { fromBranch: cont.report.branch }) } : {}),
      });
      if (report) {
        last = { report, task: text };
        console.log(c.dim(report.merged ? '\n  Your files are in place. Keep typing to build on them.' : report.changedFiles.length ? '\n  /diff to look · /merge to keep it · or keep typing to change it further.' : '\n  Keep typing to try again or continue.'));
      }
    } catch (e) { spin.stop(); console.error(c.bad((e as Error).message)); }
    spin.stop(); release();
  }

  async function mainMenu() {
    const v = await choose('What would you like to do?', [
      { value: 'cd', label: 'Change project', hint: tilde(repo) }, { value: 'runs', label: 'Recent runs' }, { value: 'settings', label: 'Settings' }, { value: 'theme', label: 'Colour theme', hint: themeLabel() }, { value: 'verbosity', label: 'How much I see', hint: VERBOSITY_INFO[cfg().verbosity].label },
      { value: 'doctor', label: 'Check my setup' }, { value: 'agents', label: 'Agents and accounts' }, { value: 'web', label: 'Open the browser interface' }, { value: 'trust', label: 'Trust this folder' },
      { value: 'help', label: 'Help' }, { value: 'exit', label: 'Leave' },
    ]);
    if (v) await handle('/' + v);
  }
  function help() {
    console.log('\n' + c.b('Talk to it') + c.dim('\n  Just type what you want built. After a run, the next message continues it. ↑ brings back what you typed before.'));
    console.log(c.b('\nShortcuts') + c.dim('\n  /       a live list of commands (↑↓ to choose, Enter to run, Tab to fill in)\n  !       run a shell command in the project folder (the box changes colour)\n  Tab     on an empty line, the main menu\n  Ctrl-C  stops a run · press twice at the prompt to leave'));
    console.log(c.b('\nRun anything') + c.dim('\n  git, npm, ls, node, python, docker… typed as-is run in the project folder. cd changes folder.'));
    console.log(c.b('\nCommands'));
    for (const n of NAMES) console.log(`  ${c.accent(('/' + n).padEnd(12))} ${c.dim(LOCAL[n]!)}`);
    console.log();
  }

  async function handle(raw: string) {
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith('!')) { console.log(c.dim('$ ' + line.slice(1).trim())); spawnSync(process.env.SHELL || 'sh', ['-c', line.slice(1)], { cwd: repo, stdio: 'inherit' }); return; }
    if (!line.startsWith('/')) {
      const w = words(line); const head = w[0]!;
      if (w.length === 1 && ['exit', 'quit', ':q'].includes(head)) return void (await leave());
      if (head === 'cd') return changeDir(w[1]);
      if (head === 'tandemrun' || head === 'tr') return self(w.slice(1));
      if (looksLikeShellCommand(line)) {
        console.log(c.dim('$ ' + line));
        if (!hinted) { hinted = true; console.log(c.dim('  (ran as a shell command. For an agent task, phrase it as a request; ! forces a command.)')); }
        spawnSync(process.env.SHELL || 'sh', ['-c', line], { cwd: repo, stdio: 'inherit' }); return;
      }
      return doTask(line);
    }
    const [cmd, ...args] = words(line.slice(1));
    switch (cmd) {
      case 'menu': return mainMenu();
      case 'help': case '?': return help();
      case 'exit': case 'quit': return void (await leave());
      case 'clear': return welcome(true);
      case 'new': last = null; console.log(c.dim('  Fresh start.')); return;
      case 'web': await leave(false); return void (await d.switchToWeb());
      case 'cd': return changeDir(args[0]);
      case 'projects': return projects();
      case 'setup': return setup();
      case 'welcome': await wizard(); return welcome(true);
      case 'trust': await ensureTrusted(); return;
      case 'settings': case 'set': return settingsMenu();
      case 'theme': { if (args[0]) { const t = args[0]; setTheme(t); setConfig({ theme: t }); console.log(c.ok('  ✔ ') + `Theme: ${themeLabel()}`); return; } return themeMenu(); }
      case 'verbosity': case 'detail': {
        if (args[0]) return self(['verbosity', args[0]]);
        return verbosityMenu();
      }
      case 'preset': return args[0] ? self(['preset', args[0]]) : presetMenu();
      case 'ui': if (args[0]) return self(['ui', args[0]]); { const v = await choose('Interface', [{ value: 'cli', label: 'Terminal' }, { value: 'web', label: 'Browser' }]); if (v) { setConfig({ ui: v as 'cli' | 'web' }); console.log(c.ok('  ✔ ') + `Saved. ${c.dim(v === 'web' ? '`tandemrun` now opens the browser.' : '`tandemrun` now opens this session.')}`); } return; }
      case 'test': {
        const v = args.join(' ');
        if (!v) { console.log(`  tests: ${testsLabel()}`); return; }
        testOverride = v === 'auto' ? undefined : v === 'none' ? '' : v; console.log(c.dim(`  tests set to ${v}`)); return;
      }
      case 'diff': {
        const id = lastId(args[0]); const run = id ? new Store().getRun(id) : undefined;
        if (!run?.base) { console.log(c.dim('  No run to show. Run something first.')); return; }
        if (run.status === 'merged' || run.status === 'discarded') { console.log(c.dim(`  That run is ${run.status}; its changes are in your project's history.`)); return; }
        spawnSync('git', ['--no-pager', 'diff', '--stat', '--color=always', run.base, run.branch], { cwd: run.repo, stdio: 'inherit' });
        spawnSync('git', ['--no-pager', 'diff', '--color=always', run.base, run.branch], { cwd: run.repo, stdio: 'inherit' });
        return;
      }
      case 'merge': {
        const id = lastId(args[0]); if (!id) { console.log(c.dim('  Nothing to merge yet.')); return; }
        await self(['merge', id]);
        if (last?.report.id === id) last = null;
        return;
      }
      default:
        if (cmd && PASS.includes(cmd)) return self([cmd, ...args]);
        console.log(c.bad(`  unknown command /${cmd ?? ''}`) + c.dim('  — type / to see them all'));
    }
  }

  let closing = false;
  async function leave(say = true): Promise<void> {
    if (closing) return; closing = true;
    spin.stop();
    for (const fn of d.cleanups) { try { await fn(); } catch { /* keep going */ } }
    if (say) console.log(c.dim('\nbye'));
    process.exit(0);
  }
  process.removeAllListeners('SIGINT');
  process.on('SIGINT', () => { /* raw mode turns Ctrl-C into a key; this only fires for child commands, which handle it themselves */ });
  process.on('SIGTERM', () => void leave());

  // live list while typing "/" (and folder names after "cd ")
  const suggest = (line: string): Item[] => {
    if (line.startsWith('/') && !line.includes(' ')) {
      const q = line.slice(1).toLowerCase();
      const hits = NAMES.filter((n) => n.startsWith(q)).concat(NAMES.filter((n) => !n.startsWith(q) && (n.includes(q) || LOCAL[n]!.toLowerCase().includes(q))));
      return hits.map((n) => ({ value: '/' + n, label: '/' + n, hint: LOCAL[n] }));
    }
    const m = /^((?:\/cd|cd)\s+)(.*)$/.exec(line);
    if (m) {
      const typed = m[2]!; const full = expand(typed || '.', repo);
      const base = !typed || typed.endsWith('/') ? full : dirname(full); const stem = !typed || typed.endsWith('/') ? '' : basename(full);
      const head = !typed || typed.endsWith('/') ? typed : typed.slice(0, typed.length - stem.length);
      return subdirs(base).map((p) => basename(p)).filter((n) => n.startsWith(stem)).slice(0, 40).map((n) => ({ value: m[1]! + head + n + '/', label: n + '/', hint: '', fill: true }));
    }
    return [];
  };

  if (!cfg().theme) await wizard(); else setTheme(cfg().theme);
  await welcome(true);
  if (!isTrusted(root(), cfg()) && repoStatus(repo).isRepo) await ensureTrusted();

  for (;;) {
    const line = await readLine({
      ctx: () => { const b = branchOf(); return [c.b(basename(repo) || '/'), b ? c.accent(b) : c.warn('not a git project'), last ? c.dim(`continuing "${clip(last.task.replace(/\s+/g, ' '), 30)}"`) : ''].filter(Boolean).join(c.dim(' · ')); },
      hint: () => c.dim('/ commands · ! shell · Tab menu'),
      placeholder: last ? 'Ask for a change, or press / for commands' : 'Describe what you want built…',
      history, suggest,
    });
    if (line === null) return void (await leave());
    if (line === '\x03') { const now = Date.now(); if (now - armedExit < 3000) return void (await leave()); armedExit = now; console.log(c.dim('  (press Ctrl-C again, or type /exit, to leave)')); continue; }
    armedExit = 0;
    if (line === '/menu') { await mainMenu(); continue; }
    if (line.trim()) remember(line);
    try { await handle(line); } catch (e) { spin.stop(); console.error(c.bad(String((e as Error).message ?? e))); }
  }
}
