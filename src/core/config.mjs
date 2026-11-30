import path from 'node:path';
import {
  BUILTIN_PLATFORMS,
  OVERRIDES_FILE,
  PERMISSION_MODES,
  ROUTING_MODES,
  normalizePlatformId,
} from './constants.mjs';
import { ensureHotswapDir, getHotswapDir, getHotswapHome, readJsonSafe, writeJsonAtomic } from './fs-utils.mjs';

export function getGlobalConfigPath() {
  return path.join(getHotswapHome(), 'config.json');
}

export function getProjectOverridesPath(projectRoot) {
  return path.join(getHotswapDir(projectRoot), OVERRIDES_FILE);
}

export function createDefaultGlobalConfig() {
  const platforms = {};
  for (const [id, meta] of Object.entries(BUILTIN_PLATFORMS)) {
    platforms[id] = {
      id,
      name: meta.name,
      shortName: meta.shortName,
      icon: meta.icon,
      accent: meta.accent,
      tier: meta.tier,
      adapterId: meta.adapterId,
      enabled: true,
      specialties: [...meta.specialties],
      description: meta.description,
      quotaTokens: null,
      quotaUsd: null,
      custom: false,
      runner: null,
    };
  }
  return {
    version: 1,
    mainAgent: 'claude',
    planFirst: true,
    routingMode: 'plan-first',
    permissionMode: 'cli-defaults',
    maxHops: null,
    autoFailover: true,
    summarizer: {
      enabled: false,
      type: 'openai-http',
      baseUrl: '',
      model: '',
      apiKeyEnv: '',
    },
    platforms,
  };
}

function deepMergeConfig(base, override) {
  if (!override || typeof override !== 'object') return base;
  const merged = {
    ...base,
    ...override,
    summarizer: {
      ...(base.summarizer || {}),
      ...(override.summarizer || {}),
    },
    platforms: { ...(base.platforms || {}) },
  };
  if (override.platforms && typeof override.platforms === 'object') {
    for (const [rawId, patch] of Object.entries(override.platforms)) {
      const id = normalizePlatformId(rawId);
      const prev = merged.platforms[id] || {};
      merged.platforms[id] = {
        ...prev,
        ...patch,
        id,
        specialties: Array.isArray(patch?.specialties)
          ? [...patch.specialties]
          : [...(prev.specialties || [])],
      };
    }
  }
  if (!PERMISSION_MODES.includes(merged.permissionMode)) merged.permissionMode = 'cli-defaults';
  if (!ROUTING_MODES.includes(merged.routingMode)) merged.routingMode = merged.planFirst ? 'plan-first' : 'auto';
  return merged;
}

export function loadGlobalConfig() {
  const defaults = createDefaultGlobalConfig();
  const saved = readJsonSafe(getGlobalConfigPath(), null);
  return deepMergeConfig(defaults, saved);
}

export function saveGlobalConfig(config) {
  writeJsonAtomic(getGlobalConfigPath(), config);
  return config;
}

export function getEffectiveConfig(projectRoot = null) {
  const globalCfg = loadGlobalConfig();
  if (!projectRoot) return globalCfg;
  const overrides = readJsonSafe(getProjectOverridesPath(projectRoot), null);
  if (!overrides) return globalCfg;
  return deepMergeConfig(globalCfg, overrides);
}

export function updateGlobalConfig(patch) {
  const current = loadGlobalConfig();
  const next = deepMergeConfig(current, patch);
  return saveGlobalConfig(next);
}

export function updateProjectOverrides(projectRoot, patch) {
  ensureHotswapDir(projectRoot);
  const filePath = getProjectOverridesPath(projectRoot);
  const current = readJsonSafe(filePath, {});
  const next = deepMergeConfig(current, patch);
  writeJsonAtomic(filePath, next);
  return getEffectiveConfig(projectRoot);
}

export function setPlatformEnabled(agentId, enabled, projectRoot = null) {
  const id = normalizePlatformId(agentId);
  const patch = { platforms: { [id]: { enabled: Boolean(enabled) } } };
  return projectRoot ? updateProjectOverrides(projectRoot, patch) : updateGlobalConfig(patch);
}

export function setPlatformSpecialties(agentId, specialties, projectRoot = null) {
  const id = normalizePlatformId(agentId);
  const clean = (Array.isArray(specialties) ? specialties : String(specialties).split(','))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const patch = { platforms: { [id]: { specialties: clean } } };
  return projectRoot ? updateProjectOverrides(projectRoot, patch) : updateGlobalConfig(patch);
}

export function setMainAgent(agentId, projectRoot = null) {
  const id = normalizePlatformId(agentId);
  const patch = { mainAgent: id };
  return projectRoot ? updateProjectOverrides(projectRoot, patch) : updateGlobalConfig(patch);
}

export function addCustomAgent(def) {
  const id = normalizePlatformId(def.id || def.name);
  if (!id || !/^[a-z0-9_-]+$/.test(id)) {
    throw new Error(`Invalid agent id "${def.id}". Use lowercase letters, numbers, hyphens, or underscores.`);
  }
  const specialties = Array.isArray(def.specialties)
    ? def.specialties.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : String(def.specialties || 'general').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  const runner = def.type === 'openai-http'
    ? {
        type: 'openai-http',
        baseUrl: def.baseUrl || 'http://127.0.0.1:11434/v1',
        model: def.model || 'llama3.2',
        apiKeyEnv: def.apiKeyEnv || '',
      }
    : {
        type: 'cli',
        command: def.command,
        args: Array.isArray(def.args) ? def.args : String(def.args || '{{prompt}}').split(/\s+/).filter(Boolean),
      };

  const entry = {
    id,
    name: def.name || id,
    shortName: def.shortName || def.name || id,
    icon: def.icon || '◆',
    accent: def.accent || '#f59e0b',
    tier: 3,
    adapterId: 'universal',
    enabled: def.enabled !== false,
    specialties,
    description: def.description || `Custom ${runner.type} connector (${id})`,
    quotaTokens: def.quotaTokens ?? null,
    quotaUsd: def.quotaUsd ?? null,
    custom: true,
    runner,
  };
  return updateGlobalConfig({ platforms: { [id]: entry } });
}

export function removeCustomAgent(agentId) {
  const id = normalizePlatformId(agentId);
  const cfg = loadGlobalConfig();
  if (!cfg.platforms[id]?.custom) {
    throw new Error(`Cannot remove built-in platform "${id}"; disable it instead.`);
  }
  delete cfg.platforms[id];
  if (cfg.mainAgent === id) cfg.mainAgent = 'claude';
  return saveGlobalConfig(cfg);
}
