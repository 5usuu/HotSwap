import fs from 'node:fs';
import path from 'node:path';
import {
  buildHookCommand,
  installSkillFile,
  mergeMatcherHookEvent,
  parseGenericJsonlTranscript,
  readOrInitJson,
  removeMatcherHotswapHooks,
  resolveHomeDir,
  uninstallSkillFile,
  writeJsonIfChanged,
} from './base.mjs';

export const codexAdapter = {
  id: 'codex',
  platformId: 'codex',
  name: 'Codex CLI',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: 'codex',
      event: rawPayload?.hook_event_name || rawPayload?.event || eventArg || 'Stop',
      sessionId: rawPayload?.session_id || rawPayload?.thread_id || null,
      cwd: rawPayload?.cwd || process.cwd(),
      transcriptPath: rawPayload?.transcript_path || null,
      error: rawPayload?.error || null,
    };
  },

  formatHookResponse(event, context) {
    if (event === 'SessionStart' && context?.shouldInject && context?.handoffText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          continue: true,
          additionalContext: `[HotSwap Auto-Resume Brief]\n${context.handoffText}`,
        }),
      };
    }
    return { exitCode: 0, stdout: JSON.stringify({ continue: true }) };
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
    const codexDir = scope === 'global' ? path.join(resolveHomeDir(), '.codex') : path.join(projectRoot, '.codex');
    const hooksPath = path.join(codexDir, 'hooks.json');
    const hooksObj = readOrInitJson(hooksPath, {});
    if (!hooksObj.hooks || typeof hooksObj.hooks !== 'object') hooksObj.hooks = {};

    mergeMatcherHookEvent(hooksObj.hooks, 'SessionStart', buildHookCommand('codex', 'SessionStart'));
    mergeMatcherHookEvent(hooksObj.hooks, 'Stop', buildHookCommand('codex', 'Stop'));

    writeJsonIfChanged(hooksPath, hooksObj);
    return { adapter: 'codex', scope, skillPath, hooksPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const removedSkill = uninstallSkillFile(
      scope === 'global'
        ? path.join(resolveHomeDir(), '.agents', 'skills', 'hotswap', 'SKILL.md')
        : path.join(projectRoot, '.agents', 'skills', 'hotswap', 'SKILL.md'),
    );
    const codexDir = scope === 'global' ? path.join(resolveHomeDir(), '.codex') : path.join(projectRoot, '.codex');
    const hooksPath = path.join(codexDir, 'hooks.json');
    let removedHooks = false;
    if (fs.existsSync(hooksPath)) {
      const hooksObj = readOrInitJson(hooksPath, {});
      const target = hooksObj.hooks && typeof hooksObj.hooks === 'object' ? hooksObj.hooks : hooksObj;
      if (removeMatcherHotswapHooks(target)) {
        if (hooksObj.hooks && Object.keys(hooksObj.hooks).length === 0) delete hooksObj.hooks;
        writeJsonIfChanged(hooksPath, hooksObj);
        removedHooks = true;
      }
    }
    return { adapter: 'codex', scope, removedSkill, removedHooks };
  },
};
