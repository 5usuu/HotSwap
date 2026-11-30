import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TRANSCRIPT_TURNS } from '../core/constants.mjs';
import {
  atomicWriteFile,
  ensureDir,
  readJsonSafe,
  readTextSafe,
  writeJsonAtomic,
} from '../core/fs-utils.mjs';
import { isCompiled, readAsset } from '../core/assets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, '../..');
export const CANONICAL_SKILL_PATH = path.join(PACKAGE_ROOT, 'skills', 'hotswap', 'SKILL.md');
export const AGENTS_SNIPPET_PATH = path.join(PACKAGE_ROOT, 'templates', 'agents-md-snippet.md');
export const HOOK_COMMAND_SIGNATURE = 'hotswap hook ';

export function getCanonicalSkillContent() {
  return readAsset('skills/hotswap/SKILL.md', '');
}

export function getAgentsSnippetContent() {
  return readAsset('templates/agents-md-snippet.md', '');
}

export function getCliBinPath() {
  return path.join(PACKAGE_ROOT, 'bin', 'hotswap.mjs');
}

export function buildHookCommand(adapterId, eventName) {
  if (isCompiled()) {
    return `"${process.execPath.replace(/\\/g, '/')}" hook ${adapterId} ${eventName}`;
  }
  const binPath = getCliBinPath().replace(/\\/g, '/');
  // Use bun if running under bun or node otherwise; allow "hotswap" if globally linked or node/bun + path
  const runtime = typeof process.versions?.bun === 'string' ? 'bun' : 'node';
  return `${runtime} "${binPath}" hook ${adapterId} ${eventName}`;
}

export function isHotswapHookCommand(cmd) {
  return typeof cmd === 'string' && /\bhotswap(?:\.mjs|\.exe)?["']?\s+hook\s+/i.test(cmd);
}

/**
 * Install the canonical SKILL.md into a target skill directory.
 */
export function installSkillFile(targetSkillFile) {
  const content = getCanonicalSkillContent();
  ensureDir(path.dirname(targetSkillFile));
  atomicWriteFile(targetSkillFile, content);
  return targetSkillFile;
}

export function uninstallSkillFile(targetSkillFile) {
  if (fs.existsSync(targetSkillFile)) {
    fs.unlinkSync(targetSkillFile);
    const parent = path.dirname(targetSkillFile);
    try {
      const remaining = fs.readdirSync(parent);
      if (remaining.length === 0) fs.rmdirSync(parent);
    } catch {
      // ignore non-empty dir
    }
    return true;
  }
  return false;
}

/**
 * Non-destructively merge a matcher-grouped hook entry (Claude / Codex style) into a hooks object.
 */
export function mergeMatcherHookEvent(hooksObj, eventName, command, matcher = undefined) {
  if (!hooksObj[eventName] || !Array.isArray(hooksObj[eventName])) {
    hooksObj[eventName] = [];
  }
  // Remove previous hotswap entries for idempotency
  hooksObj[eventName] = hooksObj[eventName].filter((group) => {
    const inner = Array.isArray(group?.hooks) ? group.hooks : [];
    const kept = inner.filter((h) => !isHotswapHookCommand(h?.command));
    if (kept.length !== inner.length) {
      group.hooks = kept;
    }
    return kept.length > 0 || !Array.isArray(group?.hooks);
  });

  const entry = {
    ...(matcher !== undefined ? { matcher } : {}),
    hooks: [{ type: 'command', command, timeout: 15 }],
  };
  hooksObj[eventName].push(entry);
}

/**
 * Remove all hotswap command hooks from a matcher-grouped hooks object while preserving user hooks.
 */
export function removeMatcherHotswapHooks(hooksObj) {
  if (!hooksObj || typeof hooksObj !== 'object') return false;
  let changed = false;
  for (const eventName of Object.keys(hooksObj)) {
    const arr = hooksObj[eventName];
    if (!Array.isArray(arr)) continue;
    const next = [];
    for (const group of arr) {
      if (Array.isArray(group?.hooks)) {
        const filtered = group.hooks.filter((h) => !isHotswapHookCommand(h?.command));
        if (filtered.length !== group.hooks.length) changed = true;
        if (filtered.length > 0) {
          next.push({ ...group, hooks: filtered });
        }
      } else if (!isHotswapHookCommand(group?.command)) {
        next.push(group);
      } else {
        changed = true;
      }
    }
    if (next.length > 0) {
      hooksObj[eventName] = next;
    } else {
      delete hooksObj[eventName];
    }
  }
  return changed;
}

export function resolveHomeDir() {
  return process.env.HOTSWAP_TEST_USER_HOME || os.homedir();
}

/**
 * Shared JSONL transcript tail extractor supporting common message/tool schemas.
 */
export function parseGenericJsonlTranscript(transcriptPath, maxTurns = DEFAULT_TRANSCRIPT_TURNS) {
  const raw = readTextSafe(transcriptPath, '');
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const out = [];

  for (const line of lines.slice(-(maxTurns * 6))) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const role = obj.role || obj.type || obj.payload?.role || obj.author || 'event';
    let text = '';

    if (typeof obj.content === 'string') {
      text = obj.content;
    } else if (typeof obj.text === 'string') {
      text = obj.text;
    } else if (typeof obj.message?.content === 'string') {
      text = obj.message.content;
    } else if (Array.isArray(obj.message?.content)) {
      text = obj.message.content
        .map((blk) => {
          if (blk.type === 'text' && blk.text) return blk.text;
          if (blk.type === 'tool_use') return `[tool:${blk.name}]`;
          if (blk.type === 'tool_result') {
            const err = blk.is_error ? 'ERR ' : '';
            const c = typeof blk.content === 'string' ? blk.content : '';
            return `[result ${err}${c.slice(0, 140)}]`;
          }
          return blk.text || '';
        })
        .filter(Boolean)
        .join(' ');
    } else if (Array.isArray(obj.content)) {
      text = obj.content.map((c) => c.text || c.name || '').filter(Boolean).join(' ');
    } else if (obj.payload?.text || obj.payload?.message) {
      text = obj.payload.text || obj.payload.message;
    } else if (obj.error) {
      text = `ERROR: ${typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error)}`;
    }

    if (text && text.trim()) {
      out.push(`- **${role}:** ${text.trim().replace(/\s+/g, ' ').slice(0, 420)}`);
    }
  }

  return out.slice(-maxTurns).join('\n');
}

export function readOrInitJson(filePath, defaultObj = {}) {
  return readJsonSafe(filePath, defaultObj) || defaultObj;
}

export function writeJsonIfChanged(filePath, data) {
  writeJsonAtomic(filePath, data);
}
