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

const START_CMD = 'hotswap serve --exit-on-close';
const RETRY_MS = 5000;
const TIMEOUT_MS = 4000;

const HTTP_PRESETS = {
  ollama: { label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2', apiKeyEnv: '' },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', apiKeyEnv: '' },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', apiKeyEnv: 'OPENROUTER_API_KEY' },
};

// ---- Connection helpers -------------------------------------------------

const cspHits = [];
if (typeof document !== 'undefined') {
  document.addEventListener('securitypolicyviolation', (e) => {
    cspHits.push({ uri: e.blockedURI || '', directive: e.violatedDirective || e.effectiveDirective || 'connect-src', t: Date.now() });
    if (cspHits.length > 50) cspHits.shift();
  });
}

const trimBase = (u) => String(u || '').trim().replace(/\/+$/, '');

function altBase(u) {
  const b = trimBase(u);
  if (b.includes('://127.0.0.1')) return b.replace('://127.0.0.1', '://localhost');
  if (b.includes('://localhost')) return b.replace('://localhost', '://127.0.0.1');
  return null;
}

function candidateBases(u) {
  const b = trimBase(u);
  const a = altBase(b);
  return a ? [b, a] : [b];
}

class HubError extends Error {
  constructor(kind, message, status = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

async function hubRequest(base, path, { token = '', method = 'GET', body, auth = true } = {}) {
  const url = `${trimBase(base)}${path}`;
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    // Give the browser a moment to dispatch a securitypolicyviolation event.
    await new Promise((r) => setTimeout(r, 60));
    const origin = trimBase(base);
    const csp = cspHits.find((h) => h.t >= t0 - 50 && h.uri && (url.startsWith(h.uri) || h.uri.startsWith(origin)));
    if (csp) {
      throw new HubError('csp', `Blocked by this page's Content Security Policy (${csp.directive}). This host does not allow requests to ${origin}. Open the local copy (hotswap-app.html) to use the Hub.`);
    }
    if (err?.name === 'AbortError') {
      throw new HubError('timeout', `No response from ${origin} within ${TIMEOUT_MS / 1000} s.`);
    }
    throw new HubError(
      'network',
      `Network error (${err?.message || 'fetch failed'}): nothing answered at ${origin} (Hub not running / connection refused), or the browser rejected the CORS or Private Network preflight.`,
    );
  }
  clearTimeout(timer);
  let data = null;
  const raw = await res.text();
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new HubError('parse', `HTTP ${res.status}: response from ${path} is not JSON (${raw.slice(0, 80)}).`, res.status);
  }
  if (res.status === 401) {
    throw new HubError('auth', `401 Unauthorized: ${data.error || 'invalid or missing token'}. Copy a fresh token with \`hotswap token\`.`, 401);
  }
  if (!res.ok || data.ok === false) {
    throw new HubError('http', `HTTP ${res.status}: ${data.error || res.statusText || 'request failed'}`, res.status);
  }
  return data;
}

async function copyText(text, fallbackEl) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallbackEl) {
      try {
        const range = document.createRange();
        range.selectNodeContents(fallbackEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {}
    }
    return false;
  }
}

const splitList = (s) => String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

// ---- App ----------------------------------------------------------------

