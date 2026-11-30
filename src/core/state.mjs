import fs from 'node:fs';
import path from 'node:path';
import { ARCHIVE_DIR, HOTSWAP_SCHEMA, STATE_FILE } from './constants.mjs';
import { atomicWriteFile, ensureDir, ensureHotswapDir, getHotswapDir, readTextSafe } from './fs-utils.mjs';

export const DEFAULT_STATE_SECTIONS = {
  goal: '(No active goal recorded yet)',
  cursor: `- **Current Step:** Not started\n- **Next Atomic Action:** Read repository context and define the active goal\n- **Active Files & Symbols:** (none)`,
  plan: `- [ ] Define task plan`,
  decisions: `- (none recorded yet)`,
  deadEnds: `- (none recorded yet)`,
  facts: `- (none recorded yet)`,
  verification: `- (not run yet)`,
};

export function getStatePath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), STATE_FILE);
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val === 'null' || val === '') val = null;
    else if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (/^\d+$/.test(val)) val = Number(val);
    meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

function parseSections(body) {
  const headingMap = {
    'active goal': 'goal',
    'exact cursor (resume here)': 'cursor',
    'exact cursor': 'cursor',
    'plan progress': 'plan',
    'decisions & rationale': 'decisions',
    'dead ends (do not retry)': 'deadEnds',
    'dead ends': 'deadEnds',
    'discovered codebase facts & constraints': 'facts',
    'codebase facts & constraints': 'facts',
    'verification & test status': 'verification',
  };

  const sections = { ...DEFAULT_STATE_SECTIONS };
  let currentKey = null;
  let buffer = [];

  for (const line of body.split(/\r?\n/)) {
    const h = line.match(/^#\s+(.+?)\s*$/);
    if (h) {
      if (currentKey) sections[currentKey] = buffer.join('\n').trim() || sections[currentKey];
      const normalized = h[1].toLowerCase().trim();
      currentKey = headingMap[normalized] || null;
      buffer = [];
      continue;
    }
    if (currentKey) buffer.push(line);
  }
  if (currentKey) sections[currentKey] = buffer.join('\n').trim() || sections[currentKey];
  return sections;
}

export function serializeState({ meta, sections, rawBody = null }) {
  const fullMeta = {
    hotswap_schema: HOTSWAP_SCHEMA,
    status: meta?.status || 'active',
    task_id: meta?.task_id || 'untitled-task',
    updated_at: meta?.updated_at || new Date().toISOString(),
    updated_by: meta?.updated_by || 'user',
    session_id: meta?.session_id || null,
    workspace_hash: meta?.workspace_hash || null,
  };

  const fmLines = ['---'];
  for (const [k, v] of Object.entries(fullMeta)) {
    fmLines.push(`${k}: ${v === null || v === undefined ? 'null' : v}`);
  }
  fmLines.push('---', '');

  if (rawBody && rawBody.trim()) {
    return `${fmLines.join('\n')}${rawBody.trim()}\n`;
  }

  const s = { ...DEFAULT_STATE_SECTIONS, ...(sections || {}) };
  const body = [
    '# Active Goal',
    s.goal,
    '',
    '# Exact Cursor (Resume Here)',
    s.cursor,
    '',
    '# Plan Progress',
    s.plan,
    '',
    '# Decisions & Rationale',
    s.decisions,
    '',
    '# Dead Ends (Do Not Retry)',
    s.deadEnds,
    '',
    '# Discovered Codebase Facts & Constraints',
    s.facts,
    '',
    '# Verification & Test Status',
    s.verification,
    '',
  ].join('\n');

  return `${fmLines.join('\n')}${body}`;
}

export function readState(projectRoot) {
  const filePath = getStatePath(projectRoot);
  const raw = readTextSafe(filePath, null);
  if (!raw) {
    return {
      exists: false,
      filePath,
      meta: {
        hotswap_schema: HOTSWAP_SCHEMA,
        status: 'none',
        task_id: null,
        updated_at: null,
        updated_by: null,
        session_id: null,
        workspace_hash: null,
      },
      sections: { ...DEFAULT_STATE_SECTIONS },
      body: '',
      raw: '',
    };
  }
  const { meta, body } = parseFrontmatter(raw);
  return {
    exists: true,
    filePath,
    meta,
    sections: parseSections(body),
    body,
    raw,
  };
}

export function writeState(projectRoot, updates = {}) {
  ensureHotswapDir(projectRoot);
  const current = readState(projectRoot);
  if (typeof updates.raw === 'string') {
    const parsed = parseFrontmatter(updates.raw);
    const meta = {
      ...current.meta,
      ...parsed.meta,
      ...(updates.meta || {}),
      hotswap_schema: HOTSWAP_SCHEMA,
      updated_at: updates.meta?.updated_at || new Date().toISOString(),
    };
    const serialized = serializeState({ meta, rawBody: parsed.body });
    atomicWriteFile(getStatePath(projectRoot), serialized);
    return readState(projectRoot);
  }

  const meta = {
    ...current.meta,
    ...(updates.meta || {}),
    status: updates.meta?.status || (current.exists ? current.meta.status : 'active'),
    hotswap_schema: HOTSWAP_SCHEMA,
    updated_at: updates.meta?.updated_at || new Date().toISOString(),
  };
  const sections = {
    ...current.sections,
    ...(updates.sections || {}),
  };
  const serialized = serializeState({
    meta,
    sections,
    rawBody: updates.body ?? null,
  });
  atomicWriteFile(getStatePath(projectRoot), serialized);
  return readState(projectRoot);
}

export function archiveState(projectRoot, note = null) {
  const current = readState(projectRoot);
  if (!current.exists) return { archived: false, reason: 'No active STATE.md' };

  const archived = writeState(projectRoot, {
    meta: {
      status: 'completed',
      updated_by: current.meta.updated_by || 'user',
    },
    sections: note
      ? {
          verification: `${current.sections.verification}\n- Completed note: ${note}`.trim(),
        }
      : undefined,
  });

  const archiveDir = path.join(getHotswapDir(projectRoot), ARCHIVE_DIR);
  ensureDir(archiveDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const taskSlug = String(archived.meta.task_id || 'task').replace(/[^a-zA-Z0-9_-]/g, '-');
  const archiveFile = path.join(archiveDir, `${stamp}-${taskSlug}.md`);
  fs.copyFileSync(getStatePath(projectRoot), archiveFile);

  return { archived: true, archiveFile, state: archived };
}
