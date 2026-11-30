import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHotswapHome, readJsonSafe, writeJsonAtomic, findProjectRoot } from './fs-utils.mjs';

function getProjectsFilePath() {
  return path.join(getHotswapHome(), 'projects.json');
}

export function isDisallowedSystemDir(dirPath) {
  if (!dirPath) return true;
  const resolved = path.resolve(dirPath).replace(/[\\/]+$/, '').toLowerCase();
  if (!resolved) return true;
  if (/^[a-z]:$/.test(resolved)) return true; // drive root like C:
  // The user home (and anything above it) would hand agents every personal file.
  const home = path.resolve(os.homedir()).toLowerCase();
  if (home === resolved || home.startsWith(resolved + path.sep)) return true;
  const sysRoot = (process.env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase();
  const winBlocked = [
    sysRoot,
    `${sysRoot}\\system32`,
    `${sysRoot}\\syswow64`,
  ];
  const posixBlocked = ['/', '/system', '/usr', '/bin', '/sbin', '/etc', '/var', '/windows', '/windows/system32'];
  return winBlocked.includes(resolved) || posixBlocked.includes(resolved);
}

export function loadProjectsRegistry() {
  const data = readJsonSafe(getProjectsFilePath(), null);
  if (data && Array.isArray(data.projects)) {
    const cleanProjects = data.projects.filter((p) => p?.dir && !isDisallowedSystemDir(p.dir));
    const activeValid = data.activeDir && !isDisallowedSystemDir(data.activeDir) ? data.activeDir : null;
    return {
      activeDir: activeValid || (cleanProjects[0]?.dir ?? null),
      projects: cleanProjects,
    };
  }
  return { activeDir: null, projects: [] };
}

export function listProjects() {
  return loadProjectsRegistry().projects.map((p) => ({
    ...p,
    exists: fs.existsSync(p.dir),
  }));
}

export function registerProject(dirPath, name = null) {
  const resolved = findProjectRoot(path.resolve(dirPath));
  const reg = loadProjectsRegistry();
  if (isDisallowedSystemDir(resolved)) {
    return reg;
  }
  const now = new Date().toISOString();
  const existing = reg.projects.find((p) => path.resolve(p.dir) === resolved);
  if (existing) {
    existing.lastOpenedAt = now;
    if (name) existing.name = name;
  } else {
    reg.projects.push({
      dir: resolved,
      name: name || path.basename(resolved) || resolved,
      addedAt: now,
      lastOpenedAt: now,
    });
  }
  if (!reg.activeDir) {
    reg.activeDir = resolved;
  }
  writeJsonAtomic(getProjectsFilePath(), reg);
  return reg;
}

export function setActiveProject(dirPath) {
  const resolved = findProjectRoot(path.resolve(dirPath));
  const reg = registerProject(resolved);
  reg.activeDir = resolved;
  writeJsonAtomic(getProjectsFilePath(), reg);
  return resolved;
}

export function getActiveProject(fallbackDir = null) {
  const reg = loadProjectsRegistry();
  if (reg.activeDir && fs.existsSync(reg.activeDir)) {
    return reg.activeDir;
  }
  if (reg.projects.length > 0) {
    const valid = reg.projects.find((p) => fs.existsSync(p.dir));
    if (valid) return valid.dir;
  }
  return fallbackDir ? findProjectRoot(fallbackDir) : null;
}

/**
 * Project the desktop app opens with. Never derived from the launch folder (for a
 * double-clicked app that is wherever the .exe happens to sit).
 */
export function ensureDefaultProject(baseDir = os.homedir()) {
  const active = getActiveProject(null);
  if (active) return active;
  const workspace = path.join(baseDir, 'HotSwap Workspace');
  fs.mkdirSync(workspace, { recursive: true });
  registerProject(workspace);
  return setActiveProject(workspace);
}

export function removeProject(dirPath) {
  const resolved = path.resolve(dirPath);
  const reg = loadProjectsRegistry();
  reg.projects = reg.projects.filter((p) => path.resolve(p.dir) !== resolved);
  if (reg.activeDir && path.resolve(reg.activeDir) === resolved) {
    reg.activeDir = reg.projects[0]?.dir ?? null;
  }
  writeJsonAtomic(getProjectsFilePath(), reg);
  return reg;
}
