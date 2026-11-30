import React, { useEffect, useMemo, useRef, useState } from 'react';

const DEFAULT_PLATFORMS = [
  { id: 'claude', name: 'Claude Code', shortName: 'Claude', icon: '✦', accent: '#d97757', enabled: true, specialties: ['orchestration', 'architecture', 'backend', 'debugging'] },
  { id: 'antigravity', name: 'Antigravity', shortName: 'AGY', icon: '◈', accent: '#22d3ee', enabled: true, specialties: ['frontend', 'ui-ux', 'visual-design', 'full-stack'] },
  { id: 'codex', name: 'Codex CLI', shortName: 'Codex', icon: '⬡', accent: '#10b981', enabled: true, specialties: ['implementation', 'testing', 'refactoring', 'cli-scripts'] },
  { id: 'opencode', name: 'OpenCode', shortName: 'OpenCode', icon: '⌘', accent: '#818cf8', enabled: true, specialties: ['multi-model', 'code-edits', 'local-models'] },
  { id: 'hermes', name: 'Hermes Agent', shortName: 'Hermes', icon: '⚡', accent: '#a78bfa', enabled: true, specialties: ['research', 'security-audit', 'automation'] },
  { id: 'cursor', name: 'Cursor', shortName: 'Cursor', icon: '▸', accent: '#38bdf8', enabled: true, specialties: ['ide-edits', 'frontend', 'inline-refactor'] },
  { id: 'gemini', name: 'Gemini CLI', shortName: 'Gemini', icon: '✧', accent: '#60a5fa', enabled: true, specialties: ['large-context', 'research', 'docs'] },
];

