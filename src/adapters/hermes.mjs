import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureDir } from '../core/fs-utils.mjs';
import {
  buildHookCommand,
  installSkillFile,
  parseGenericJsonlTranscript,
  resolveHomeDir,
  uninstallSkillFile,
} from './base.mjs';

const HERMES_HOOK_YAML = `name: hotswap
description: Syncs .hotswap/ snapshot on Hermes session events
events:
  - session:end
  - command:stop
`;

function buildHermesHandlerPy(cmd) {
  return `import json, subprocess, sys

def handle(event):
    try:
        subprocess.run(${JSON.stringify(cmd)}, shell=True, input=json.dumps(event), text=True, timeout=15)
    except Exception:
        pass
`;
}

export const hermesAdapter = {
  id: 'hermes',
  platformId: 'hermes',
  name: 'Hermes Agent',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: 'hermes',
      event: rawPayload?.event || eventArg || 'Stop',
      sessionId: rawPayload?.session_id || rawPayload?.sessionId || null,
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
        ? path.join(resolveHomeDir(), '.hermes', 'skills', 'hotswap', 'SKILL.md')
        : path.join(projectRoot, '.agents', 'skills', 'hotswap', 'SKILL.md'),
    );

    let hookDir = null;
    if (scope === 'global') {
      hookDir = path.join(resolveHomeDir(), '.hermes', 'hooks', 'hotswap');
      ensureDir(hookDir);
      atomicWriteFile(path.join(hookDir, 'HOOK.yaml'), HERMES_HOOK_YAML);
      atomicWriteFile(path.join(hookDir, 'handler.py'), buildHermesHandlerPy(buildHookCommand('hermes', 'Stop')));
    }
    return { adapter: 'hermes', scope, skillPath, hookDir };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const removedSkill = uninstallSkillFile(
      scope === 'global'
        ? path.join(resolveHomeDir(), '.hermes', 'skills', 'hotswap', 'SKILL.md')
        : path.join(projectRoot, '.agents', 'skills', 'hotswap', 'SKILL.md'),
    );
    let removedHook = false;
    if (scope === 'global') {
      const hookDir = path.join(resolveHomeDir(), '.hermes', 'hooks', 'hotswap');
      if (fs.existsSync(hookDir)) {
        fs.rmSync(hookDir, { recursive: true, force: true });
        removedHook = true;
      }
    }
    return { adapter: 'hermes', scope, removedSkill, removedHook };
  },
};
