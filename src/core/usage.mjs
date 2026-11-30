import path from 'node:path';
import { DEFAULT_COOLDOWN_MINUTES, normalizePlatformId } from './constants.mjs';
import { getHotswapHome, readJsonSafe, writeJsonAtomic } from './fs-utils.mjs';

function getUsagePath() {
  return path.join(getHotswapHome(), 'usage.json');
}

function emptyBucket() {
  return {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    durationMs: 0,
    errors: 0,
    rateLimits: 0,
    lastActiveAt: null,
  };
}

export function loadUsageStore() {
  const saved = readJsonSafe(getUsagePath(), null);
  if (saved && typeof saved === 'object') {
    return {
      global: saved.global || {},
      byProject: saved.byProject || {},
      cooldowns: saved.cooldowns || {},
    };
  }
  return { global: {}, byProject: {}, cooldowns: {} };
}

function saveUsageStore(store) {
  writeJsonAtomic(getUsagePath(), store);
  return store;
}

function addMetrics(bucket, { inputTokens = 0, outputTokens = 0, costUsd = 0, durationMs = 0, error = false, rateLimited = false, now }) {
  bucket.turns += 1;
  bucket.inputTokens += Math.max(0, Number(inputTokens) || 0);
  bucket.outputTokens += Math.max(0, Number(outputTokens) || 0);
  bucket.totalTokens = bucket.inputTokens + bucket.outputTokens;
  bucket.costUsd = Number((bucket.costUsd + Math.max(0, Number(costUsd) || 0)).toFixed(6));
  bucket.durationMs += Math.max(0, Number(durationMs) || 0);
  if (error) bucket.errors += 1;
  if (rateLimited) bucket.rateLimits += 1;
  bucket.lastActiveAt = now;
}

export function recordUsage({
  agentId,
  projectDir = null,
  inputTokens = 0,
  outputTokens = 0,
  costUsd = 0,
  durationMs = 0,
  error = false,
  rateLimited = false,
  cooldownMinutes = DEFAULT_COOLDOWN_MINUTES,
  cooldownReason = null,
}) {
  const id = normalizePlatformId(agentId);
  const store = loadUsageStore();
  const now = new Date().toISOString();

  if (!store.global[id]) store.global[id] = emptyBucket();
  addMetrics(store.global[id], { inputTokens, outputTokens, costUsd, durationMs, error, rateLimited, now });

  if (projectDir) {
    const key = path.resolve(projectDir);
    if (!store.byProject[key]) store.byProject[key] = {};
    if (!store.byProject[key][id]) store.byProject[key][id] = emptyBucket();
    addMetrics(store.byProject[key][id], { inputTokens, outputTokens, costUsd, durationMs, error, rateLimited, now });
  }

  if (rateLimited) {
    store.cooldowns[id] = {
      until: new Date(Date.now() + cooldownMinutes * 60 * 1000).toISOString(),
      reason: cooldownReason || 'Rate limit / quota reached',
      setAt: now,
    };
  }

  saveUsageStore(store);
  return store;
}

export function setCooldown(agentId, minutes = DEFAULT_COOLDOWN_MINUTES, reason = 'Manual or rate-limit cooldown') {
  const id = normalizePlatformId(agentId);
  const store = loadUsageStore();
  const now = new Date().toISOString();
  store.cooldowns[id] = {
    until: new Date(Date.now() + minutes * 60 * 1000).toISOString(),
    reason,
    setAt: now,
  };
  saveUsageStore(store);
  return store.cooldowns[id];
}

export function clearCooldown(agentId) {
  const id = normalizePlatformId(agentId);
  const store = loadUsageStore();
  delete store.cooldowns[id];
  saveUsageStore(store);
}

export function getCooldownInfo(agentId, store = null) {
  const id = normalizePlatformId(agentId);
  const st = store || loadUsageStore();
  const cd = st.cooldowns?.[id];
  if (!cd || !cd.until) return { inCooldown: false, until: null, reason: null };
  const active = Date.parse(cd.until) > Date.now();
  return active ? { inCooldown: true, until: cd.until, reason: cd.reason || null } : { inCooldown: false, until: null, reason: null };
}

export function isQuotaExceeded(agentId, config, store = null) {
  const id = normalizePlatformId(agentId);
  const platform = config?.platforms?.[id];
  if (!platform) return false;
  const st = store || loadUsageStore();
  const metrics = st.global?.[id];
  if (!metrics) return false;
  if (typeof platform.quotaTokens === 'number' && platform.quotaTokens > 0 && metrics.totalTokens >= platform.quotaTokens) {
    return true;
  }
  if (typeof platform.quotaUsd === 'number' && platform.quotaUsd > 0 && metrics.costUsd >= platform.quotaUsd) {
    return true;
  }
  return false;
}

export function getUsageSummary({ projectDir = null, scope = 'global', config = null } = {}) {
  const store = loadUsageStore();
  const key = projectDir ? path.resolve(projectDir) : null;
  const sourceMap = scope === 'project' && key ? (store.byProject[key] || {}) : store.global;
  const platformIds = new Set([
    ...Object.keys(config?.platforms || {}),
    ...Object.keys(sourceMap || {}),
  ]);

  const result = {};
  for (const id of platformIds) {
    const metrics = { ...emptyBucket(), ...(sourceMap[id] || {}) };
    const globalMetrics = { ...emptyBucket(), ...(store.global[id] || {}) };
    const platform = config?.platforms?.[id] || {};
    const cd = getCooldownInfo(id, store);

    let quotaPct = null;
    if (typeof platform.quotaTokens === 'number' && platform.quotaTokens > 0) {
      quotaPct = Math.min(100, Math.round((globalMetrics.totalTokens / platform.quotaTokens) * 100));
    } else if (typeof platform.quotaUsd === 'number' && platform.quotaUsd > 0) {
      quotaPct = Math.min(100, Math.round((globalMetrics.costUsd / platform.quotaUsd) * 100));
    }

    result[id] = {
      ...metrics,
      quotaPct,
      inCooldown: cd.inCooldown,
      cooldownUntil: cd.until,
      cooldownReason: cd.reason,
      quotaExceeded: isQuotaExceeded(id, config, store),
    };
  }
  return result;
}

export function resetUsage(agentId = null) {
  const store = loadUsageStore();
  if (!agentId) {
    saveUsageStore({ global: {}, byProject: {}, cooldowns: {} });
    return;
  }
  const id = normalizePlatformId(agentId);
  delete store.global[id];
  delete store.cooldowns[id];
  for (const proj of Object.values(store.byProject)) {
    delete proj[id];
  }
  saveUsageStore(store);
}
