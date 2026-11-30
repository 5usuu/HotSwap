import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Bundled files (UI pages, skill, templates). The packaged app has no repo on disk, so
 * scripts/build-exe.mjs puts them on globalThis.__HOTSWAP_BUNDLE; from source they are read
 * from the package folder.
 */
const bundle = () => globalThis.__HOTSWAP_BUNDLE || null;

export function isCompiled() {
  return Boolean(bundle());
}

function sourcePath(relPath) {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', relPath);
}

export function hasAsset(relPath) {
  return bundle() ? relPath in bundle().assets : fs.existsSync(sourcePath(relPath));
}

export function readAsset(relPath, fallback = null) {
  if (bundle()) return bundle().assets[relPath] ?? fallback;
  try {
    return fs.readFileSync(sourcePath(relPath), 'utf8');
  } catch {
    return fallback;
  }
}

/** Hash of every .mjs and .html file the Hub runs, so a stale background Hub is recognisable. */
export function hashSources(rootDir) {
  const files = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(mjs|html|md)$/.test(entry.name)) files.push(child);
    }
  };
  for (const dir of ['bin', 'src', 'ui', 'artifacts', 'skills', 'templates']) walk(dir);
  const hash = crypto.createHash('sha256');
  for (const file of files.sort()) {
    hash.update(file);
    hash.update(fs.readFileSync(path.join(rootDir, file)));
  }
  return hash.digest('hex').slice(0, 16);
}

// Taken once at load: the id must describe the code in memory, not what is on disk later.
const loadedBuildId = bundle() ? bundle().buildId : hashSources(sourcePath('.'));

export function getBuildId() {
  return loadedBuildId;
}
