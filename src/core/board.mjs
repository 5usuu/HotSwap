import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BOARD_FILE, PENDING_PLAN_FILE, normalizePlatformId } from './constants.mjs';
import {
  appendJsonl,
  ensureHotswapDir,
  getHotswapDir,
  readJsonSafe,
  readJsonl,
  writeJsonAtomic,
} from './fs-utils.mjs';

export function getBoardPath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), BOARD_FILE);
}

export function getPendingPlanPath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), PENDING_PLAN_FILE);
}

export function appendBoardMessage(projectRoot, entry) {
  ensureHotswapDir(projectRoot);
  const record = {
    id: entry.id || crypto.randomBytes(6).toString('hex'),
    ts: entry.ts || new Date().toISOString(),
    from: entry.from || 'user',
    to: Array.isArray(entry.to) ? entry.to : [],
    kind: entry.kind || 'message', // message | plan | system | failover | conflict | status
    text: String(entry.text || ''),
    meta: entry.meta || null,
  };
  appendJsonl(getBoardPath(projectRoot), record);
  return record;
}

export function readBoard(projectRoot, limit = 100) {
  return readJsonl(getBoardPath(projectRoot), limit);
}

/**
 * Extract @mentions from text, resolving aliases and special targets (@all, @user).
 */
export function parseMentions(text, knownIds = []) {
  if (!text || typeof text !== 'string') return [];
  const knownSet = new Set(knownIds.map((id) => normalizePlatformId(id)));
  const found = [];
  const seen = new Set();
  const regex = /(?:^|[\s(>])@([a-zA-Z][a-zA-Z0-9_-]*)/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const raw = m[1].toLowerCase();
    if (raw === 'user' || raw === 'all') {
      if (!seen.has(raw)) {
        seen.add(raw);
        found.push(raw);
      }
      continue;
    }
    const normalized = normalizePlatformId(raw);
    if (knownSet.size === 0 || knownSet.has(normalized)) {
      if (!seen.has(normalized)) {
        seen.add(normalized);
        found.push(normalized);
      }
    }
  }
  return found;
}

export function savePendingPlan(projectRoot, plan) {
  ensureHotswapDir(projectRoot);
  const payload = {
    id: plan.id || crypto.randomBytes(6).toString('hex'),
    createdAt: plan.createdAt || new Date().toISOString(),
    proposedBy: plan.proposedBy,
    userPrompt: plan.userPrompt,
    summary: plan.summary || '',
    steps: Array.isArray(plan.steps) ? plan.steps : [],
    status: 'pending',
  };
  writeJsonAtomic(getPendingPlanPath(projectRoot), payload);
  return payload;
}

export function getPendingPlan(projectRoot) {
  const plan = readJsonSafe(getPendingPlanPath(projectRoot), null);
  if (!plan || plan.status !== 'pending') return null;
  return plan;
}

export function clearPendingPlan(projectRoot, status = 'dismissed') {
  const filePath = getPendingPlanPath(projectRoot);
  if (!fs.existsSync(filePath)) return null;
  const current = readJsonSafe(filePath, null);
  if (current) {
    current.status = status;
    current.resolvedAt = new Date().toISOString();
    writeJsonAtomic(filePath, current);
  }
  return current;
}
