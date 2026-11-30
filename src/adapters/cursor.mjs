import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureDir } from '../core/fs-utils.mjs';
import {
  buildHookCommand,
  installSkillFile,
  isHotswapHookCommand,
  parseGenericJsonlTranscript,
  readOrInitJson,
  resolveHomeDir,
  uninstallSkillFile,
  writeJsonIfChanged,
} from './base.mjs';

const CURSOR_RULE_CONTENT = `---
description: HotSwap multi-agent continuity rule. Read .hotswap/HANDOFF.md when active.
alwaysApply: true
---

If \`.hotswap/HANDOFF.md\` exists and \`.hotswap/STATE.md\` has \`status: active\` or \`status: paused\`, read \`.hotswap/HANDOFF.md\` first and resume directly from **Exact Cursor -> Next Atomic Action**. Keep \`.hotswap/STATE.md\` updated at milestones or before switching agents.
`;

export const cursorAdapter = {
  id: 'cursor',
  platformId: 'cursor',
  name: 'Cursor',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: 'cursor',
      event: rawPayload?.hook_event_name || rawPayload?.event || eventArg || 'stop',
      sessionId: rawPayload?.conversation_id || rawPayload?.session_id || null,
      cwd: rawPayload?.workspace_roots?.[0] || rawPayload?.cwd || process.cwd(),
      transcriptPath: rawPayload?.transcript_path || null,
      error: rawPayload?.error || null,
    };
  },

  formatHookResponse(event, context) {
    if ((event === 'sessionStart' || event === 'SessionStart') && context?.shouldInject && context?.handoffText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          additional_context: `[HotSwap Auto-Resume Brief]\n${context.handoffText}`,
        }),
      };
    }
    return { exitCode: 0, stdout: JSON.stringify({}) };
  },

  parseTranscript(transcriptPath, maxTurns) {
    return parseGenericJsonlTranscript(transcriptPath, maxTurns);
  },

  install({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir = scope === 'global' ? path.join(resolveHomeDir(), '.cursor') : path.join(projectRoot, '.cursor');
    const skillPath = installSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));

    let rulePath = null;
    if (scope === 'project') {
      rulePath = path.join(baseDir, 'rules', 'hotswap.mdc');
      ensureDir(path.dirname(rulePath));
      atomicWriteFile(rulePath, CURSOR_RULE_CONTENT);
    }

    const hooksPath = path.join(baseDir, 'hooks.json');
    const hooksCfg = readOrInitJson(hooksPath, { version: 1, hooks: {} });
    if (!hooksCfg.hooks || typeof hooksCfg.hooks !== 'object') hooksCfg.hooks = {};

    for (const evt of ['sessionStart', 'stop', 'sessionEnd']) {
      const existing = Array.isArray(hooksCfg.hooks[evt]) ? hooksCfg.hooks[evt] : [];
      const filtered = existing.filter((h) => !isHotswapHookCommand(h?.command));
      filtered.push({ command: buildHookCommand('cursor', evt) });
      hooksCfg.hooks[evt] = filtered;
    }

    writeJsonIfChanged(hooksPath, hooksCfg);
    return { adapter: 'cursor', scope, skillPath, rulePath, hooksPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir = scope === 'global' ? path.join(resolveHomeDir(), '.cursor') : path.join(projectRoot, '.cursor');
    const removedSkill = uninstallSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const rulePath = path.join(baseDir, 'rules', 'hotswap.mdc');
    let removedRule = false;
    if (fs.existsSync(rulePath)) {
      fs.unlinkSync(rulePath);
      removedRule = true;
    }

    const hooksPath = path.join(baseDir, 'hooks.json');
    let removedHooks = false;
    if (fs.existsSync(hooksPath)) {
      const hooksCfg = readOrInitJson(hooksPath, {});
      if (hooksCfg.hooks && typeof hooksCfg.hooks === 'object') {
        for (const evt of Object.keys(hooksCfg.hooks)) {
          if (!Array.isArray(hooksCfg.hooks[evt])) continue;
          const next = hooksCfg.hooks[evt].filter((h) => !isHotswapHookCommand(h?.command));
          if (next.length !== hooksCfg.hooks[evt].length) {
            removedHooks = true;
            if (next.length > 0) hooksCfg.hooks[evt] = next;
            else delete hooksCfg.hooks[evt];
          }
        }
        if (removedHooks) writeJsonIfChanged(hooksPath, hooksCfg);
      }
    }
    return { adapter: 'cursor', scope, removedSkill, removedRule, removedHooks };
  },
};