export default function HotSwapApp() {
  const [dark, setDark] = useState(true);
  const [hubUrl, setHubUrl] = useState(() => localStorage.getItem('hotswap_url') || 'http://127.0.0.1:7420');
  const [hubToken, setHubToken] = useState(() => localStorage.getItem('hotswap_token') || '');
  const [apiBase, setApiBase] = useState(null);
  const [hubConnected, setHubConnected] = useState(false);
  const [hubError, setHubError] = useState('');
  const [retryCount, setRetryCount] = useState(0);
  const [showHubModal, setShowHubModal] = useState(false);
  const [diag, setDiag] = useState([]);
  const [testing, setTesting] = useState(false);
  const [copied, setCopied] = useState('');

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
  const [stateDirty, setStateDirty] = useState(false);

  const [board, setBoard] = useState([]);
  const [pendingPlan, setPendingPlan] = useState(null);
  const [planDraft, setPlanDraft] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [running, setRunning] = useState(false);
  const [statusNote, setStatusNote] = useState('Standalone Mode (No localhost required)');
  const [actionError, setActionError] = useState('');

  const [editSpec, setEditSpec] = useState({ id: null, value: '' });
  const [projectForm, setProjectForm] = useState(null); // { dir, name }
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [doneForm, setDoneForm] = useState(null); // { note }
  const [customForm, setCustomForm] = useState(null);

  const esRef = useRef(null);
  const dirtyRef = useRef(false);
  const cmdRef = useRef(null);
  const connectingRef = useRef(false);

  useEffect(() => {
    dirtyRef.current = stateDirty;
  }, [stateDirty]);

  useEffect(() => {
    localStorage.setItem('hotswap_url', hubUrl);
    localStorage.setItem('hotswap_token', hubToken);
  }, [hubUrl, hubToken]);

  // Plan draft follows the pending plan; edits stay local until approval.
  useEffect(() => {
    setPlanDraft(pendingPlan?.steps ? pendingPlan.steps.map((s) => ({ ...s })) : []);
  }, [pendingPlan?.id]);

  function applyStatus(data) {
    setProjects(data.projects || []);
    setActiveProject(data.activeProject || '');
    if (data.config?.platforms) setPlatforms(Object.values(data.config.platforms));
    if (data.config?.mainAgent) setMainAgent(data.config.mainAgent);
    setPlanFirst(Boolean(data.config?.planFirst));
    setPermissionMode(data.config?.permissionMode || 'cli-defaults');
    setUsage(data.usage || {});
    setBoard(data.board || []);
    setPendingPlan(data.pendingPlan || null);
    if (data.state?.sections && !dirtyRef.current) {
      setGoal(data.state.sections.goal || '');
      setCursor(data.state.sections.cursor || '');
      setPlanText(data.state.sections.plan || '');
      setDeadEnds(data.state.sections.deadEnds || '');
    }
    setStatusNote(`Live Hub: ${data.activeProject || 'no project'}`);
  }

  function markDisconnected(err) {
    setHubConnected(false);
    setApiBase(null);
    setRunning(false);
    const msg = err?.message || String(err || 'Unknown error');
    setHubError(msg);
    setStatusNote(`Hub error: ${msg}`);
  }

  async function hubApi(path, opts = {}) {
    if (!apiBase) throw new HubError('offline', 'Local Hub is not connected.');
    return hubRequest(apiBase, path, { token: hubToken, method: opts.method || 'GET', body: opts.body });
  }

  async function syncFromHub(base = apiBase) {
    if (!base || !hubToken) return;
    try {
      const data = await hubRequest(base, `/api/status?usageScope=${usageScope}`, { token: hubToken });
      setHubConnected(true);
      setHubError('');
      applyStatus(data);
    } catch (err) {
      markDisconnected(err);
    }
  }

  // Try configured URL, then the 127.0.0.1/localhost twin. Health first, then authed status.
  async function connect() {
    if (!hubToken || connectingRef.current) return;
    connectingRef.current = true;
    let lastErr = null;
    try {
      for (const base of candidateBases(hubUrl)) {
        try {
          await hubRequest(base, '/api/health', { auth: false });
          const data = await hubRequest(base, `/api/status?usageScope=${usageScope}`, { token: hubToken });
          setApiBase(base);
          setHubConnected(true);
          setHubError('');
          setRetryCount(0);
          applyStatus(data);
          return true;
        } catch (err) {
          lastErr = err;
          if (err.kind === 'auth') break; // Hub answered; another host won't fix a bad token.
        }
      }
      setRetryCount((n) => n + 1);
      markDisconnected(lastErr);
      return false;
    } finally {
      connectingRef.current = false;
    }
  }

  // Auto-connect + retry every 5 s while a token is saved and the Hub is not live.
  useEffect(() => {
    if (!hubToken) {
      setHubConnected(false);
      setApiBase(null);
      setHubError('');
      setStatusNote('Standalone Mode (No localhost required)');
      return;
    }
    if (hubConnected) return;
    connect();
    const id = setInterval(connect, RETRY_MS);
    return () => clearInterval(id);
  }, [hubUrl, hubToken, hubConnected]);

  useEffect(() => {
    if (hubConnected) syncFromHub();
  }, [usageScope]);

  // Live events once connected.
  useEffect(() => {
    if (!hubConnected || !apiBase || !hubToken) return;
    let es;
    try {
      es = new EventSource(`${apiBase}/api/events?token=${encodeURIComponent(hubToken)}`);
    } catch (err) {
      markDisconnected(new HubError('network', `Event stream failed to open: ${err.message}`));
      return;
    }
    esRef.current = es;
    const resync = () => syncFromHub(apiBase);
    for (const evt of ['message', 'plan', 'plan:resolved', 'failover', 'usage', 'roster', 'state', 'projects']) {
      es.addEventListener(evt, resync);
    }
    es.addEventListener('turn:start', () => setRunning(true));
    es.addEventListener('turn:end', () => { setRunning(false); resync(); });
    es.addEventListener('aborted', () => { setRunning(false); resync(); });
    es.addEventListener('error', (e) => {
      if (e?.data) {
        try { setActionError(`Hub: ${JSON.parse(e.data).message}`); } catch {}
      }
    });
    // EventSource auto-reconnects silently (readyState stays CONNECTING), so probe the Hub directly.
    es.onerror = () => {
      hubRequest(apiBase, '/api/health', { auth: false }).catch((err) => {
        es.close();
        markDisconnected(new HubError(err.kind, `Lost the Hub event stream. ${err.message} Retrying every 5 s.`));
      });
    };
    return () => es.close();
  }, [hubConnected, apiBase, hubToken]);

  async function act(label, fn) {
    setActionError('');
    try {
      await fn();
    } catch (err) {
      setActionError(`${label} failed: ${err.message}`);
      if (err.kind === 'network' || err.kind === 'timeout' || err.kind === 'csp' || err.kind === 'auth') markDisconnected(err);
    }
  }

  // ---- Diagnostics --------------------------------------------------------

  async function testConnection() {
    setTesting(true);
    const steps = [];
    const push = (s) => { steps.push(s); setDiag([...steps]); };
    setDiag([]);
    let passed = false;
    for (const base of candidateBases(hubUrl)) {
      try {
        const h = await hubRequest(base, '/api/health', { auth: false });
        push({ ok: true, label: `GET ${base}/api/health`, detail: `Hub v${h.version || '?'} answered · project: ${h.activeProject || '—'} · ${h.running ? 'busy' : 'idle'}` });
      } catch (err) {
        push({ ok: false, label: `GET ${base}/api/health`, detail: err.message });
        continue;
      }
      if (!hubToken) {
        push({ ok: null, label: `GET ${base}/api/status`, detail: 'Skipped: paste the token from `hotswap token` first.' });
        break;
      }
      try {
        const s = await hubRequest(base, '/api/status?usageScope=global', { token: hubToken });
        push({ ok: true, label: `GET ${base}/api/status (Bearer)`, detail: `Token accepted · ${(s.projects || []).length} project(s) · main agent: ${s.config?.mainAgent || '—'}` });
        passed = true;
        if (trimBase(hubUrl) !== base) setHubUrl(base);
      } catch (err) {
        push({ ok: false, label: `GET ${base}/api/status (Bearer)`, detail: err.message });
      }
      break;
    }
    if (passed) {
      setApiBase(null);
      setHubConnected(false);
      await connect();
    }
    setTesting(false);
  }

  // ---- Actions ------------------------------------------------------------

  function togglePlatform(p) {
    const nextEnabled = !p.enabled;
    setPlatforms((prev) => prev.map((x) => (x.id === p.id ? { ...x, enabled: nextEnabled } : x)));
    if (hubConnected) {
      act('Toggle platform', async () => {
        await hubApi('/api/roster', { method: 'POST', body: { agentId: p.id, enabled: nextEnabled } });
        await syncFromHub();
      });
    }
  }

  function saveSpecialties(p) {
    const specialties = splitList(editSpec.value);
    setPlatforms((prev) => prev.map((x) => (x.id === p.id ? { ...x, specialties } : x)));
    setEditSpec({ id: null, value: '' });
    if (hubConnected) {
      act('Save specialties', async () => {
        await hubApi('/api/roster', { method: 'POST', body: { agentId: p.id, specialties } });
        await syncFromHub();
      });
    }
  }

  function removeCustomAgent(p) {
    if (!hubConnected) {
      setPlatforms((prev) => prev.filter((x) => x.id !== p.id));
      return;
    }
    act('Remove agent', async () => {
      await hubApi('/api/roster/custom', { method: 'DELETE', body: { id: p.id } });
      await syncFromHub();
    });
  }

  function selectMainAgent(id) {
    setMainAgent(id);
    if (hubConnected) {
      act('Switch main model', async () => {
        await hubApi('/api/roster', { method: 'POST', body: { mainAgent: id } });
        await syncFromHub();
      });
    }
  }

  function addProject() {
    const dir = projectForm?.dir?.trim();
    if (!dir) return;
    act('Add project', async () => {
      await hubApi('/api/projects', { method: 'POST', body: { dir, name: projectForm.name?.trim() || null } });
      setProjectForm(null);
      await syncFromHub();
    });
  }

  function removeProject() {
    act('Remove project', async () => {
      await hubApi('/api/projects', { method: 'DELETE', body: { dir: activeProject } });
      setConfirmRemove(false);
      await syncFromHub();
    });
  }

  function saveState() {
    const sections = { goal, cursor, plan: planText, deadEnds };
    if (!hubConnected) {
      setStateDirty(false);
      setStatusNote('Puzzle saved in this window (Standalone Mode)');
      return;
    }
    act('Save state', async () => {
      await hubApi('/api/state', { method: 'PUT', body: { sections, meta: { updated_by: 'web-ui' } } });
      setStateDirty(false);
      await syncFromHub();
    });
  }

  function resetUsage() {
    if (!hubConnected) {
      setUsage({});
      setStatusNote('Usage counters cleared (Standalone Mode)');
      return;
    }
    act('Reset usage', async () => {
      await hubApi('/api/usage/reset', { method: 'POST', body: {} });
      await syncFromHub();
    });
  }

  function markDone() {
    const note = doneForm?.note?.trim() || null;
    if (!hubConnected) {
      setBoard((prev) => [...prev, { id: String(Date.now()), ts: new Date().toISOString(), from: 'hotswap', to: ['user'], text: `Marked done${note ? `: ${note}` : ''}. Goal archived in this window.` }]);
      setCursor('Current Step: Ready\nNext Atomic Action: Define the next goal');
      setPlanText('- [ ] Define plan');
      setDeadEnds('- (none recorded)');
      setDoneForm(null);
      return;
    }
    act('Mark done', async () => {
      await hubApi('/api/done', { method: 'POST', body: { note } });
      setDoneForm(null);
      setStateDirty(false);
      await syncFromHub();
    });
  }

  function submitCustomAgent() {
    const f = customForm;
    if (!f?.id?.trim()) return;
    const def = {
      id: f.id.trim().toLowerCase(),
      name: f.name.trim() || f.id.trim(),
      icon: f.icon || '◆',
      accent: f.accent || '#f59e0b',
      specialties: splitList(f.specialties).length ? splitList(f.specialties) : ['general'],
      type: f.type,
      ...(f.type === 'cli'
        ? { command: f.command.trim(), args: f.args.trim() || '{{prompt}}' }
        : { baseUrl: f.baseUrl.trim(), model: f.model.trim(), apiKeyEnv: f.apiKeyEnv.trim() }),
    };
    if (!hubConnected) {
      setPlatforms((prev) => [...prev.filter((x) => x.id !== def.id), { ...def, shortName: def.name, enabled: true, custom: true }]);
      setCustomForm(null);
      setStatusNote(`Added @${def.id} locally. Connect the Hub to run it.`);
      return;
    }
    act('Connect custom agent', async () => {
      await hubApi('/api/roster/custom', { method: 'POST', body: def });
      setCustomForm(null);
      await syncFromHub();
    });
  }

  function approvePlan() {
    act('Approve plan', async () => {
      setRunning(true);
      await hubApi('/api/plan/approve', { method: 'POST', body: { planId: pendingPlan.id, steps: planDraft, async: true } });
    });
  }

  function dismissPlan() {
    act('Dismiss plan', async () => {
      await hubApi('/api/plan/reject', { method: 'POST', body: {} });
      await syncFromHub();
    });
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

  function copyXmlHandoff() {
    act('Copy XML Handoff', async () => {
      const text = hubConnected
        ? (await hubApi('/api/pack', { method: 'POST', body: { format: 'xml' } })).content
        : buildLocalXmlHandoff();
      const ok = await copyText(text);
      if (!ok) throw new Error('the clipboard is not available here');
      setStatusNote('Copied XML Handoff bundle to clipboard');
    });
  }

  async function copyStartCommand() {
    const ok = await copyText(START_CMD, cmdRef.current);
    setCopied(ok ? 'Copied' : 'Selected: press Ctrl+C');
    setTimeout(() => setCopied(''), 2500);
  }

  function sendMessage() {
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
    act('Send', async () => {
      setRunning(true);
      await hubApi('/api/say', { method: 'POST', body: { text, mainAgent, async: true } });
      await syncFromHub();
    });
  }

  const bg = dark ? 'bg-[#0a0a0c] text-[#ececf1]' : 'bg-[#f6f7f9] text-[#14151a]';
  const panel = dark ? 'bg-[#111115] border-[#23232d]' : 'bg-white border-[#dfe2ea]';
  const card = dark ? 'bg-[#16161c] border-[#23232d]' : 'bg-[#f1f2f6] border-[#dfe2ea]';
  const input = `w-full rounded border p-2 text-xs outline-none ${card}`;
  const enabledPlatforms = platforms.filter((p) => p.enabled);
  const sandboxHost = typeof location !== 'undefined' && location.protocol === 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? location.hostname : '';

  const hubBadge = hubConnected
    ? { text: 'Hub: Live', cls: 'border-emerald-500/40 text-emerald-400' }
    : hubToken && hubError
      ? { text: 'Hub: Error', cls: 'border-red-500/40 text-red-400' }
      : { text: 'Hub: Off', cls: 'border-amber-500/40 text-amber-400' };

  return (
    <div className={`h-screen w-full grid grid-cols-[288px_1fr] overflow-hidden text-[13px] ${bg}`}>
      {/* Sidebar: Projects + Connected Platforms */}
      <aside className={`border-r flex flex-col overflow-hidden ${panel}`}>
        <div className="p-3 border-b border-inherit space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-bold tracking-tight">⚡ HotSwap</span>
            <div className="flex items-center gap-1.5">
              <button onClick={() => setShowHubModal(true)} className={`text-[11px] px-2 py-0.5 rounded-full border ${hubBadge.cls}`}>
                {hubBadge.text}
              </button>
              <button onClick={() => setDark((d) => !d)} className="px-1.5 py-0.5 rounded border border-inherit text-xs" aria-label="Toggle light or dark">
                ◐
              </button>
            </div>
          </div>

          {hubConnected && (
            <div className="space-y-1.5">
              <div className="flex gap-1">
                <select
                  value={activeProject}
                  onChange={(e) => {
                    const dir = e.target.value;
                    act('Switch project', async () => {
                      await hubApi('/api/projects/select', { method: 'POST', body: { dir } });
                      await syncFromHub();
                    });
                  }}
                  className={`flex-1 min-w-0 rounded px-2 py-1 text-xs border ${card}`}
                >
                  {projects.length === 0 && <option value="">No projects yet</option>}
                  {projects.map((p) => (
                    <option key={p.dir} value={p.dir}>{p.name}</option>
                  ))}
                </select>
                <button title="Add project folder" onClick={() => setProjectForm({ dir: '', name: '' })} className={`w-7 rounded border text-sm ${card}`}>+</button>
                <button title="Remove selected project" disabled={!activeProject} onClick={() => setConfirmRemove(true)} className={`w-7 rounded border text-sm disabled:opacity-40 ${card}`}>−</button>
              </div>
              {projectForm && (
                <div className={`rounded border p-2 space-y-1.5 ${card}`}>
                  <input autoFocus value={projectForm.dir} onChange={(e) => setProjectForm({ ...projectForm, dir: e.target.value })} placeholder="Folder path, e.g. C:\Projects\example" className={input} />
                  <input value={projectForm.name} onChange={(e) => setProjectForm({ ...projectForm, name: e.target.value })} placeholder="Display name (optional)" className={input} />
                  <div className="flex justify-end gap-1.5">
                    <button onClick={() => setProjectForm(null)} className="px-2 py-0.5 rounded border border-inherit text-[11px]">Cancel</button>
                    <button onClick={addProject} className="px-2 py-0.5 rounded bg-indigo-600 text-white text-[11px] font-semibold">Add folder</button>
                  </div>
                </div>
              )}
              {confirmRemove && (
                <div className="rounded border border-red-500/40 bg-red-500/10 p-2 space-y-1.5 text-[11px]">
                  <div>Remove <strong>{projects.find((p) => p.dir === activeProject)?.name || activeProject}</strong> from HotSwap? The folder and its files stay on disk.</div>
                  <div className="flex justify-end gap-1.5">
                    <button onClick={() => setConfirmRemove(false)} className="px-2 py-0.5 rounded border border-inherit">Keep</button>
                    <button onClick={removeProject} className="px-2 py-0.5 rounded bg-red-600 text-white font-semibold">Remove</button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between text-[11px] opacity-80">
            <span>Usage Scope</span>
            <div className="flex gap-1">
              <button onClick={() => setUsageScope('global')} className={`px-2 py-0.5 rounded ${usageScope === 'global' ? 'bg-indigo-600 text-white' : 'border border-inherit'}`}>Global</button>
              <button onClick={() => setUsageScope('project')} className={`px-2 py-0.5 rounded ${usageScope === 'project' ? 'bg-indigo-600 text-white' : 'border border-inherit'}`}>Project</button>
              <button onClick={resetUsage} title="Reset usage counters and cooldowns" className="px-2 py-0.5 rounded border border-inherit">Reset</button>
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
          {platforms.map((p) => {
            const u = usage[p.id] || {};
            const pct = u.quotaPct ?? Math.min(100, (u.turns || 0) * 10);
            const editing = editSpec.id === p.id;
            return (
              <div key={p.id} className={`rounded-lg border p-2.5 space-y-1.5 ${card} ${p.enabled ? '' : 'opacity-50'}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold truncate">
                    <span style={{ color: p.accent }}>{p.icon}</span>
                    <span className="truncate">{p.name}</span>
                    {u.inCooldown && <span className="text-[10px] px-1.5 rounded bg-red-500/20 text-red-400">COOLDOWN</span>}
                    {p.custom && <span className="text-[10px] px-1.5 rounded bg-amber-500/15 text-amber-400">CUSTOM</span>}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button title="Edit specialties" onClick={() => setEditSpec(editing ? { id: null, value: '' } : { id: p.id, value: (p.specialties || []).join(', ') })} className="text-xs opacity-70 hover:opacity-100">✎</button>
                    {p.custom && <button title="Remove custom agent" onClick={() => removeCustomAgent(p)} className="text-xs opacity-70 hover:opacity-100">✕</button>}
                    <button
                      onClick={() => togglePlatform(p)}
                      aria-label={p.enabled ? `Turn off ${p.name}` : `Turn on ${p.name}`}
                      className={`w-8 h-4 rounded-full relative transition ${p.enabled ? 'bg-emerald-500' : 'bg-zinc-600'}`}
                    >
                      <span className={`block w-3 h-3 rounded-full bg-white absolute top-0.5 transition ${p.enabled ? 'left-4' : 'left-0.5'}`} />
                    </button>
                  </div>
                </div>
                <div className="text-[11px] opacity-70 flex justify-between">
                  <span>{u.turns || 0} turns · {u.totalTokens || 0} tok</span>
                  <span>{u.costUsd ? `$${u.costUsd.toFixed(3)}` : 'ready'}</span>
                </div>
                <div className="h-1 rounded bg-zinc-700/40 overflow-hidden">
                  <div className="h-full rounded" style={{ width: `${pct}%`, background: u.inCooldown ? '#ef4444' : p.accent }} />
                </div>
                {editing ? (
                  <div className="flex gap-1">
                    <input
                      autoFocus
                      value={editSpec.value}
                      onChange={(e) => setEditSpec({ id: p.id, value: e.target.value })}
                      onKeyDown={(e) => { if (e.key === 'Enter') saveSpecialties(p); if (e.key === 'Escape') setEditSpec({ id: null, value: '' }); }}
                      placeholder="frontend, testing, docs"
                      className={`flex-1 min-w-0 rounded border px-1.5 py-0.5 text-[11px] outline-none ${panel}`}
                    />
                    <button onClick={() => saveSpecialties(p)} className="px-2 rounded bg-indigo-600 text-white text-[11px]">Save</button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {(p.specialties || []).map((s) => (
                      <span key={s} className="text-[10px] px-1.5 py-0.5 rounded border border-inherit opacity-75">{s}</span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          <button
            onClick={() => setCustomForm({ type: 'openai-http', id: '', name: '', icon: '◆', accent: '#f59e0b', specialties: 'general', command: '', args: '{{prompt}}', ...HTTP_PRESETS.ollama })}
            className={`w-full rounded-lg border border-dashed p-2 text-xs opacity-80 hover:opacity-100 ${card}`}
          >
            + Connect Custom Agent / API
          </button>
        </div>
      </aside>

      {/* Main Control Room */}
      <main className="flex flex-col h-screen overflow-hidden min-w-0">
        <header className={`px-4 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap ${panel}`}>
          <span className={`text-xs min-w-0 ${hubToken && hubError && !hubConnected ? 'text-red-400' : 'opacity-75'}`}>
            {statusNote}
            {hubToken && !hubConnected && retryCount > 0 && <span className="opacity-70"> · retry #{retryCount}, next in 5 s</span>}
          </span>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="flex items-center gap-1 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={planFirst}
                onChange={(e) => {
                  const next = e.target.checked;
                  setPlanFirst(next);
                  if (hubConnected) {
                    act('Plan First', () => hubApi('/api/roster', { method: 'POST', body: { patch: { planFirst: next, routingMode: next ? 'plan-first' : 'auto' } } }));
                  }
                }}
              />
              Plan First
            </label>
            <select
              value={permissionMode}
              onChange={(e) => {
                const v = e.target.value;
                setPermissionMode(v);
                if (hubConnected) act('Permission mode', () => hubApi('/api/roster', { method: 'POST', body: { patch: { permissionMode: v } } }));
              }}
              className={`rounded px-2 py-1 text-xs border ${card}`}
            >
              <option value="cli-defaults">CLI Defaults</option>
              <option value="workspace-auto">Workspace Auto</option>
              <option value="read-only">Read-Only</option>
            </select>
            <button onClick={copyXmlHandoff} className={`px-2.5 py-1 rounded border text-xs ${card}`}>Copy XML Handoff</button>
            <button onClick={() => setDoneForm({ note: '' })} className={`px-2.5 py-1 rounded border text-xs ${card}`}>✓ Mark Done</button>
            {running && hubConnected && (
              <button
                onClick={() => act('Stop', () => hubApi('/api/stop', { method: 'POST', body: {} }))}
                className="px-2.5 py-1 rounded bg-red-500/20 border border-red-500/40 text-red-400 text-xs font-semibold"
              >
                ■ Stop
              </button>
            )}
          </div>
        </header>

        {actionError && (
          <div className="px-4 py-1.5 text-xs bg-red-500/10 border-b border-red-500/30 text-red-400 flex justify-between gap-2">
            <span className="min-w-0">{actionError}</span>
            <button onClick={() => setActionError('')} aria-label="Dismiss error">✕</button>
          </div>
        )}

        {doneForm && (
          <div className={`px-4 py-2 border-b flex items-center gap-2 text-xs ${card}`}>
            <span className="shrink-0">Archive this goal{hubConnected ? ' in STATE.md' : ''}:</span>
            <input autoFocus value={doneForm.note} onChange={(e) => setDoneForm({ note: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && markDone()} placeholder="Closing note (optional)" className={`flex-1 min-w-0 rounded border px-2 py-1 outline-none ${panel}`} />
            <button onClick={() => setDoneForm(null)} className="px-2 py-1 rounded border border-inherit">Cancel</button>
            <button onClick={markDone} className="px-2.5 py-1 rounded bg-emerald-600 text-white font-semibold">Mark Done</button>
          </div>
        )}

        {/* Editable Puzzle Board */}
        <section className={`p-3 border-b space-y-2 ${card}`}>
          <div className="grid grid-cols-4 gap-2.5">
            {[
              ['Active Goal', goal, setGoal, 'text-xs'],
              ['Exact Cursor', cursor, setCursor, 'font-mono text-[11px]'],
              ['Plan Progress', planText, setPlanText, 'font-mono text-[11px]'],
              ['Dead Ends (Do Not Retry)', deadEnds, setDeadEnds, 'font-mono text-[11px]'],
            ].map(([label, value, setter, cls]) => (
              <div key={label} className={`p-2 rounded border min-w-0 ${panel}`}>
                <div className="text-[10px] uppercase opacity-60 mb-1">{label}</div>
                <textarea
                  value={value}
                  onChange={(e) => { setter(e.target.value); setStateDirty(true); }}
                  className={`w-full bg-transparent outline-none resize-none h-14 ${cls}`}
                />
              </div>
            ))}
          </div>
          {stateDirty && (
            <div className="flex justify-end gap-2 text-[11px]">
              <span className="opacity-70 self-center">Unsaved puzzle edits{hubConnected ? ' (live updates paused for these fields)' : ''}</span>
              {hubConnected && <button onClick={() => { setStateDirty(false); syncFromHub(); }} className="px-2 py-0.5 rounded border border-inherit">Discard</button>}
              <button onClick={saveState} className="px-2.5 py-0.5 rounded bg-indigo-600 text-white font-semibold">{hubConnected ? 'Save to STATE.md' : 'Keep edits'}</button>
            </div>
          )}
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
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <strong>Delegation Plan: {pendingPlan.summary}</strong>
                <div className="flex gap-2">
                  <button onClick={dismissPlan} className="px-2 py-1 rounded border border-inherit text-xs">Dismiss</button>
                  <button onClick={approvePlan} className="px-2.5 py-1 rounded bg-indigo-600 text-white text-xs font-semibold">Approve &amp; Dispatch</button>
                </div>
              </div>
              {planDraft.map((s, i) => {
                const original = pendingPlan.steps?.[i]?.agent;
                const known = platforms.some((p) => p.id === s.agent);
                return (
                  <div key={s.id || i} className={`rounded border p-2 flex items-center justify-between gap-2 text-xs ${panel}`}>
                    <div className="flex items-center gap-2 min-w-0">
                      <select
                        value={s.agent}
                        onChange={(e) => setPlanDraft((prev) => prev.map((x, j) => (j === i ? { ...x, agent: e.target.value } : x)))}
                        className={`rounded border px-1.5 py-0.5 text-xs font-semibold ${card}`}
                        aria-label={`Agent for step ${i + 1}`}
                      >
                        {!known && <option value={s.agent}>@{s.agent}</option>}
                        {enabledPlatforms.map((p) => (
                          <option key={p.id} value={p.id}>@{p.id}</option>
                        ))}
                      </select>
                      <span className="min-w-0">{s.task}</span>
                      {original && original !== s.agent && <span className="text-[10px] text-amber-400 shrink-0">was @{original}</span>}
                    </div>
                    <span className="opacity-65 shrink-0">{s.parallelGroup ? `${s.mode} · ${s.parallelGroup}` : s.mode}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Main Model Icon Switcher + Input */}
        <footer className={`p-3 border-t space-y-2 ${panel}`}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] opacity-70 mr-1">Main Model:</span>
            {enabledPlatforms.map((p) => (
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
          <div className={`w-[520px] max-w-[94vw] max-h-[92vh] overflow-y-auto rounded-xl border p-4 space-y-3 ${panel}`}>
            <div className="flex items-center justify-between">
              <strong>Connect Optional Local Hub</strong>
              <button onClick={() => setShowHubModal(false)} aria-label="Close">✕</button>
            </div>
            <p className="text-xs opacity-75">
              HotSwap runs standalone with zero background server. For live CLI execution, start the Hub in a terminal:
            </p>
            <div className="flex gap-2 items-stretch">
              <code ref={cmdRef} className={`flex-1 min-w-0 block p-2 rounded border text-[11px] font-mono break-all ${card}`}>{START_CMD}</code>
              <button onClick={copyStartCommand} className="px-2.5 rounded bg-indigo-600 text-white text-xs font-semibold shrink-0">{copied || 'Copy Start Command'}</button>
            </div>
            <p className="text-[11px] opacity-60">
              This page can't start programs on your computer, so there is no Launch button: paste the command into PowerShell, then run <code>hotswap token</code> for the token.
            </p>

            <label className="block text-[11px] opacity-70" htmlFor="hub-url">Hub URL (127.0.0.1 and localhost are both tried)</label>
            <input id="hub-url" value={hubUrl} onChange={(e) => setHubUrl(e.target.value)} placeholder="http://127.0.0.1:7420" className={input} />
            <label className="block text-[11px] opacity-70" htmlFor="hub-token">Token</label>
            <input id="hub-token" type="password" autoComplete="off" value={hubToken} onChange={(e) => setHubToken(e.target.value.trim())} placeholder="Paste token from `hotswap token`" className={input} />

            {sandboxHost && (
              <p className="text-[11px] rounded border border-amber-500/40 bg-amber-500/10 text-amber-300 p-2">
                This copy runs on {sandboxHost}. Its security policy may block requests to localhost; Test Connection names the exact cause. The local file hotswap-app.html has no such limit.
              </p>
            )}

            {(diag.length > 0 || (hubError && !hubConnected)) && (
              <div className={`rounded border p-2 space-y-1.5 text-[11px] ${card}`}>
                {diag.map((d, i) => (
                  <div key={i} className="flex gap-2">
                    <span className={d.ok === true ? 'text-emerald-400' : d.ok === false ? 'text-red-400' : 'opacity-60'}>
                      {d.ok === true ? 'PASS' : d.ok === false ? 'FAIL' : 'SKIP'}
                    </span>
                    <div className="min-w-0">
                      <div className="font-mono break-all">{d.label}</div>
                      <div className="opacity-80">{d.detail}</div>
                    </div>
                  </div>
                ))}
                {diag.length === 0 && hubError && !hubConnected && (
                  <div className="text-red-400">Last error: {hubError}</div>
                )}
              </div>
            )}
            {hubConnected && <div className="text-[11px] text-emerald-400">Connected to {apiBase}</div>}

            <div className="flex justify-end gap-2 flex-wrap">
              {hubToken && (
                <button onClick={() => { setHubToken(''); setDiag([]); }} className="px-3 py-1 rounded border border-inherit text-xs">Disconnect</button>
              )}
              <button onClick={testConnection} disabled={testing} className={`px-3 py-1 rounded border text-xs disabled:opacity-50 ${card}`}>
                {testing ? 'Testing…' : 'Test Connection'}
              </button>
              <button onClick={() => { setHubConnected(false); setApiBase(null); connect(); }} disabled={!hubToken} className="px-3 py-1 rounded bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50">Connect</button>
            </div>
          </div>
        </div>
      )}

      {/* Custom Agent / API Modal */}
      {customForm && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className={`w-[520px] max-w-[94vw] max-h-[92vh] overflow-y-auto rounded-xl border p-4 space-y-3 ${panel}`}>
            <div className="flex items-center justify-between">
              <strong>Connect Custom Agent / API</strong>
              <button onClick={() => setCustomForm(null)} aria-label="Close">✕</button>
            </div>
            <div className="flex gap-1 text-xs">
              {[['openai-http', 'OpenAI-compatible HTTP'], ['cli', 'CLI command']].map(([v, l]) => (
                <button key={v} onClick={() => setCustomForm({ ...customForm, type: v })} className={`px-2.5 py-1 rounded ${customForm.type === v ? 'bg-indigo-600 text-white' : 'border border-inherit'}`}>{l}</button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input value={customForm.id} onChange={(e) => setCustomForm({ ...customForm, id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} placeholder="id (e.g. ollama-llama)" className={input} />
              <input value={customForm.name} onChange={(e) => setCustomForm({ ...customForm, name: e.target.value })} placeholder="Display name" className={input} />
              <input value={customForm.icon} onChange={(e) => setCustomForm({ ...customForm, icon: e.target.value })} placeholder="Icon" className={input} />
              <input value={customForm.accent} onChange={(e) => setCustomForm({ ...customForm, accent: e.target.value })} placeholder="#f59e0b" className={input} />
            </div>
            <input value={customForm.specialties} onChange={(e) => setCustomForm({ ...customForm, specialties: e.target.value })} placeholder="Specialties, comma-separated" className={input} />
            {customForm.type === 'openai-http' ? (
              <div className="space-y-2">
                <div className="flex gap-1 flex-wrap text-[11px]">
                  <span className="opacity-70 self-center mr-1">Preset:</span>
                  {Object.entries(HTTP_PRESETS).map(([k, p]) => (
                    <button key={k} onClick={() => setCustomForm({ ...customForm, baseUrl: p.baseUrl, model: p.model, apiKeyEnv: p.apiKeyEnv, id: customForm.id || k, name: customForm.name || p.label })} className="px-2 py-0.5 rounded border border-inherit">{p.label}</button>
                  ))}
                </div>
                <input value={customForm.baseUrl} onChange={(e) => setCustomForm({ ...customForm, baseUrl: e.target.value })} placeholder="Base URL, e.g. http://127.0.0.1:11434/v1" className={input} />
                <input value={customForm.model} onChange={(e) => setCustomForm({ ...customForm, model: e.target.value })} placeholder="Model" className={input} />
                <input value={customForm.apiKeyEnv} onChange={(e) => setCustomForm({ ...customForm, apiKeyEnv: e.target.value })} placeholder="API key environment variable (e.g. OPENROUTER_API_KEY)" className={input} />
                <p className="text-[11px] opacity-60">Enter the name of the environment variable that holds the key, never the key itself. The Hub reads it on your machine.</p>
              </div>
            ) : (
              <div className="space-y-2">
                <input value={customForm.command} onChange={(e) => setCustomForm({ ...customForm, command: e.target.value })} placeholder="Command, e.g. aider" className={input} />
                <input value={customForm.args} onChange={(e) => setCustomForm({ ...customForm, args: e.target.value })} placeholder="Arguments; {{prompt}} is replaced with the task" className={input} />
              </div>
            )}
            {!hubConnected && <p className="text-[11px] text-amber-400">Hub is off: the agent is added to this window only. Connect the Hub to save and run it.</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setCustomForm(null)} className="px-3 py-1 rounded border border-inherit text-xs">Cancel</button>
              <button
                onClick={submitCustomAgent}
                disabled={!customForm.id || (customForm.type === 'cli' ? !customForm.command.trim() : !customForm.baseUrl.trim())}
                className="px-3 py-1 rounded bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
              >
                Connect Agent
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
