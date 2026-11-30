import fs from 'node:fs';
import path from 'node:path';
import {
  buildHookCommand,
  installSkillFile,
  parseGenericJsonlTranscript,
  readOrInitJson,
  resolveHomeDir,
  uninstallSkillFile,
  writeJsonIfChanged,
} from './base.mjs';

export const antigravityAdapter = {
  id: 'antigravity',
  platformId: 'antigravity',
  name: 'Antigravity',

  normalizeHookPayload(rawPayload, eventArg) {
    const workspacePaths = Array.isArray(rawPayload?.workspacePaths) ? rawPayload.workspacePaths : [];
    return {
      agentId: 'antigravity',
      event: rawPayload?.hookEventName || eventArg || 'Stop',
      sessionId: rawPayload?.conversationId || null,
      cwd: rawPayload?.cwd || workspacePaths[0] || process.cwd(),
      transcriptPath: rawPayload?.transcriptPath || null,
      error: rawPayload?.error || null,
    };
  },

  formatHookResponse(event, context) {
    if (event === 'SessionStart') {
      if (context?.shouldInject && context?.handoffText) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: `[HotSwap Auto-Resume Brief]\n${context.handoffText}`,
                },
              },
            ],
          }),
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({}) };
    }
    if (event === 'Stop') {
      // Never block stop; just return empty decision
      return { exitCode: 0, stdout: JSON.stringify({ decision: '' }) };
    }
    return { exitCode: 0, stdout: JSON.stringify({}) };
  },

  parseTranscript(transcriptPath, maxTurns) {
    return parseGenericJsonlTranscript(transcriptPath, maxTurns);
  },

  install({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir =
      scope === 'global'
        ? path.join(resolveHomeDir(), '.gemini', 'config')
        : path.join(projectRoot, '.agents');

    const skillPath = installSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const hooksPath = path.join(baseDir, 'hooks.json');
    const hooks = readOrInitJson(hooksPath, {});

    // Antigravity hooks.json uses top-level named hook keys; SessionStart & Stop are flat handler arrays
    hooks.hotswap = {
      enabled: true,
      SessionStart: [
        {
          type: 'command',
          command: buildHookCommand('antigravity', 'SessionStart'),
          timeout: 15,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: buildHookCommand('antigravity', 'Stop'),
          timeout: 15,
        },
      ],
    };

    writeJsonIfChanged(hooksPath, hooks);
    return { adapter: 'antigravity', scope, skillPath, hooksPath };
  },

  uninstall({ scope = 'project', projectRoot = process.cwd() }) {
    const baseDir =
      scope === 'global'
        ? path.join(resolveHomeDir(), '.gemini', 'config')
        : path.join(projectRoot, '.agents');

    const removedSkill = uninstallSkillFile(path.join(baseDir, 'skills', 'hotswap', 'SKILL.md'));
    const hooksPath = path.join(baseDir, 'hooks.json');
    let removedHooks = false;
    if (fs.existsSync(hooksPath)) {
      const hooks = readOrInitJson(hooksPath, {});
      if (Object.prototype.hasOwnProperty.call(hooks, 'hotswap')) {
        delete hooks.hotswap;
        writeJsonIfChanged(hooksPath, hooks);
        removedHooks = true;
      }
    }
    return { adapter: 'antigravity', scope, removedSkill, removedHooks };
  },
};
