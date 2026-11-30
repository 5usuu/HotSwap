import { getAdapter } from '../adapters/index.mjs';
import { getEffectiveConfig } from './config.mjs';
import { findProjectRoot, readTextSafe } from './fs-utils.mjs';
import { registerProject } from './projects.mjs';
import { captureSnapshot } from './snapshot.mjs';
import { readState } from './state.mjs';
import { compileHandoff } from './compiler.mjs';
import path from 'node:path';
import { HANDOFF_FILE } from './constants.mjs';
import { getHotswapDir } from './fs-utils.mjs';

/**
 * Process any agent lifecycle hook deterministically and fail-safely.
 * Never throws so an agent's execution loop is never broken by HotSwap.
 */
export function processAgentHook({ adapterId, eventArg, rawStdin }) {
  const adapter = getAdapter(adapterId);
  if (!adapter) {
    return { exitCode: 0, stdout: '' };
  }

  let parsedPayload = {};
  if (rawStdin && rawStdin.trim()) {
    try {
      parsedPayload = JSON.parse(rawStdin);
    } catch {
      parsedPayload = {};
    }
  }

  try {
    const normalized = adapter.normalizeHookPayload(parsedPayload, eventArg);
    const projectRoot = findProjectRoot(normalized.cwd || process.cwd());
    const eventLower = String(normalized.event || '').toLowerCase();

    if (eventLower === 'sessionstart') {
      const state = readState(projectRoot);
      const isActive = state.exists && (state.meta.status === 'active' || state.meta.status === 'paused');
      const sameSession =
        normalized.sessionId && state.meta.session_id && normalized.sessionId === state.meta.session_id;
      const sameAgent =
        state.meta.updated_by && normalized.agentId && state.meta.updated_by === normalized.agentId && !sameSession;

      // Auto-inject when there is an active/paused task from another session or another agent
      const shouldInject = Boolean(isActive && (!sameSession || sameAgent || !state.meta.session_id));
      let handoffText = '';
      if (shouldInject) {
        const config = getEffectiveConfig(projectRoot);
        handoffText = compileHandoff(projectRoot, { config }) ||
          readTextSafe(path.join(getHotswapDir(projectRoot), HANDOFF_FILE), '') || '';
      }
      return adapter.formatHookResponse(normalized.event, { shouldInject, handoffText });
    }

    // Stop / PreCompact / SessionEnd / unknown -> capture mechanical snapshot
    registerProject(projectRoot);
    captureSnapshot({
      projectRoot,
      agentId: normalized.agentId,
      sessionId: normalized.sessionId,
      event: normalized.event,
      transcriptPath: normalized.transcriptPath,
      parseTranscript: adapter.parseTranscript,
      error: normalized.error,
    });

    return adapter.formatHookResponse(normalized.event, { shouldInject: false });
  } catch {
    return adapter.formatHookResponse(eventArg || 'Stop', { shouldInject: false });
  }
}
