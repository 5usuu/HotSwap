import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { normalizePlatformId } from '../core/constants.mjs';
import { getEffectiveConfig } from '../core/config.mjs';
import { compileHandoff, formatRosterForPrompt } from '../core/compiler.mjs';
import { getGitSnapshot, createWorktree, commitWorktreeIfDirty, mergeWorktreeBranch, abortMerge, cleanupWorktree, isGitRepo } from '../core/git.mjs';
import { appendBoardMessage, clearPendingPlan, getPendingPlan, parseMentions, savePendingPlan } from '../core/board.mjs';
import { captureSnapshot } from '../core/snapshot.mjs';
import { readState, writeState } from '../core/state.mjs';
import { getCooldownInfo, getUsageSummary, isQuotaExceeded, recordUsage, setCooldown } from '../core/usage.mjs';
import { detectInstalledRunners, executeAgentTurn } from './registry.mjs';

const STALL_LIMIT = 4;

/**
 * Extract structured delegation plan from a ```hotswap-plan ... ``` fenced JSON block.
 */
export function extractHotswapPlan(text, defaultAgent = 'claude') {
  if (!text) return null;
  const match = text.match(/```hotswap-plan\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) return null;
    const steps = parsed.steps.map((s, idx) => ({
      id: s.id || `step-${idx + 1}`,
      agent: normalizePlatformId(s.agent || defaultAgent),
      task: String(s.task || '').trim(),
      mode: s.mode === 'read' ? 'read' : 'write',
      parallelGroup: s.parallelGroup || null,
    }));
    return {
      summary: String(parsed.summary || 'Proposed multi-agent delegation plan'),
      steps,
    };
  } catch {
    return null;
  }
}

/**
 * Pick the highest-specialty-overlap enabled, non-cooldown replacement agent on failover.
 */
export function selectFailoverAgent({ failedAgentId, taskText = '', config, usage, installed = null }) {
  const failedId = normalizePlatformId(failedAgentId);
  const failedSpecs = new Set(config?.platforms?.[failedId]?.specialties || []);
  const taskLower = String(taskText || '').toLowerCase();

  let bestId = null;
  let bestScore = -1;

  for (const [id, platform] of Object.entries(config?.platforms || {})) {
    if (id === failedId || !platform.enabled) continue;
    if (installed && !installed[id]?.installed) continue;
    const u = usage?.[id];
    if (u?.inCooldown || u?.quotaExceeded) continue;

    let score = 0;
    for (const spec of platform.specialties || []) {
      if (failedSpecs.has(spec)) score += 3;
      if (taskLower.includes(spec)) score += 4;
      for (const part of spec.split('-')) {
        if (part.length > 2 && taskLower.includes(part)) score += 1;
      }
    }
    // Slight preference for tier 1 platforms when ties occur
    if (platform.tier === 1) score += 0.5;
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  return bestId;
}

export class HotswapOrchestrator extends EventEmitter {
  constructor(options = {}) {
    super();
    this.runnerFn = options.runnerFn || executeAgentTurn;
    this.activeAbort = null;
    this.running = false;
  }

  isRunning() {
    return this.running;
  }

  abort() {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.emit('aborted', { ts: new Date().toISOString() });
      return true;
    }
    return false;
  }

  _emitAndAppend(projectRoot, entry) {
    const msg = appendBoardMessage(projectRoot, entry);
    this.emit('message', msg);
    return msg;
  }

  /** Every turn leaves a visible result in the room: the reply, or why there is none. */
  _reportOutcome(projectRoot, res, { kind = 'message', to = ['user'] } = {}) {
    if (res.ok && res.text) {
      return this._emitAndAppend(projectRoot, { from: res.agentId, to, kind, text: res.text });
    }
    let status;
    if (res.aborted) status = `@${res.agentId} was stopped by you.`;
    else if (!res.ok) status = `@${res.agentId} failed: ${res.error || res.text || 'unknown error'}`;
    else status = `@${res.agentId} finished without a reply.`;
    return this._emitAndAppend(projectRoot, { from: 'hotswap', to: ['user'], kind: 'system', text: status });
  }

  _buildTurnPrompt({ projectRoot, handoff, taskPrompt, agentId, config, isPlanProposal = false }) {
    const platform = config.platforms?.[agentId] || {};
    const roster = formatRosterForPrompt(config, getUsageSummary({ projectDir: projectRoot, scope: 'global', config }));

    const lines = [
      `You are operating inside HotSwap as \`@${agentId}\` (${platform.name || agentId}).`,
      `Your strengths: ${(platform.specialties || []).join(', ') || 'general'}.`,
      ``,
      handoff,
      ``,
      `## Active Request`,
      taskPrompt,
    ];

    if (isPlanProposal) {
      lines.push(
        ``,
        `## Plan First Mode Active`,
        `If the request is a greeting, a question, or small enough to answer yourself, just answer in plain text without a plan.`,
        `Otherwise propose a concise delegation plan assigning subtasks to the best-matched **enabled** platforms from the Live Roster above.`,
        `Output a fenced \`\`\`hotswap-plan\`\`\` JSON block like:`,
        `\`\`\`hotswap-plan`,
        `{"summary":"...","steps":[{"id":"s1","agent":"antigravity","task":"...","mode":"write","parallelGroup":"g1"},{"id":"s2","agent":"codex","task":"...","mode":"write","parallelGroup":"g1"}]}`,
        `\`\`\``,
        `Do not make file edits until the user clicks Approve & Dispatch.`,
      );
    } else if (config.routingMode !== 'solo') {
      lines.push(
        ``,
        `## Collaboration Rules`,
        `- Update \`.hotswap/STATE.md\` if you advance milestones, make decisions, or hit dead ends.`,
        `- Only if a follow-up subtask clearly belongs to another enabled specialist in the roster below, mention \`@<agent-id>\` with exact instructions. Otherwise tag \`@user\` or finish without mentioning another agent.`,
        `Enabled Roster:\n${roster}`,
      );
    }

    return lines.join('\n');
  }

  async _runSingleAgentWithFailover({ projectRoot, agentId, prompt, workDir, config, signal }) {
    let currentAgent = normalizePlatformId(agentId);
    const tried = new Set();
    // Injected test runners need no real CLIs.
    const installed = this.runnerFn === executeAgentTurn ? detectInstalledRunners(config) : null;

    while (currentAgent && !tried.has(currentAgent)) {
      tried.add(currentAgent);
      const platform = config.platforms?.[currentAgent];
      if (!platform || !platform.enabled) {
        return { ok: false, agentId: currentAgent, error: `Platform @${currentAgent} is disabled or unknown.` };
      }

      const usageBefore = getUsageSummary({ projectDir: projectRoot, scope: 'global', config });
      const cd = getCooldownInfo(currentAgent);
      const quotaHit = isQuotaExceeded(currentAgent, config);

      if (cd.inCooldown || quotaHit) {
        const reason = quotaHit ? 'Configured usage ceiling reached' : cd.reason || 'In cooldown';
        if (config.autoFailover) {
          const nextAgent = selectFailoverAgent({
            failedAgentId: currentAgent,
            taskText: prompt,
            config,
            installed,
            usage: usageBefore,
          });
          if (nextAgent) {
            this._emitAndAppend(projectRoot, {
              from: 'hotswap',
              to: [nextAgent],
              kind: 'failover',
              text: `Auto-Failover: @${currentAgent} unavailable (${reason}). Handing off to @${nextAgent} with full state & diff.`,
              meta: { fromAgent: currentAgent, toAgent: nextAgent, reason },
            });
            this.emit('failover', { from: currentAgent, to: nextAgent, reason });
            currentAgent = nextAgent;
            continue;
          }
        }
        return { ok: false, agentId: currentAgent, error: reason };
      }

      this.emit('turn:start', { agentId: currentAgent, workDir });
      const res = await this.runnerFn({
        agentId: currentAgent,
        platform,
        prompt,
        cwd: workDir,
        permissionMode: config.permissionMode || 'cli-defaults',
        signal,
        onChunk: (chunk) => this.emit('chunk', { agentId: currentAgent, chunk }),
      });

      recordUsage({
        agentId: currentAgent,
        projectDir: projectRoot,
        inputTokens: res.inputTokens || 0,
        outputTokens: res.outputTokens || 0,
        costUsd: res.costUsd || 0,
        durationMs: res.durationMs || 0,
        error: !res.ok,
        rateLimited: Boolean(res.rateLimited),
        cooldownReason: res.rateLimited ? 'Rate limit detected during turn' : null,
      });
      this.emit('usage', { agentId: currentAgent });

      if (res.rateLimited && config.autoFailover) {
        setCooldown(currentAgent, 15, res.error || 'Rate limit / quota hit');
        captureSnapshot({
          projectRoot,
          agentId: currentAgent,
          event: 'rate-limit-failover',
          error: res.error || 'Rate limit hit',
          config,
        });
        const usageAfter = getUsageSummary({ projectDir: projectRoot, scope: 'global', config });
        const nextAgent = selectFailoverAgent({
          failedAgentId: currentAgent,
          taskText: prompt,
          config,
          installed,
          usage: usageAfter,
        });
        if (nextAgent) {
          this._emitAndAppend(projectRoot, {
            from: 'hotswap',
            to: [nextAgent],
            kind: 'failover',
            text: `Auto-Failover: @${currentAgent} hit a rate limit/quota cap. Snapshot saved; automatically continuing on @${nextAgent}.`,
            meta: { fromAgent: currentAgent, toAgent: nextAgent, reason: res.error },
          });
          this.emit('failover', { from: currentAgent, to: nextAgent, reason: res.error });
          currentAgent = nextAgent;
          continue;
        }
      }

      this.emit('turn:end', { agentId: currentAgent, ok: res.ok });
      return { ...res, agentId: currentAgent };
    }

    return { ok: false, agentId: currentAgent, error: 'No enabled fallback platform available.' };
  }

  /**
   * Handle a user prompt from CLI or UI, respecting Main Model switcher, @mentions, and Plan-First mode.
   */
  async handleUserMessage({ projectRoot, text, mainAgentOverride = null }) {
    if (this.running) {
      throw new Error('Another HotSwap run is already active. Stop it before sending a new prompt.');
    }

    const config = getEffectiveConfig(projectRoot);
    const knownIds = Object.keys(config.platforms || {});
    const mentions = parseMentions(text, knownIds);
    const activeMain = normalizePlatformId(mainAgentOverride || config.mainAgent || 'claude');

    const userMsg = this._emitAndAppend(projectRoot, {
      from: 'user',
      to: mentions.length ? mentions : [activeMain],
      kind: 'message',
      text,
    });

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.running = true;

    try {
      // Determine initial target(s)
      let targets = mentions.filter((m) => m !== 'user');
      if (targets.includes('all')) {
        targets = knownIds.filter((id) => config.platforms[id]?.enabled);
      }

      const explicitTargeting = targets.length > 0;
      if (!explicitTargeting) {
        targets = [activeMain];
      }

      // Check for disabled targets explicitly mentioned
      const disabled = targets.filter((id) => !config.platforms[id]?.enabled);
      if (disabled.length > 0) {
        this._emitAndAppend(projectRoot, {
          from: 'hotswap',
          to: ['user'],
          kind: 'system',
          text: `Skipped disabled platform(s): ${disabled.map((d) => `@${d}`).join(', ')}. Enable them in the sidebar to route there.`,
        });
        targets = targets.filter((id) => config.platforms[id]?.enabled);
        if (targets.length === 0) return { userMsg, plan: null, results: [] };
      }

      // Plan-First mode: when Plan First is ON and user addressed the Main Model (without explicit multi-target solo)
      const usePlanFirst =
        Boolean(config.planFirst) &&
        config.routingMode === 'plan-first' &&
        !explicitTargeting;

      if (usePlanFirst) {
        const handoff = compileHandoff(projectRoot, { config });
        const prompt = this._buildTurnPrompt({
          projectRoot,
          handoff,
          taskPrompt: text,
          agentId: targets[0],
          config,
          isPlanProposal: true,
        });
        const res = await this._runSingleAgentWithFailover({
          projectRoot,
          agentId: targets[0],
          prompt,
          workDir: projectRoot,
          config,
          signal: abortController.signal,
        });

        const parsedPlan = res.ok ? extractHotswapPlan(res.text, res.agentId) : null;
        this._reportOutcome(projectRoot, res, { kind: parsedPlan ? 'plan' : 'message' });
        if (parsedPlan) {
          const saved = savePendingPlan(projectRoot, {
            proposedBy: res.agentId,
            userPrompt: text,
            summary: parsedPlan.summary,
            steps: parsedPlan.steps,
          });
          this.emit('plan', saved);
          return { userMsg, plan: saved, results: [res] };
        }
        return { userMsg, plan: null, results: [res] };
      }

      // Direct / Auto-Delegate mode: run initial target(s), then follow unlimited @mention relay
      const results = await this._executeRelayChain({
        projectRoot,
        initialTargets: targets,
        initialPrompt: text,
        signal: abortController.signal,
      });

      return { userMsg, plan: null, results };
    } finally {
      this.running = false;
      this.activeAbort = null;
    }
  }

  /**
   * Execute an approved delegation plan (using isolated git worktrees for parallel writers).
   */
  async approvePlan({ projectRoot, planId = null, editedSteps = null }) {
    if (this.running) {
      throw new Error('Another HotSwap run is already active.');
    }
    const pending = getPendingPlan(projectRoot);
    if (!pending && !Array.isArray(editedSteps)) {
      throw new Error('No pending delegation plan found.');
    }
    const steps = Array.isArray(editedSteps) && editedSteps.length ? editedSteps : pending.steps;
    clearPendingPlan(projectRoot, 'approved');
    this.emit('plan:resolved', { id: planId || pending?.id, status: 'approved' });

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.running = true;

    try {
      const config = getEffectiveConfig(projectRoot);
      const results = [];
      // Group consecutive steps sharing the same non-null parallelGroup
      const batches = [];
      for (const step of steps) {
        const prev = batches[batches.length - 1];
        if (step.parallelGroup && prev && prev.parallelGroup === step.parallelGroup) {
          prev.steps.push(step);
        } else {
          batches.push({ parallelGroup: step.parallelGroup || null, steps: [step] });
        }
      }

      for (const batch of batches) {
        if (abortController.signal.aborted) break;

        const writeSteps = batch.steps.filter((s) => s.mode !== 'read');
        const useWorktrees = batch.steps.length > 1 && writeSteps.length > 1 && isGitRepo(projectRoot);

        if (batch.steps.length === 1) {
          const step = batch.steps[0];
          const handoff = compileHandoff(projectRoot, { config });
          const prompt = this._buildTurnPrompt({
            projectRoot,
            handoff,
            taskPrompt: step.task,
            agentId: step.agent,
            config,
          });
          const res = await this._runSingleAgentWithFailover({
            projectRoot,
            agentId: step.agent,
            prompt,
            workDir: projectRoot,
            config,
            signal: abortController.signal,
          });
          results.push(res);
          this._reportOutcome(projectRoot, res);
          captureSnapshot({ projectRoot, agentId: res.agentId, event: 'plan-step', error: res.ok ? null : res.error, config });
          continue;
        }

        // Parallel execution (either read-only parallel or isolated git worktrees for writers)
        const runId = crypto.randomBytes(3).toString('hex');
        const handoff = compileHandoff(projectRoot, { config });
        const allocations = [];

        if (useWorktrees) {
          for (const step of batch.steps) {
            if (step.mode === 'read') {
              allocations.push({ step, workDir: projectRoot, worktree: null });
            } else {
              const wt = createWorktree(projectRoot, runId, step.agent);
              if (!wt.ok) {
                throw new Error(`Failed to create isolated worktree for @${step.agent}: ${wt.error}`);
              }
              allocations.push({ step, workDir: wt.worktreePath, worktree: wt });
            }
          }
          this._emitAndAppend(projectRoot, {
            from: 'hotswap',
            to: batch.steps.map((s) => s.agent),
            kind: 'system',
            text: `Spawned ${allocations.filter((a) => a.worktree).length} isolated git worktree(s) for parallel execution.`,
          });
        } else {
          for (const step of batch.steps) {
            allocations.push({ step, workDir: projectRoot, worktree: null });
          }
        }

        const batchResults = await Promise.all(
          allocations.map(async ({ step, workDir }) => {
            const prompt = this._buildTurnPrompt({
              projectRoot,
              handoff,
              taskPrompt: step.task,
              agentId: step.agent,
              config,
            });
            const res = await this._runSingleAgentWithFailover({
              projectRoot,
              agentId: step.agent,
              prompt,
              workDir,
              config,
              signal: abortController.signal,
            });
            this._reportOutcome(projectRoot, res);
            return { step, workDir, res };
          }),
        );

        for (const item of batchResults) results.push(item.res);

        // Merge back worktree branches sequentially & auto-resolve conflicts via Main Model if needed
        if (useWorktrees) {
          for (const alloc of allocations) {
            if (!alloc.worktree) continue;
            const { worktreePath, branchName } = alloc.worktree;
            const committed = commitWorktreeIfDirty(worktreePath, `hotswap(${alloc.step.agent}): ${alloc.step.task.slice(0, 60)}`);
            if (committed.ok && committed.committed) {
              const merged = mergeWorktreeBranch(projectRoot, branchName);
              if (!merged.ok && merged.conflicted) {
                this._emitAndAppend(projectRoot, {
                  from: 'hotswap',
                  to: [config.mainAgent],
                  kind: 'conflict',
                  text: `Merge conflict merging @${alloc.step.agent} (${branchName}) on: ${merged.conflictFiles.join(', ')}. Handing to Main Model @${config.mainAgent} for auto-resolution.`,
                  meta: { branchName, conflictFiles: merged.conflictFiles },
                });
                const resolvePrompt = [
                  `Resolve git merge conflicts in the following file(s): ${merged.conflictFiles.join(', ')}.`,
                  `Context from @${alloc.step.agent}'s task: ${alloc.step.task}`,
                  `Conflict output:\n${merged.output}`,
                  `Edit the conflicted files cleanly, stage them with git add, complete the merge commit, and verify tests.`,
                ].join('\n\n');
                const resolveRes = await this._runSingleAgentWithFailover({
                  projectRoot,
                  agentId: config.mainAgent,
                  prompt: resolvePrompt,
                  workDir: projectRoot,
                  config,
                  signal: abortController.signal,
                });
                results.push(resolveRes);
                this._reportOutcome(projectRoot, resolveRes);
                const postSnap = getGitSnapshot(projectRoot);
                const stillConflicted = postSnap.statusPorcelain
                  .split(/\r?\n/)
                  .some((l) => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(l));
                if (!resolveRes.ok || stillConflicted) {
                  abortMerge(projectRoot);
                  this._emitAndAppend(projectRoot, {
                    from: 'hotswap',
                    to: ['user'],
                    kind: 'conflict',
                    text: `Auto-resolution did not cleanly finish for ${branchName}. Merge was aborted safely; branch ${branchName} is preserved for manual review.`,
                  });
                  cleanupWorktree(projectRoot, worktreePath, null);
                  continue;
                }
              }
            }
            cleanupWorktree(projectRoot, worktreePath, branchName);
          }
        }
        captureSnapshot({ projectRoot, agentId: config.mainAgent, event: 'plan-batch', config });
      }

      return { ok: true, results };
    } finally {
      this.running = false;
      this.activeAbort = null;
    }
  }

  async _executeRelayChain({ projectRoot, initialTargets, initialPrompt, signal }) {
    const config = getEffectiveConfig(projectRoot);
    const knownIds = Object.keys(config.platforms || {});
    const queue = initialTargets.map((agent) => ({ agent, prompt: initialPrompt }));
    const results = [];

    let hops = 0;
    let consecutiveNoProgress = 0;
    let lastSig = '';
    const maxHops = typeof config.maxHops === 'number' && config.maxHops > 0 ? config.maxHops : null;

    while (queue.length > 0) {
      if (signal.aborted) break;
      if (maxHops !== null && hops >= maxHops) {
        this._emitAndAppend(projectRoot, {
          from: 'hotswap',
          to: ['user'],
          kind: 'system',
          text: `Stopped relay after reaching configured maxHops (${maxHops}).`,
        });
        break;
      }

      const item = queue.shift();
      const freshCfg = getEffectiveConfig(projectRoot);
      const beforeGit = getGitSnapshot(projectRoot).workspaceHash;
      const beforeStateAt = readState(projectRoot).meta.updated_at || '';

      const handoff = compileHandoff(projectRoot, { config: freshCfg });
      const prompt = this._buildTurnPrompt({
        projectRoot,
        handoff,
        taskPrompt: item.prompt,
        agentId: item.agent,
        config: freshCfg,
      });

      const res = await this._runSingleAgentWithFailover({
        projectRoot,
        agentId: item.agent,
        prompt,
        workDir: projectRoot,
        config: freshCfg,
        signal,
      });
      results.push(res);
      hops += 1;

      if (res.ok && res.text) {
        const replyMentions = parseMentions(res.text, knownIds);
        this._emitAndAppend(projectRoot, {
          from: res.agentId,
          to: replyMentions.length ? replyMentions : ['user'],
          kind: 'message',
          text: res.text,
        });

        captureSnapshot({
          projectRoot,
          agentId: res.agentId,
          event: 'relay-hop',
          error: res.ok ? null : res.error,
          config: freshCfg,
        });

        if (freshCfg.routingMode === 'solo' || replyMentions.includes('user')) {
          continue;
        }

        const afterGit = getGitSnapshot(projectRoot).workspaceHash;
        const afterStateAt = readState(projectRoot).meta.updated_at || '';
        const madeProgress = afterGit !== beforeGit || afterStateAt !== beforeStateAt;
        const sig = `${res.agentId}:${res.ok ? 'ok' : res.error}`;

        if (madeProgress) {
          consecutiveNoProgress = 0;
        } else {
          consecutiveNoProgress = sig === lastSig ? consecutiveNoProgress + 1 : consecutiveNoProgress + 1;
        }
        lastSig = sig;

        if (consecutiveNoProgress >= STALL_LIMIT) {
          this._emitAndAppend(projectRoot, {
            from: 'hotswap',
            to: ['user'],
            kind: 'system',
            text: `Smart Cycle Guard paused relay after ${STALL_LIMIT} consecutive hops without workspace or STATE.md progress.`,
          });
          break;
        }

        for (const target of replyMentions) {
          if (target === 'user' || target === 'all' || target === res.agentId) continue;
          if (!freshCfg.platforms?.[target]?.enabled) continue;
          queue.push({
            agent: target,
            prompt: `Message from @${res.agentId}:\n${res.text}`,
          });
        }
      } else {
        this._reportOutcome(projectRoot, res);
        captureSnapshot({ projectRoot, agentId: res.agentId, event: 'relay-hop', error: res.error || null, config: freshCfg });
      }
    }

    return results;
  }
}
