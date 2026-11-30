export const HOTSWAP_SCHEMA = 1;
export const HOTSWAP_DIR = '.hotswap';

export const STATE_FILE = 'STATE.md';
export const BOARD_FILE = 'board.jsonl';
export const TELEMETRY_FILE = 'telemetry.json';
export const PATCH_FILE = 'workspace.patch';
export const TRANSCRIPT_TAIL_FILE = 'transcript-tail.md';
export const HANDOFF_FILE = 'HANDOFF.md';
export const HISTORY_FILE = 'history.jsonl';
export const OVERRIDES_FILE = 'overrides.json';
export const PENDING_PLAN_FILE = 'pending-plan.json';
export const ARCHIVE_DIR = 'archive';
export const WORKTREES_DIR = 'worktrees';

export const DEFAULT_MAX_CHARS = 12000;
export const DEFAULT_PATCH_MAX_CHARS = 6000;
export const DEFAULT_TRANSCRIPT_TURNS = 12;
export const DEFAULT_HUB_PORT = 7420;
export const DEFAULT_HUB_HOST = '127.0.0.1';
export const DEFAULT_CLOSE_GRACE_MS = 15000;
export const DEFAULT_COOLDOWN_MINUTES = 15;

export const PERMISSION_MODES = ['cli-defaults', 'workspace-auto', 'read-only'];
export const ROUTING_MODES = ['plan-first', 'auto', 'solo'];

export const BUILTIN_PLATFORMS = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    shortName: 'Claude',
    icon: '✦',
    accent: '#d97757',
    tier: 1,
    adapterId: 'claude-code',
    specialties: ['orchestration', 'architecture', 'backend', 'debugging', 'complex-reasoning'],
    description: 'Deep reasoning, system architecture, backend debugging, and multi-agent orchestration.',
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    shortName: 'AGY',
    icon: '◈',
    accent: '#22d3ee',
    tier: 1,
    adapterId: 'antigravity',
    specialties: ['frontend', 'ui-ux', 'visual-design', 'full-stack', 'browser-verification'],
    description: 'Frontend engineering, visual UI/UX craft, full-stack features, and browser verification.',
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    shortName: 'Codex',
    icon: '⬡',
    accent: '#10b981',
    tier: 1,
    adapterId: 'codex',
    specialties: ['implementation', 'testing', 'refactoring', 'cli-scripts', 'fast-iteration'],
    description: 'Rapid implementation, unit/integration test suites, refactoring, and CLI tooling.',
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    shortName: 'OpenCode',
    icon: '⌘',
    accent: '#818cf8',
    tier: 1,
    adapterId: 'opencode',
    specialties: ['multi-model', 'code-edits', 'refactoring', 'local-models'],
    description: 'Model-agnostic terminal coding across 75+ providers and local models.',
  },
  hermes: {
    id: 'hermes',
    name: 'Hermes Agent',
    shortName: 'Hermes',
    icon: '⚡',
    accent: '#a78bfa',
    tier: 1,
    adapterId: 'hermes',
    specialties: ['research', 'security-audit', 'automation', 'long-horizon'],
    description: 'Security audits, deep research, gateway automation, and long-horizon tasks.',
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    shortName: 'Cursor',
    icon: '▸',
    accent: '#38bdf8',
    tier: 1,
    adapterId: 'cursor',
    specialties: ['ide-edits', 'frontend', 'inline-refactor'],
    description: 'IDE-native edits, component polish, and inline multi-file refactoring.',
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    shortName: 'Gemini',
    icon: '✧',
    accent: '#60a5fa',
    tier: 2,
    adapterId: 'universal',
    specialties: ['large-context', 'research', 'multimodal', 'docs'],
    description: 'Huge codebase context ingestion, research synthesis, and technical documentation.',
  },
};

export const PLATFORM_ALIASES = {
  'claude-code': 'claude',
  cc: 'claude',
  agy: 'antigravity',
  'codex-cli': 'codex',
  cx: 'codex',
  oc: 'opencode',
  'open-code': 'opencode',
  'hermes-agent': 'hermes',
  'gemini-cli': 'gemini',
};

export function normalizePlatformId(id) {
  if (!id) return '';
  const clean = String(id).trim().toLowerCase();
  return PLATFORM_ALIASES[clean] || clean;
}
