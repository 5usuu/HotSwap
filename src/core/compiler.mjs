import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  DEFAULT_MAX_CHARS,
  HANDOFF_FILE,
  PATCH_FILE,
  TRANSCRIPT_TAIL_FILE,
} from './constants.mjs';
import { getEffectiveConfig } from './config.mjs';
import {
  atomicWriteFile,
  ensureHotswapDir,
  getHotswapDir,
  readJsonSafe,
  readTextSafe,
  truncateText,
} from './fs-utils.mjs';
import { getGitSnapshot } from './git.mjs';
import { readBoard } from './board.mjs';
import { redactSecrets } from './redact.mjs';
import { readState } from './state.mjs';
import { getUsageSummary } from './usage.mjs';

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatRosterForPrompt(config, usage = {}) {
  const lines = [];
  for (const [id, p] of Object.entries(config?.platforms || {})) {
    if (!p.enabled) continue;
    const u = usage[id] || {};
    if (u.inCooldown) {
      lines.push(`- \`@${id}\` (${p.name}) — **COOLDOWN** until ${u.cooldownUntil} (${u.cooldownReason || 'rate-limit'}). Do not route here.`);
      continue;
    }
    const quotaText = u.quotaPct !== null && u.quotaPct !== undefined ? ` | quota: ${u.quotaPct}%` : '';
    const tokensText = u.totalTokens ? ` | ${u.totalTokens} tokens` : '';
    lines.push(
      `- \`@${id}\` (${p.name}): strengths=[${(p.specialties || []).join(', ')}]${tokensText}${quotaText}`,
    );
  }
  return lines.join('\n') || '- (No enabled agents configured)';
}

