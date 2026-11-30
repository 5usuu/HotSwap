import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PATCH_MAX_CHARS, WORKTREES_DIR } from './constants.mjs';
import { ensureDir, getHotswapDir, truncateText } from './fs-utils.mjs';
import { redactSecrets } from './redact.mjs';

const GIT_TIMEOUT_MS = 8000;

function runGit(cwd, args, options = {}) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, stdout: out ?? '', stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : (err?.message || 'git error'),
      code: err?.status ?? 1,
    };
  }
}

export function isGitRepo(cwd) {
  const res = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

export function parseStatusPorcelain(porcelain) {
  const stagedFiles = [];
  const unstagedFiles = [];
  const untrackedFiles = [];
  const dirtyFiles = new Set();

  for (const line of porcelain.split(/\r?\n/)) {
    if (!line || line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).trim();
    if (!file) continue;
    if (x === '?' && y === '?') {
      untrackedFiles.push(file);
      dirtyFiles.add(file);
      continue;
    }
    if (x !== ' ') stagedFiles.push(file);
    if (y !== ' ') unstagedFiles.push(file);
    if (x !== ' ' || y !== ' ') dirtyFiles.add(file);
  }

  return {
    stagedFiles,
    unstagedFiles,
    untrackedFiles,
    dirtyFiles: [...dirtyFiles],
  };
}

export function getGitSnapshot(cwd, maxPatchChars = DEFAULT_PATCH_MAX_CHARS) {
  if (!isGitRepo(cwd)) {
    return {
      isGit: false,
      branch: null,
      headSha: null,
      headSubject: null,
      statusPorcelain: '',
      stagedFiles: [],
      unstagedFiles: [],
      untrackedFiles: [],
      dirtyFiles: [],
      diffStat: '',
      patch: '',
      workspaceHash: crypto.createHash('sha256').update(`non-git:${path.resolve(cwd)}`).digest('hex').slice(0, 16),
    };
  }

  const branchRes = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const shaRes = runGit(cwd, ['rev-parse', '--short=12', 'HEAD']);
  const subjRes = runGit(cwd, ['log', '-1', '--pretty=%s']);
  const statusRes = runGit(cwd, ['status', '--porcelain']);
  const diffStatRes = runGit(cwd, ['diff', 'HEAD', '--stat']);
  const diffRes = runGit(cwd, ['diff', 'HEAD', '--', '.', ':!*.lock', ':!package-lock.json', ':!bun.lockb', ':!bun.lock']);

  const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD';
  const headSha = shaRes.ok ? shaRes.stdout.trim() : 'unborn';
  const headSubject = subjRes.ok ? subjRes.stdout.trim() : '';
  const statusPorcelain = statusRes.ok ? statusRes.stdout.trimEnd() : '';
  const parsed = parseStatusPorcelain(statusPorcelain);
  const diffStat = diffStatRes.ok ? diffStatRes.stdout.trimEnd() : '';
  const rawPatch = diffRes.ok ? diffRes.stdout : '';

  // Include untracked file sizes/contents hash so untracked edits trigger staleness detection too
  const untrackedDigest = parsed.untrackedFiles
    .map((rel) => {
      try {
        const full = path.join(cwd, rel);
        const st = fs.statSync(full);
        return `${rel}:${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {
        return rel;
      }
    })
    .join('|');

  const workspaceHash = crypto
    .createHash('sha256')
    .update(`${headSha}\n${statusPorcelain}\n${rawPatch}\n${untrackedDigest}`)
    .digest('hex')
    .slice(0, 16);

  return {
    isGit: true,
    branch,
    headSha,
    headSubject,
    statusPorcelain,
    ...parsed,
    diffStat,
    patch: truncateText(redactSecrets(rawPatch), maxPatchChars),
    workspaceHash,
  };
}

/**
 * Create an isolated git worktree under .hotswap/worktrees/<runId>-<agentId> on a temporary branch.
 */
export function createWorktree(repoRoot, runId, agentId) {
  const baseBranchRes = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const baseBranch = baseBranchRes.ok ? baseBranchRes.stdout.trim() : 'HEAD';
  const safeRun = String(runId).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeAgent = String(agentId).replace(/[^a-zA-Z0-9_-]/g, '');
  const branchName = `hotswap/${safeRun}/${safeAgent}`;
  const worktreesRoot = path.join(getHotswapDir(repoRoot), WORKTREES_DIR);
  ensureDir(worktreesRoot);
  const worktreePath = path.join(worktreesRoot, `${safeRun}-${safeAgent}`);

  // Clean up stale worktree if same ID exists
  if (fs.existsSync(worktreePath)) {
    runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
  }
  runGit(repoRoot, ['branch', '-D', branchName]);

  const addRes = runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);
  if (!addRes.ok) {
    return { ok: false, error: addRes.stderr || addRes.stdout, worktreePath, branchName, baseBranch };
  }
  return { ok: true, worktreePath, branchName, baseBranch };
}

export function commitWorktreeIfDirty(worktreePath, message) {
  const status = runGit(worktreePath, ['status', '--porcelain']);
  if (!status.ok) return { ok: false, committed: false, error: status.stderr };
  if (!status.stdout.trim()) return { ok: true, committed: false };

  const addRes = runGit(worktreePath, ['add', '-A']);
  if (!addRes.ok) return { ok: false, committed: false, error: addRes.stderr };

  const commitRes = runGit(worktreePath, [
    '-c', 'user.name=HotSwap',
    '-c', 'user.email=hotswap@local',
    'commit', '-m', message, '--no-verify',
  ]);
  if (!commitRes.ok) {
    return { ok: false, committed: false, error: commitRes.stderr || commitRes.stdout };
  }
  return { ok: true, committed: true };
}

export function getMergeConflictFiles(repoRoot) {
  const res = runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U']);
  if (!res.ok) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function mergeWorktreeBranch(repoRoot, branchName) {
  const res = runGit(repoRoot, [
    '-c', 'user.name=HotSwap',
    '-c', 'user.email=hotswap@local',
    'merge', '--no-ff', '--no-edit', branchName,
  ]);
  if (res.ok) {
    return { ok: true, conflicted: false, conflictFiles: [], output: res.stdout };
  }
  const conflictFiles = getMergeConflictFiles(repoRoot);
  if (conflictFiles.length > 0) {
    return {
      ok: false,
      conflicted: true,
      conflictFiles,
      output: `${res.stdout}\n${res.stderr}`.trim(),
    };
  }
  return { ok: false, conflicted: false, conflictFiles: [], output: `${res.stdout}\n${res.stderr}`.trim() };
}

export function abortMerge(repoRoot) {
  return runGit(repoRoot, ['merge', '--abort']);
}

export function cleanupWorktree(repoRoot, worktreePath, branchName) {
  if (worktreePath) {
    runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
    try {
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  }
  if (branchName) {
    runGit(repoRoot, ['branch', '-D', branchName]);
  }
}
