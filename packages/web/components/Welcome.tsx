'use client';
import { useState } from 'react';
import { ApiError, api, type AppState } from '../lib/api';
import { AgentTag } from './bits';
import { ThemeOptions, useTheme } from './Theme';
import { VERBOSITY_LEVELS, type Verbosity } from '../lib/derive';

/** First launch: what was found on this computer, then the few choices that matter. Saved to the same settings the terminal uses. */
export default function Welcome({ state, onDone }: { state: AppState; onDone: () => void }) {
  const { theme, set } = useTheme();
  const installed = state.agents.filter((a) => a.installed);
  const readable = installed.filter((a) => a.canRead);
  const recommendedHead = readable.find((a) => a.agent === 'claude')?.agent ?? readable[0]?.agent;
  const [ui, setUi] = useState<'web' | 'cli'>('web');
  const [head, setHead] = useState(recommendedHead ?? state.effectiveHead ?? state.config.head);
  const [style, setStyle] = useState<'unattended' | 'approve'>('unattended');
  const [verb, setVerb] = useState<Verbosity>('detailed');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');

  async function done() {
    setBusy(true); setErr('');
    try {
      await api.setConfig({ theme: theme || 'tandem', ui, autonomy: style, verbosity: verb, ...(readable.length ? { head } : {}) });
      onDone();
    } catch (e) { setErr(e instanceof ApiError ? e.message : String(e)); setBusy(false); }
  }

  return (
    <section className="welcome" aria-labelledby="welcome-h">
      <div><h2 id="welcome-h">Welcome. Let’s get you set up.</h2><p className="muted" style={{ marginTop: 6 }}>I looked around your computer. Pick a few things, change any of it later, and you’re ready.</p></div>

      <div className="field">
        <span className="lbl">Coding agents found</span>
        {installed.length ? (
          <div className="team-strip">
            {state.agents.map((a) => (
              <div key={a.agent} className={`tile ${a.installed ? '' : 'off'}`}>
                <div className="top"><AgentTag agent={a.agent} /></div>
                <span className="sub">{a.installed ? (a.slots.length > 1 ? `${a.slots.length} accounts` : 'Ready · 1 account') : 'Not installed'}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="banner warn"><span><b>None found yet.</b> Install Claude Code (<code>npm install -g @anthropic-ai/claude-code</code>), Codex (<code>npm install -g @openai/codex</code>) or AGY, and sign in once. This page notices on its own.</span></div>
        )}
      </div>

      <div className="field">
        <span className="lbl" id="theme-l">Colour theme</span>
        <div className="menu"><div className="pop" style={{ position: 'static', boxShadow: 'none', background: 'transparent', border: 0, padding: 0, gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))' }} role="group" aria-labelledby="theme-l"><ThemeOptions /></div></div>
      </div>

      <div className="field">
        <span className="lbl" id="verb-w">How much do you want to see while agents work?</span>
        <div className="seg" role="group" aria-labelledby="verb-w">
          {VERBOSITY_LEVELS.map((l) => <button key={l.id} className={verb === l.id ? 'on' : ''} aria-pressed={verb === l.id} onClick={() => setVerb(l.id)}>{l.label}{l.id === 'detailed' ? ' (recommended)' : ''}</button>)}
        </div>
        <small className="faint">{VERBOSITY_LEVELS.find((l) => l.id === verb)!.hint}. Change it any time on a run page.</small>
      </div>

      <div className="row" style={{ alignItems: 'flex-start', gap: 28 }}>
        <div className="field">
          <span className="lbl" id="ui-l">Which interface do you want by default?</span>
          <div className="seg" role="group" aria-labelledby="ui-l">
            <button className={ui === 'web' ? 'on' : ''} aria-pressed={ui === 'web'} onClick={() => setUi('web')}>Browser</button>
            <button className={ui === 'cli' ? 'on' : ''} aria-pressed={ui === 'cli'} onClick={() => setUi('cli')}>Terminal</button>
          </div>
        </div>
        <div className="field">
          <span className="lbl" id="st-l">How should it run?</span>
          <div className="seg" role="group" aria-labelledby="st-l">
            <button className={style === 'unattended' ? 'on' : ''} aria-pressed={style === 'unattended'} onClick={() => setStyle('unattended')}>On its own</button>
            <button className={style === 'approve' ? 'on' : ''} aria-pressed={style === 'approve'} onClick={() => setStyle('approve')}>Ask me first</button>
          </div>
        </div>
        {readable.length > 1 && (
          <div className="field">
            <label className="lbl" htmlFor="head-sel">Which agent plans the work?</label>
            <select id="head-sel" value={head} onChange={(e) => setHead(e.target.value)}>
              {readable.map((a) => <option key={a.agent} value={a.agent}>{a.label}{a.agent === recommendedHead ? ' (recommended)' : ''}</option>)}
            </select>
          </div>
        )}
      </div>

      {err && <div className="err" role="alert">{err}</div>}
      <div><button className="btn primary" onClick={done} disabled={busy}>{busy ? 'Saving…' : 'Start Using Tandemrun'}</button></div>
    </section>
  );
}