export default function HotSwapApp() {
  const [dark, setDark] = useState(true);
  const [hubUrl, setHubUrl] = useState(() => localStorage.getItem('hotswap_url') || 'http://127.0.0.1:7420');
  const [hubToken, setHubToken] = useState(() => localStorage.getItem('hotswap_token') || '');
  const [hubConnected, setHubConnected] = useState(false);
  const [showHubModal, setShowHubModal] = useState(false);

  const [platforms, setPlatforms] = useState(DEFAULT_PLATFORMS);
  const [mainAgent, setMainAgent] = useState('claude');
  const [planFirst, setPlanFirst] = useState(true);
  const [permissionMode, setPermissionMode] = useState('cli-defaults');
  const [usageScope, setUsageScope] = useState('global');
  const [usage, setUsage] = useState({});
  const [projects, setProjects] = useState([]);
  const [activeProject, setActiveProject] = useState('');

  const [goal, setGoal] = useState('Build and verify the active feature with zero context loss across agents.');
  const [cursor, setCursor] = useState('Current Step: Ready\nNext Atomic Action: Connect Local Hub (optional) or edit puzzle state below');
  const [planText, setPlanText] = useState('- [ ] Define plan\n- [ ] Execute via best-matched specialists');
  const [deadEnds, setDeadEnds] = useState('- (none recorded)');

  const [board, setBoard] = useState([]);
  const [pendingPlan, setPendingPlan] = useState(null);
  const [prompt, setPrompt] = useState('');
  const [running, setRunning] = useState(false);
  const [statusNote, setStatusNote] = useState('Standalone Mode (No localhost required)');
  const esRef = useRef(null);

  const headers = useMemo(() => {
    const h = { 'Content-Type': 'application/json' };
    if (hubToken) h.Authorization = `Bearer ${hubToken}`;
    return h;
  }, [hubToken]);

  async function hubApi(path, opts = {}) {
    const res = await fetch(`${hubUrl.replace(/\/+$/, '')}${path}`, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Hub request failed');
    return data;
  }

  async function syncFromHub() {
    if (!hubToken) return;
    try {
      const data = await hubApi(`/api/status?usageScope=${usageScope}`);
      setHubConnected(true);
      setStatusNote(`Live Hub: ${data.activeProject}`);
      setProjects(data.projects || []);
      setActiveProject(data.activeProject || '');
      if (data.config?.platforms) setPlatforms(Object.values(data.config.platforms));
      if (data.config?.mainAgent) setMainAgent(data.config.mainAgent);
      setPlanFirst(Boolean(data.config?.planFirst));
      setPermissionMode(data.config?.permissionMode || 'cli-defaults');
      setUsage(data.usage || {});
      setBoard(data.board || []);
      setPendingPlan(data.pendingPlan || null);
      if (data.state?.sections) {
        setGoal(data.state.sections.goal || '');
        setCursor(data.state.sections.cursor || '');
        setPlanText(data.state.sections.plan || '');
        setDeadEnds(data.state.sections.deadEnds || '');
      }
    } catch {
      setHubConnected(false);
      setStatusNote('Standalone Mode (Local Hub offline)');
    }
  }

  useEffect(() => {
    localStorage.setItem('hotswap_url', hubUrl);
    localStorage.setItem('hotswap_token', hubToken);
    if (!hubToken) {
      setHubConnected(false);
      return;
    }
    syncFromHub();
    const es = new EventSource(`${hubUrl.replace(/\/+$/, '')}/api/events?token=${encodeURIComponent(hubToken)}`);
    esRef.current = es;
    es.addEventListener('connected', () => setHubConnected(true));
    for (const evt of ['message', 'plan', 'plan:resolved', 'failover', 'usage', 'roster', 'state', 'projects']) {
      es.addEventListener(evt, () => syncFromHub());
    }
    es.addEventListener('turn:end', () => { setRunning(false); syncFromHub(); });
    es.addEventListener('aborted', () => { setRunning(false); syncFromHub(); });
    es.onerror = () => setHubConnected(false);
    return () => es.close();
  }, [hubUrl, hubToken, usageScope]);

  async function togglePlatform(p) {
    const nextEnabled = !p.enabled;
    setPlatforms((prev) => prev.map((x) => (x.id === p.id ? { ...x, enabled: nextEnabled } : x)));
    if (hubConnected) {
      await hubApi('/api/roster', { method: 'POST', body: JSON.stringify({ agentId: p.id, enabled: nextEnabled }) });
      await syncFromHub();
    }
  }

  async function selectMainAgent(id) {
    setMainAgent(id);
    if (hubConnected) {
      await hubApi('/api/roster', { method: 'POST', body: JSON.stringify({ mainAgent: id }) });
      await syncFromHub();
    }
  }

  function buildLocalXmlHandoff() {
    const rosterLines = platforms
      .filter((p) => p.enabled)
      .map((p) => `- @${p.id} (${p.name}): [${(p.specialties || []).join(', ')}]`)
      .join('\n');
    return `<hotswap_handoff schema="1" main_agent="${mainAgent}">
  <state_md>
# Active Goal
${goal}

# Exact Cursor (Resume Here)
${cursor}

# Plan Progress
${planText}

# Dead Ends (Do Not Retry)
${deadEnds}
  </state_md>
  <enabled_roster>
${rosterLines}
  </enabled_roster>
</hotswap_handoff>`;
  }

  async function copyXmlHandoff() {
    if (hubConnected) {
      const res = await hubApi('/api/pack', { method: 'POST', body: JSON.stringify({ format: 'xml' }) });
      await navigator.clipboard?.writeText(res.content);
    } else {
      await navigator.clipboard?.writeText(buildLocalXmlHandoff());
    }
    setStatusNote('Copied XML Handoff bundle to clipboard');
  }

  async function sendMessage() {
    const text = prompt.trim();
    if (!text) return;
    setPrompt('');
    if (!hubConnected) {
      setBoard((prev) => [
        ...prev,
        { id: String(Date.now()), ts: new Date().toISOString(), from: 'user', to: [mainAgent], text },
        {
          id: String(Date.now() + 1),
          ts: new Date().toISOString(),
          from: 'hotswap',
          to: ['user'],
          text: `Standalone Mode: message logged for @${mainAgent}. Start \`hotswap serve --exit-on-close\` and pair Local Hub to execute live CLIs, or click Copy XML Handoff.`,
        },
      ]);
      return;
    }
    setRunning(true);
    await hubApi('/api/say', { method: 'POST', body: JSON.stringify({ text, mainAgent, async: true }) });
    await syncFromHub();
  }

  const bg = dark ? 'bg-[#0a0a0c] text-[#ececf1]' : 'bg-[#f6f7f9] text-[#14151a]';
  const panel = dark ? 'bg-[#111115] border-[#23232d]' : 'bg-white border-[#dfe2ea]';
  const card = dark ? 'bg-[#16161c] border-[#23232d]' : 'bg-[#f1f2f6] border-[#dfe2ea]';

  return (
    <div className={`h-screen w-full grid grid-cols-[288px_1fr] overflow-hidden text-[13px] ${bg}`}>
      {/* Sidebar: Projects + Connected Platforms */}
      <aside className={`border-r flex flex-col overflow-hidden ${panel}`}>
        <div className="p-3 border-b border-inherit space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-bold tracking-tight">⚡ HotSwap</span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setShowHubModal(true)}
                className={`text-[11px] px-2 py-0.5 rounded-full border ${
                  hubConnected ? 'border-emerald-500/40 text-emerald-400' : 'border-amber-500/40 text-amber-400'
                }`}
              >
                {hubConnected ? 'Hub: Live' : 'Hub: Off'}
              </button>
              <button onClick={() => setDark((d) => !d)} className="px-1.5 py-0.5 rounded border border-inherit text-xs">
                ◐
              </button>
            </div>
          </div>

          {hubConnected && projects.length > 0 && (
            <select
              value={activeProject}
              onChange={async (e) => {
                await hubApi('/api/projects/select', { method: 'POST', body: JSON.stringify({ dir: e.target.value }) });
                await syncFromHub();
              }}
              className={`w-full rounded px-2 py-1 text-xs border ${card}`}
            >
              {projects.map((p) => (
                <option key={p.dir} value={p.dir}>{p.name}</option>
              ))}
            </select>
          )}

          <div className="flex items-center justify-between text-[11px] opacity-80">
            <span>Usage Scope</span>
            <div className="flex gap-1">
              <button onClick={() => setUsageScope('global')} className={`px-2 py-0.5 rounded ${usageScope === 'global' ? 'bg-indigo-600 text-white' : 'border border-inherit'}`}>Global</button>
              <button onClick={() => setUsageScope('project')} className={`px-2 py-0.5 rounded ${usageScope === 'project' ? 'bg-indigo-600 text-white' : 'border border-inherit'}`}>Project</button>
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
          {platforms.map((p) => {
            const u = usage[p.id] || {};
            const pct = u.quotaPct ?? Math.min(100, (u.turns || 0) * 10);
            return (
              <div key={p.id} className={`rounded-lg border p-2.5 space-y-1.5 ${card} ${p.enabled ? '' : 'opacity-50'}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold truncate">
                    <span style={{ color: p.accent }}>{p.icon}</span>
                    <span className="truncate">{p.name}</span>
                    {u.inCooldown && <span className="text-[10px] px-1.5 rounded bg-red-500/20 text-red-400">COOLDOWN</span>}
                  </div>
                  <button
                    onClick={() => togglePlatform(p)}
                    className={`w-8 h-4 rounded-full relative transition ${p.enabled ? 'bg-emerald-500' : 'bg-zinc-600'}`}
                  >
                    <span className={`block w-3 h-3 rounded-full bg-white absolute top-0.5 transition ${p.enabled ? 'left-4' : 'left-0.5'}`} />
                  </button>
                </div>
                <div className="text-[11px] opacity-70 flex justify-between">
                  <span>{u.turns || 0} turns · {u.totalTokens || 0} tok</span>
                  <span>{u.costUsd ? `$${u.costUsd.toFixed(3)}` : 'ready'}</span>
                </div>
                <div className="h-1 rounded bg-zinc-700/40 overflow-hidden">
                  <div className="h-full rounded" style={{ width: `${pct}%`, background: u.inCooldown ? '#ef4444' : p.accent }} />
                </div>
                <div className="flex flex-wrap gap-1">
                  {(p.specialties || []).map((s) => (
                    <span key={s} className="text-[10px] px-1.5 py-0.2 rounded border border-inherit opacity-75">{s}</span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Main Control Room */}
      <main className="flex flex-col h-screen overflow-hidden">
        <header className={`px-4 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap ${panel}`}>
          <span className="text-xs opacity-75">{statusNote}</span>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="flex items-center gap-1 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={planFirst}
                onChange={async (e) => {
                  const next = e.target.checked;
                  setPlanFirst(next);
                  if (hubConnected) {
                    await hubApi('/api/roster', { method: 'POST', body: JSON.stringify({ patch: { planFirst: next, routingMode: next ? 'plan-first' : 'auto' } }) });
                  }
                }}
              />
              Plan First
            </label>
            <select
              value={permissionMode}
              onChange={async (e) => {
                setPermissionMode(e.target.value);
                if (hubConnected) {
                  await hubApi('/api/roster', { method: 'POST', body: JSON.stringify({ patch: { permissionMode: e.target.value } }) });
                }
              }}
              className={`rounded px-2 py-1 text-xs border ${card}`}
            >
              <option value="cli-defaults">CLI Defaults</option>
              <option value="workspace-auto">Workspace Auto</option>
              <option value="read-only">Read-Only</option>
            </select>
            <button onClick={copyXmlHandoff} className={`px-2.5 py-1 rounded border text-xs ${card}`}>Copy XML Handoff</button>
            {running && hubConnected && (
              <button
                onClick={() => hubApi('/api/stop', { method: 'POST', body: '{}' })}
                className="px-2.5 py-1 rounded bg-red-500/20 border border-red-500/40 text-red-400 text-xs font-semibold"
              >
                ■ Stop
              </button>
            )}
          </div>
        </header>

        {/* Editable Puzzle Board */}
        <section className={`p-3 border-b grid grid-cols-3 gap-2.5 ${card}`}>
          <div className={`p-2 rounded border ${panel}`}>
            <div className="text-[10px] uppercase opacity-60 mb-1">Active Goal</div>
            <textarea value={goal} onChange={(e) => setGoal(e.target.value)} className="w-full bg-transparent text-xs outline-none resize-none h-14" />
          </div>
          <div className={`p-2 rounded border ${panel}`}>
            <div className="text-[10px] uppercase opacity-60 mb-1">Exact Cursor</div>
            <textarea value={cursor} onChange={(e) => setCursor(e.target.value)} className="w-full bg-transparent font-mono text-[11px] outline-none resize-none h-14" />
          </div>
          <div className={`p-2 rounded border ${panel}`}>
            <div className="text-[10px] uppercase opacity-60 mb-1">Plan &amp; Dead Ends</div>
            <textarea value={planText} onChange={(e) => setPlanText(e.target.value)} className="w-full bg-transparent font-mono text-[11px] outline-none resize-none h-14" />
          </div>
        </section>

        {/* Unified Multi-Agent Room */}
        <section className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {board.map((m) => (
            <div key={m.id} className={`rounded-lg border p-3 space-y-1 ${panel}`}>
              <div className="flex justify-between text-[11px] opacity-70">
                <strong>@{m.from}{m.to?.length ? ` -> ${m.to.map((t) => `@${t}`).join(', ')}` : ''}</strong>
                <span>{m.ts ? new Date(m.ts).toLocaleTimeString() : ''}</span>
              </div>
              <div className="whitespace-pre-wrap text-[13px]">{m.text}</div>
            </div>
          ))}

          {pendingPlan && (
            <div className={`rounded-lg border border-indigo-500/50 p-3 space-y-2 ${card}`}>
              <div className="flex items-center justify-between">
                <strong>Delegation Plan: {pendingPlan.summary}</strong>
                <div className="flex gap-2">
                  <button onClick={() => hubApi('/api/plan/reject', { method: 'POST', body: '{}' }).then(syncFromHub)} className="px-2 py-1 rounded border border-inherit text-xs">Dismiss</button>
                  <button onClick={() => { setRunning(true); hubApi('/api/plan/approve', { method: 'POST', body: JSON.stringify({ planId: pendingPlan.id, async: true }) }); }} className="px-2.5 py-1 rounded bg-indigo-600 text-white text-xs font-semibold">Approve &amp; Dispatch</button>
                </div>
              </div>
              {pendingPlan.steps.map((s) => (
                <div key={s.id} className={`rounded border p-2 flex items-center justify-between text-xs ${panel}`}>
                  <span><strong>@{s.agent}</strong> — {s.task}</span>
                  <span className="opacity-65">{s.parallelGroup ? `${s.mode} · ${s.parallelGroup}` : s.mode}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Main Model Icon Switcher + Input */}
        <footer className={`p-3 border-t space-y-2 ${panel}`}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] opacity-70 mr-1">Main Model:</span>
            {platforms.filter((p) => p.enabled).map((p) => (
              <button
                key={p.id}
                onClick={() => selectMainAgent(p.id)}
                className={`px-2.5 py-1 rounded-full border text-xs flex items-center gap-1 ${
                  mainAgent === p.id ? 'border-indigo-500 bg-indigo-500/20 font-semibold' : card
                }`}
              >
                <span style={{ color: p.accent }}>{p.icon}</span>
                <span>{p.shortName}</span>
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
              placeholder="Message active Main Model, or @mention specialists directly..."
              className={`flex-1 rounded-lg border p-2 text-[13px] resize-none h-11 outline-none ${card}`}
            />
            <button onClick={sendMessage} className="px-4 rounded-lg bg-indigo-600 text-white font-semibold">Send</button>
          </div>
        </footer>
      </main>

      {/* Optional On-Demand Local Hub Pairing Modal */}
      {showHubModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className={`w-[420px] max-w-[92vw] rounded-xl border p-4 space-y-3 ${panel}`}>
            <div className="flex items-center justify-between">
              <strong>Connect Optional Local Hub</strong>
              <button onClick={() => setShowHubModal(false)}>✕</button>
            </div>
            <p className="text-xs opacity-75">
              HotSwap runs standalone with zero background server. Whenever you want live CLI execution, run in your terminal:
            </p>
            <code className={`block p-2 rounded border text-xs font-mono ${card}`}>hotswap serve --exit-on-close</code>
            <input value={hubUrl} onChange={(e) => setHubUrl(e.target.value)} placeholder="http://127.0.0.1:7420" className={`w-full rounded border p-2 text-xs ${card}`} />
            <input value={hubToken} onChange={(e) => setHubToken(e.target.value)} placeholder="Paste token from `hotswap token`" className={`w-full rounded border p-2 text-xs ${card}`} />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowHubModal(false)} className="px-3 py-1 rounded border border-inherit text-xs">Close</button>
              <button onClick={() => { syncFromHub(); setShowHubModal(false); }} className="px-3 py-1 rounded bg-indigo-600 text-white text-xs font-semibold">Connect</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
