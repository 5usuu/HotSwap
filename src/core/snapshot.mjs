import path from 'node:path';
import {
  DEFAULT_TRANSCRIPT_TURNS,
  HISTORY_FILE,
  PATCH_FILE,
  TELEMETRY_FILE,
  TRANSCRIPT_TAIL_FILE,
  normalizePlatformId,
} from './constants.mjs';
import { getEffectiveConfig } from './config.mjs';
import {
  appendJsonl,
  atomicWriteFile,
  ensureHotswapDir,
  getHotswapDir,
  readJsonSafe,
  readJsonl,
  readTextSafe,
  writeJsonAtomic,
} from './fs-utils.mjs';
import { getGitSnapshot } from './git.mjs';
import { redactSecrets } from './redact.mjs';
import { readState } from './state.mjs';
import { getUsageSummary } from './usage.mjs';
import { compileHandoff } from './compiler.mjs';

export function getTelemetryPath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), TELEMETRY_FILE);
}

export function getHistoryPath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), HISTORY_FILE);
}

export function computeFreshness(state, gitSnap) {
  if (!state?.exists) {
    return { status: 'NO_COGNITIVE_STATE', reason: 'STATE.md has not been created yet.' };
  }
  if (state.meta.status === 'completed') {
    return { status: 'COMPLETED', reason: 'Current task is marked completed.' };
  }
  if (!state.meta.workspace_hash) {
    return { status: 'FRESH', reason: 'Cognitive checkpoint present (no prior workspace hash recorded).' };
  }
  if (state.meta.workspace_hash !== gitSnap.workspaceHash) {
    return {
      status: 'STALE_AFTER_EDITS',
      reason: `Workspace changed after STATE.md was updated (${state.meta.workspace_hash} -> ${gitSnap.workspaceHash}). Reconcile with workspace.patch & transcript-tail.md.`,
    };
  }
  return { status: 'FRESH', reason: 'STATE.md matches current workspace state.' };
}

/**
 * Fallback generic JSONL transcript tail extractor when no adapter-specific parser is passed.
 */
export function defaultParseTranscript(transcriptPath, maxTurns = DEFAULT_TRANSCRIPT_TURNS) {
  const raw = readTextSafe(transcriptPath, '');
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-(maxTurns * 4));
  const items = [];

  for (const line of tail) {
    try {
      const obj = JSON.parse(line);
      const role = obj.role || obj.type || obj.author || obj.sender || 'event';
      const content =
        typeof obj.content === 'string'
          ? obj.content
          : typeof obj.text === 'string'
            ? obj.text
            : typeof obj.message?.content === 'string'
              ? obj.message.content
              : Array.isArray(obj.message?.content)
                ? obj.message.content.map((c) => c.text || c.name || '').filter(Boolean).join(' ')
                : obj.error
                  ? `ERROR: ${obj.error}`
                  : '';
      if (content && content.trim()) {
        items.push(`- **${role}:** ${content.trim().replace(/\s+/g, ' ').slice(0, 400)}`);
      }
    } catch {
      // ignore non-JSON line
    }
  }
  return items.slice(-maxTurns).join('\n');
}

export function readTelemetry(projectRoot) {
  return readJsonSafe(getTelemetryPath(projectRoot), null);
}

export function readHistory(projectRoot, limit = 50) {
  return readJsonl(getHistoryPath(projectRoot), limit);
}

/**
 * Capture a mechanical snapshot of the workspace + transcript tail and recompile HANDOFF.md.
 */
export function captureSnapshot({
  projectRoot,
  agentId = 'unknown',
  sessionId = null,
  event = 'manual',
  transcriptPath = null,
  parseTranscript = null,
  error = null,
  config = null,
}) {
  const dir = ensureHotswapDir(projectRoot);
  const normalizedAgent = normalizePlatformId(agentId) || 'unknown';
  const effectiveConfig = config || getEffectiveConfig(projectRoot);
  const gitSnap = getGitSnapshot(projectRoot);
  const state = readState(projectRoot);
  const freshness = computeFreshness(state, gitSnap);

  // Write bounded, redacted workspace.patch
  const patchContent = gitSnap.patch
    ? `# HotSwap Workspace Patch\n# Branch: ${gitSnap.branch} @ ${gitSnap.headSha}\n\n${gitSnap.patch}\n`
    : '# Clean working tree (no tracked diff)\n';
  atomicWriteFile(path.join(dir, PATCH_FILE), patchContent);

  // Extract & redact transcript tail if a transcript path was supplied
  let transcriptTail = readTextSafe(path.join(dir, TRANSCRIPT_TAIL_FILE), '') || '';
  if (transcriptPath) {
    const extracted = parseTranscript
      ? parseTranscript(transcriptPath, DEFAULT_TRANSCRIPT_TURNS)
      : defaultParseTranscript(transcriptPath, DEFAULT_TRANSCRIPT_TURNS);
    if (extracted && extracted.trim()) {
      transcriptTail = redactSecrets(extracted.trim()) + '\n';
      atomicWriteFile(path.join(dir, TRANSCRIPT_TAIL_FILE), transcriptTail);
    }
  } else if (error) {
    const line = `- **error (${normalizedAgent}):** ${redactSecrets(String(error))}\n`;
    transcriptTail = `${transcriptTail}${line}`;
    atomicWriteFile(path.join(dir, TRANSCRIPT_TAIL_FILE), transcriptTail);
  }

  const telemetry = {
    schema: 1,
    capturedAt: new Date().toISOString(),
    lastAgent: normalizedAgent,
    sessionId,
    event,
    error: error ? redactSecrets(String(error)) : null,
    freshness,
    git: {
      isGit: gitSnap.isGit,
      branch: gitSnap.branch,
      headSha: gitSnap.headSha,
      headSubject: gitSnap.headSubject,
      dirtyFiles: gitSnap.dirtyFiles,
      stagedFiles: gitSnap.stagedFiles,
      unstagedFiles: gitSnap.unstagedFiles,
      untrackedFiles: gitSnap.untrackedFiles,
      diffStat: gitSnap.diffStat,
      workspaceHash: gitSnap.workspaceHash,
    },
  };

  writeJsonAtomic(getTelemetryPath(projectRoot), telemetry);
  appendJsonl(getHistoryPath(projectRoot), {
    ts: telemetry.capturedAt,
    agent: normalizedAgent,
    sessionId,
    event,
    freshness: freshness.status,
    workspaceHash: gitSnap.workspaceHash,
    dirtyCount: gitSnap.dirtyFiles.length,
    error: telemetry.error,
  });

  const usage = getUsageSummary({ projectDir: projectRoot, scope: 'global', config: effectiveConfig });
  const handoff = compileHandoff(projectRoot, { config: effectiveConfig, usage, telemetry });

  return { telemetry, state, freshness, handoff };
}
