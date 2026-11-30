import { antigravityAdapter } from './antigravity.mjs';
import { claudeCodeAdapter } from './claude-code.mjs';
import { codexAdapter } from './codex.mjs';
import { cursorAdapter } from './cursor.mjs';
import { hermesAdapter } from './hermes.mjs';
import { opencodeAdapter } from './opencode.mjs';
import { universalAdapter } from './universal.mjs';

export const ADAPTERS = {
  'claude-code': claudeCodeAdapter,
  antigravity: antigravityAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  opencode: opencodeAdapter,
  hermes: hermesAdapter,
  universal: universalAdapter,
};

const ALIASES = {
  claude: 'claude-code',
  cc: 'claude-code',
  agy: 'antigravity',
  cx: 'codex',
  oc: 'opencode',
  gemini: 'universal',
  windsurf: 'universal',
  cline: 'universal',
  copilot: 'universal',
  agents: 'universal',
};

export function getAdapter(id) {
  if (!id) return null;
  const key = String(id).trim().toLowerCase();
  return ADAPTERS[key] || ADAPTERS[ALIASES[key]] || null;
}

export function listAdapters() {
  return Object.values(ADAPTERS);
}

export function resolveAdapterList(agentsArg) {
  if (!agentsArg || agentsArg === 'all') {
    return listAdapters();
  }
  const names = Array.isArray(agentsArg) ? agentsArg : String(agentsArg).split(',');
  const out = [];
  const seen = new Set();
  for (const raw of names) {
    const adapter = getAdapter(raw);
    if (!adapter) {
      throw new Error(`Unknown adapter "${raw.trim()}". Available: ${Object.keys(ADAPTERS).join(', ')}`);
    }
    if (!seen.has(adapter.id)) {
      seen.add(adapter.id);
      out.push(adapter);
    }
  }
  return out;
}