export function compileHandoff(projectRoot, options = {}) {
  const dir = ensureHotswapDir(projectRoot);
  const maxChars = Number(options.maxChars || DEFAULT_MAX_CHARS);
  const format = options.format === 'xml' ? 'xml' : 'md';
  const config = options.config || getEffectiveConfig(projectRoot);
  const usage = options.usage || getUsageSummary({ projectDir: projectRoot, scope: 'global', config });

  const state = readState(projectRoot);
  const telemetry = options.telemetry || readJsonSafe(path.join(dir, 'telemetry.json'), null);
  const liveGit = getGitSnapshot(projectRoot);
  const historyRaw = readTextSafe(path.join(dir, 'history.jsonl'), '') || '';
  const handoffCount = historyRaw ? historyRaw.split(/\r?\n/).filter(Boolean).length : 0;

  let freshnessStatus = 'FRESH';
  let freshnessNote = 'STATE.md matches live workspace.';
  if (!state.exists) {
    freshnessStatus = 'NO_COGNITIVE_STATE';
    freshnessNote = 'STATE.md missing — rely on workspace diff and transcript tail below.';
  } else if (state.meta.status === 'completed') {
    freshnessStatus = 'COMPLETED';
    freshnessNote = 'Previous task was marked completed.';
  } else if (state.meta.workspace_hash && state.meta.workspace_hash !== liveGit.workspaceHash) {
    freshnessStatus = 'STALE_AFTER_EDITS';
    freshnessNote = `Files changed after last STATE.md checkpoint (${state.meta.workspace_hash} -> ${liveGit.workspaceHash}). Inspect git diff & transcript tail carefully.`;
  }

  const transcriptTail = redactSecrets(readTextSafe(path.join(dir, TRANSCRIPT_TAIL_FILE), '') || '');
  const boardMessages = readBoard(projectRoot, 10);
  const boardText = boardMessages
    .map((m) => `- [${m.ts}] **${m.from}**${m.to?.length ? ` -> ${m.to.map((t) => `@${t}`).join(', ')}` : ''}: ${m.text.replace(/\s+/g, ' ').slice(0, 320)}`)
    .join('\n');

  const isStaleOrMissing = freshnessStatus === 'STALE_AFTER_EDITS' || freshnessStatus === 'NO_COGNITIVE_STATE';
  const tailBudget = Math.floor(maxChars * (isStaleOrMissing ? 0.35 : 0.18));
  const boardBudget = Math.floor(maxChars * 0.22);
  const gitBudget = Math.floor(maxChars * 0.18);

  const rosterSection = formatRosterForPrompt(config, usage);
  const stateSection = state.exists ? state.body : '(No STATE.md yet — initialize one as you work.)';

  const gitLines = [
    `- **Branch:** \`${liveGit.branch || 'non-git'}\` @ \`${liveGit.headSha || 'n/a'}\` ${liveGit.headSubject ? `(${liveGit.headSubject})` : ''}`,
    `- **Dirty files (${liveGit.dirtyFiles.length}):** ${liveGit.dirtyFiles.length ? liveGit.dirtyFiles.slice(0, 20).map((f) => `\`${f}\``).join(', ') : '(clean)'}`,
    liveGit.diffStat ? `\n\`\`\`\n${truncateText(liveGit.diffStat, gitBudget)}\n\`\`\`` : '',
    `- Full patch: \`.hotswap/${PATCH_FILE}\``,
  ]
    .filter(Boolean)
    .join('\n');

  const md = [
    `# HotSwap Handoff Brief`,
    ``,
    `- **Freshness:** \`${freshnessStatus}\` — ${freshnessNote}`,
    `- **Last Agent:** \`${telemetry?.lastAgent || state.meta.updated_by || 'unknown'}\` | **Main Model:** \`${config.mainAgent}\` | **Handoff Events:** ${handoffCount}`,
    telemetry?.error ? `- **Last Captured Error:** \`${telemetry.error}\`` : null,
    ``,
    `## Resume Directive`,
    `1. Verify workspace & freshness above without re-asking settled questions.`,
    `2. Claim ownership by updating \`updated_by\` in \`.hotswap/STATE.md\` when you make progress.`,
    `3. Continue directly from **Next Atomic Action**. To delegate a subtask to a better-matched enabled platform below, tag \`@platform\` in your reply.`,
    ``,
    `## Cognitive State (.hotswap/STATE.md)`,
    stateSection,
    ``,
    `## Live Enabled Platforms & Specialties`,
    rosterSection,
    ``,
    `## Workspace Ground Truth`,
    gitLines,
    boardText ? `\n## Recent Room Thread (.hotswap/board.jsonl)\n${truncateText(boardText, boardBudget)}` : '',
    transcriptTail ? `\n## Outgoing Transcript Tail (.hotswap/${TRANSCRIPT_TAIL_FILE})\n${truncateText(transcriptTail, tailBudget)}` : '',
  ]
    .filter((line) => line !== null && line !== '')
    .join('\n');

  const finalMd = truncateText(md, maxChars) + '\n';
  atomicWriteFile(path.join(dir, HANDOFF_FILE), finalMd);

  if (format === 'xml') {
    const xml = [
      `<hotswap_handoff schema="1" freshness="${freshnessStatus}" last_agent="${escapeXml(telemetry?.lastAgent || state.meta.updated_by || 'unknown')}">`,
      `  <resume_instruction>Continue from Exact Cursor below. Reply with an updated STATE.md block if handing back to local IDE agents via \`hotswap import\`.</resume_instruction>`,
      `  <state_md>\n${escapeXml(state.raw || stateSection)}\n  </state_md>`,
      `  <enabled_roster>\n${escapeXml(rosterSection)}\n  </enabled_roster>`,
      `  <workspace_ground_truth>\n${escapeXml(gitLines)}\n  </workspace_ground_truth>`,
      boardText ? `  <recent_board>\n${escapeXml(truncateText(boardText, boardBudget))}\n  </recent_board>` : '',
      transcriptTail ? `  <transcript_tail>\n${escapeXml(truncateText(transcriptTail, tailBudget))}\n  </transcript_tail>` : '',
      `</hotswap_handoff>`,
    ]
      .filter(Boolean)
      .join('\n');
    return truncateText(xml, maxChars) + '\n';
  }

  return finalMd;
}

export function copyToClipboard(text) {
  const platform = process.platform;
  const attempts =
    platform === 'win32'
      ? [{ cmd: 'clip', args: [] }]
      : platform === 'darwin'
        ? [{ cmd: 'pbcopy', args: [] }]
        : [
            { cmd: 'wl-copy', args: [] },
            { cmd: 'xclip', args: ['-selection', 'clipboard'] },
            { cmd: 'xsel', args: ['--clipboard', '--input'] },
          ];

  for (const { cmd, args } of attempts) {
    try {
      execFileSync(cmd, args, { input: text, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      return { ok: true, tool: cmd };
    } catch {
      // try next clipboard utility
    }
  }
  return { ok: false, error: 'No supported clipboard command found on PATH.' };
}
