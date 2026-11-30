import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOTSWAP_DIR } from './constants.mjs';

/**
 * Resolve the user-level HotSwap home directory.
 * Respects HOTSWAP_HOME so tests and isolated profiles never touch ~/.hotswap.
 */
export function getHotswapHome() {
  const override = process.env.HOTSWAP_HOME;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(os.homedir(), '.hotswap');
}

export function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

/**
 * Atomically write UTF-8 text to disk using a sibling temp file + rename.
 */
export function atomicWriteFile(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${rand}`);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: options.mode });
  fs.renameSync(tmpPath, filePath);
}

export function readTextSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data, options = {}) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', options);
}

export function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

export function readJsonl(filePath, limit = null) {
  const raw = readTextSafe(filePath, '');
  if (!raw) return [];
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const slice = typeof limit === 'number' && limit > 0 ? lines.slice(-limit) : lines;
  const parsed = [];
  for (const line of slice) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // Skip malformed line so one bad record never breaks state loading
    }
  }
  return parsed;
}

/**
 * Walk upward from startDir to locate the nearest git repository or existing .hotswap directory.
 * Falls back to resolved startDir for non-git workspaces.
 */
export function findProjectRoot(startDir = process.cwd()) {
  const resolved = path.resolve(startDir || process.cwd());
  const ignoredHotswapDirs = new Set([
    path.resolve(getHotswapHome()).toLowerCase(),
    path.resolve(os.homedir(), HOTSWAP_DIR).toLowerCase(),
  ]);
  if (process.env.HOTSWAP_TEST_USER_HOME) {
    ignoredHotswapDirs.add(path.resolve(process.env.HOTSWAP_TEST_USER_HOME, HOTSWAP_DIR).toLowerCase());
  }

  let current = resolved;
  while (true) {
    // A repo or .hotswap/ at the user home must not swallow every folder below it.
    if (current !== resolved && current.toLowerCase() === path.resolve(os.homedir()).toLowerCase()) {
      break;
    }
    if (fs.existsSync(path.join(current, '.git'))) {
      return current;
    }
    const candidateHotswap = path.join(current, HOTSWAP_DIR);
    if (
      fs.existsSync(candidateHotswap) &&
      !ignoredHotswapDirs.has(path.resolve(candidateHotswap).toLowerCase())
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolved;
}

export function getHotswapDir(projectRoot) {
  return path.join(path.resolve(projectRoot), HOTSWAP_DIR);
}

/**
 * Resolve the effective gitdir (and shared common gitdir for worktrees) for exclude rules.
 */
export function resolveGitCommonDir(projectRoot) {
  const dotGit = path.join(projectRoot, '.git');
  if (!fs.existsSync(dotGit)) return null;
  const stat = fs.statSync(dotGit);
  let gitDir = null;
  if (stat.isDirectory()) {
    gitDir = dotGit;
  } else if (stat.isFile()) {
    const content = readTextSafe(dotGit, '');
    const match = content?.match(/^gitdir:\s*(.+)$/im);
    if (match) {
      const rawTarget = match[1].trim();
      gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(projectRoot, rawTarget);
    }
  }
  if (!gitDir || !fs.existsSync(gitDir)) return null;

  const commondirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commondirFile)) {
    const relCommon = readTextSafe(commondirFile, '').trim();
    if (relCommon) {
      const resolvedCommon = path.isAbsolute(relCommon) ? relCommon : path.resolve(gitDir, relCommon);
      if (fs.existsSync(resolvedCommon)) return resolvedCommon;
    }
  }
  return gitDir;
}

/**
 * Idempotently add .hotswap/ to .git/info/exclude so HotSwap runtime files never show in git status.
 */
export function ensureGitExcluded(projectRoot) {
  const gitCommonDir = resolveGitCommonDir(projectRoot);
  if (!gitCommonDir) return false;
  const infoDir = path.join(gitCommonDir, 'info');
  ensureDir(infoDir);
  const excludeFile = path.join(infoDir, 'exclude');
  const existing = readTextSafe(excludeFile, '') ?? '';
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  const alreadyPresent = lines.some((l) => l === '.hotswap' || l === '.hotswap/' || l === '/.hotswap/');
  if (alreadyPresent) return true;
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  atomicWriteFile(excludeFile, `${existing}${prefix}.hotswap/\n`);
  return true;
}

export function ensureHotswapDir(projectRoot) {
  const dir = getHotswapDir(projectRoot);
  ensureDir(dir);
  ensureGitExcluded(projectRoot);
  return dir;
}

export function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || '';
  if (maxChars <= 64) return text.slice(0, maxChars);
  const half = Math.floor((maxChars - 36) / 2);
  return `${text.slice(0, half)}\n\n... [truncated ${text.length - maxChars} chars] ...\n\n${text.slice(-half)}`;
}
