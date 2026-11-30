import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, readTextSafe } from '../core/fs-utils.mjs';
import {
  getAgentsSnippetContent,
  installSkillFile,
  parseGenericJsonlTranscript,
  resolveHomeDir,
  uninstallSkillFile,
} from './base.mjs';

const FENCE_START = '<!-- hotswap:start -->';
const FENCE_END = '<!-- hotswap:end -->';

function upsertFencedBlock(filePath, block) {
  const existing = readTextSafe(filePath, '') || '';
  const cleanBlock = block.trim();
  const fenceRegex = /<!-- hotswap:start -->[\s\S]*?<!-- hotswap:end -->/g;

  let next;
  if (fenceRegex.test(existing)) {
    next = existing.replace(fenceRegex, cleanBlock);
  } else {
    const sep = existing.trim().length > 0 ? '\n\n' : '';
    next = `${existing.trimEnd()}${sep}${cleanBlock}\n`;
  }
  atomicWriteFile(filePath, next);
}

function removeFencedBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const existing = readTextSafe(filePath, '');
  if (!existing || !existing.includes(FENCE_START)) return false;
  const cleaned = existing
    .replace(/\n*<!-- hotswap:start -->[\s\S]*?<!-- hotswap:end -->\n*/g, '\n')
    .trim();
  if (!cleaned) {
    fs.unlinkSync(filePath);
  } else {
    atomicWriteFile(filePath, cleaned + '\n');
  }
  return true;
}

export const universalAdapter = {
  id: 'universal',
  platformId: 'gemini',
  name: 'Universal (AGENTS.md / Gemini CLI / Windsurf / Cline / Copilot)',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: rawPayload?.agent || 'universal',
      event: rawPayload?.event || eventArg || 'Stop',
      sessionId: rawPayload?.session_id || null,
      cwd: rawPayload?.cwd || process.cwd(),
      transcriptPath: rawPayload?.transcript_path || null,
      error: rawPayload?.error || null,
    };
  },

  formatHookResponse(_event, _context) {
    return { exitCode: 0, stdout: '' };
  },

  parseTranscript(transcriptPath, maxTurns) {
    return parseGenericJsonlTranscript(transcriptPath, maxTurns);
  },

  install({ scope = 'project', projectRoot = process.cwd() }) {
    const skillPath = installSkillFile(
      scope === 'global'
        ? path.join(resolveHomeDir(), '.agents', 'skills', 'hotswap', 'SKILL.md')
        : path.join(projectRoot, '.agents', 'skills', 'hotswap', 'SKILL.md'),
    );

    const snippet = getAgentsSnippetContent();
    let agentsMdPath = null;
    if (scope === 'project') {
      agentsMdPath = path.join(projectRoot, 'AGENTS.md');
      upsertFencedBlock(agentsMdPath, snippet);
    } else {
      const geminiSkill = installSkillFile(path.join(resolveHomeDir(), '.gemini', 'skills', 'hotswap', 'SKILL.md'));
      agentsMdPath = path.join(resolveHomeDir(), '.gemini', 'GEMINI.md');
      upsertFencedBlock(agentsMdPath, snippet);
      return { adapter: 'universal', scope, skillPath, extraSkillPath: geminiSkill, agentsMdPath };
    }

    return { adapter: 'universal', scope, skillPath, agentsMdPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const removedSkill = uninstallSkillFile(
      scope === 'global'
        ? path.join(resolveHomeDir(), '.agents', 'skills', 'hotswap', 'SKILL.md')
        : path.join(projectRoot, '.agents', 'skills', 'hotswap', 'SKILL.md'),
    );
    let removedAgentsMd = false;
    if (scope === 'project') {
      removedAgentsMd = removeFencedBlock(path.join(projectRoot, 'AGENTS.md'));
    } else {
      uninstallSkillFile(path.join(resolveHomeDir(), '.gemini', 'skills', 'hotswap', 'SKILL.md'));
      removedAgentsMd = removeFencedBlock(path.join(resolveHomeDir(), '.gemini', 'GEMINI.md'));
    }
    return { adapter: 'universal', scope, removedSkill, removedAgentsMd };
  },
};
