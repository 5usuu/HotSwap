// Builds dist/HotSwap.exe: one double-clickable file, no Bun or Node needed, no console window.
// Run with: bun scripts/build-exe.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashSources } from '../src/core/assets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const buildDir = path.join(distDir, '.build');
const outFile = path.join(distDir, process.platform === 'win32' ? 'HotSwap.exe' : 'HotSwap');
fs.mkdirSync(buildDir, { recursive: true });

const assetFiles = ['ui/index.html', 'artifacts/hotswap-app.html', 'skills/hotswap/SKILL.md', 'templates/agents-md-snippet.md'];
const bundle = {
  buildId: hashSources(root),
  assets: Object.fromEntries(assetFiles.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')])),
};

// bundle.mjs must be imported first so the data exists before any app module loads.
fs.writeFileSync(path.join(buildDir, 'bundle.mjs'), `globalThis.__HOTSWAP_BUNDLE = ${JSON.stringify(bundle)};\n`);
fs.writeFileSync(path.join(buildDir, 'entry.mjs'), "import './bundle.mjs';\nimport '../../bin/hotswap.mjs';\n");

const args = ['build', path.join(buildDir, 'entry.mjs'), '--compile', '--outfile', outFile];
if (process.platform === 'win32') args.push('--windows-hide-console');
execFileSync(process.versions.bun ? process.execPath : 'bun', args, { cwd: root, stdio: 'inherit' });
console.log(`Built ${outFile} (build ${bundle.buildId})`);

// The installed Claude artifact app starts the program from this fixed place.
const installDir = path.join(os.homedir(), '.hotswap', 'bin');
const installed = path.join(installDir, path.basename(outFile));
try {
  fs.mkdirSync(installDir, { recursive: true });
  for (const name of fs.readdirSync(installDir).filter((n) => n.endsWith('.old'))) {
    try {
      fs.rmSync(path.join(installDir, name));
    } catch {
      // that version is still running
    }
  }
  // Windows cannot overwrite a running program but can rename it, so an open app keeps
  // working and the next start gets the new version.
  if (fs.existsSync(installed)) fs.renameSync(installed, `${installed}.${Date.now()}.old`);
  fs.copyFileSync(outFile, installed);
  console.log(`Installed ${installed}`);
} catch (err) {
  console.warn(`Could not update ${installed} (close HotSwap and build again): ${err.message}`);
}
