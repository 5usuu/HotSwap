import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureDir } from '../core/fs-utils.mjs';
import {
  installSkillFile,
  parseGenericJsonlTranscript,
  resolveHomeDir,
  uninstallSkillFile,
} from './base.mjs';

const OPENCODE_CMD = `---
description: Inspect HotSwap handoff state, create a snapshot, or resume from .hotswap/HANDOFF.md
---
Check \`.hotswap/HANDOFF.md\` and \`.hotswap/STATE.md\`.
- If resuming: confirm the Exact Cursor and continue immediately from Next Atomic Action.
- If handing off: update \`.hotswap/STATE.md\` concisely and run \`hotswap snapshot --agent opencode\`.
`;

export const opencodeAdapter = {
  id: 'opencode',
  platformId: 'opencode',
  name: 'OpenCode',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: 'opencode',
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
    const baseDir =
      scope === 'global'
        ? path.join(resolveHomeDir(), '.config', 'opencode')
        : path.join(projectRoot, '.opencode');

    const skillPath = installSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const cmdPath = path.join(baseDir, 'command', 'hotswap.md');
    ensureDir(path.dirname(cmdPath));
    atomicWriteFile(cmdPath, OPENCODE_CMD);
    return { adapter: 'opencode', scope, skillPath, commandPath: cmdPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir =
      scope === 'global'
        ? path.join(resolveHomeDir(), '.config', 'opencode')
        : path.join(projectRoot, '.opencode');

    const removedSkill = uninstallSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const cmdPath = path.join(baseDir, 'command', 'hotswap.md');
    let removedCommand = false;
    if (fs.existsSync(cmdPath)) {
      fs.unlinkSync(cmdPath);
      removedCommand = true;
    }
    return { adapter: 'opencode', scope, removedSkill, removedCommand };
  },
};
