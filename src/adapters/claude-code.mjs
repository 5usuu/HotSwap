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

export const claudeCodeAdapter = {
  id: 'claude-code',
  platformId: 'claude',
  name: 'Claude Code',

  normalizeHookPayload(rawPayload, eventArg) {
    return {
      agentId: 'claude',
      event: rawPayload?.hook_event_name || eventArg || 'Stop',
      sessionId: rawPayload?.session_id || null,
      cwd: rawPayload?.cwd || process.cwd(),
      transcriptPath: rawPayload?.transcript_path || null,
      error: rawPayload?.error || null,
    };
  },

  formatHookResponse(event, context) {
    if (event === 'SessionStart' && context?.shouldInject && context?.handoffText) {
      // Claude Code injects stdout from exit-0 SessionStart hooks directly into context
      return {
        exitCode: 0,
        stdout: `[HotSwap Auto-Resume Brief]\n${context.handoffText}\n`,
      };
    }
    return { exitCode: 0, stdout: '' };
  },

  parseTranscript(transcriptPath, maxTurns) {
    return parseGenericJsonlTranscript(transcriptPath, maxTurns);
  },

  install({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir = scope === 'global' ? path.join(resolveHomeDir(), '.claude') : path.join(projectRoot, '.claude');
    const skillPath = installSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const settingsPath = path.join(baseDir, 'settings.json');
    const settings = readOrInitJson(settingsPath, {});
    if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};

    mergeMatcherHookEvent(settings.hooks, 'SessionStart', buildHookCommand('claude-code', 'SessionStart'));
    mergeMatcherHookEvent(settings.hooks, 'Stop', buildHookCommand('claude-code', 'Stop'));
    mergeMatcherHookEvent(settings.hooks, 'PreCompact', buildHookCommand('claude-code', 'PreCompact'));
    mergeMatcherHookEvent(settings.hooks, 'SessionEnd', buildHookCommand('claude-code', 'SessionEnd'));

    writeJsonIfChanged(settingsPath, settings);
    return { adapter: 'claude-code', scope, skillPath, hooksPath: settingsPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir = scope === 'global' ? path.join(resolveHomeDir(), '.claude') : path.join(projectRoot, '.claude');
    const removedSkill = uninstallSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const settingsPath = path.join(baseDir, 'settings.json');
    let removedHooks = false;
    if (fs.existsSync(settingsPath)) {
      const settings = readOrInitJson(settingsPath, {});
      if (settings.hooks && removeMatcherHotswapHooks(settings.hooks)) {
        if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
        writeJsonIfChanged(settingsPath, settings);
        removedHooks = true;
      }
    }
    return { adapter: 'claude-code', scope, removedSkill, removedHooks };
  },
};
