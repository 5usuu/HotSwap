import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isWindows = process.platform === 'win32';

/** Places agent CLIs install to without adding themselves to PATH. */
function knownLocations(name) {
  if (!isWindows) return [path.join(os.homedir(), '.local', 'bin', name)];
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const found = [];
  if (name === 'codex') {
    // The Codex desktop install keeps one hashed folder per version.
    const base = path.join(local, 'OpenAI', 'Codex', 'bin');
    try {
      found.push(
        ...fs.readdirSync(base)
          .map((dir) => path.join(base, dir, 'codex.exe'))
          .filter((file) => fs.existsSync(file))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs),
      );
    } catch {
      // not installed this way
    }
  }
  if (name === 'agy') found.push(path.join(local, 'agy', 'bin', 'agy.exe'));
  if (name === 'claude') found.push(path.join(os.homedir(), '.local', 'bin', 'claude.exe'));
  if (name === 'hermes') found.push(path.join(local, 'hermes', 'bin', 'hermes.exe'));
  found.push(path.join(process.env.APPDATA || '', 'npm', `${name}.cmd`));
  return found;
}

export function resolveCommand(name) {
  if (!name) return null;
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  try {
    const out = execFileSync(isWindows ? 'where' : 'which', [name], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const hits = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // On Windows npm also drops an extensionless shell script that cannot be spawned.
    const best = isWindows
      ? hits.find((h) => /\.exe$/i.test(h)) || hits.find((h) => /\.(cmd|bat)$/i.test(h))
      : hits[0];
    if (best) return best;
  } catch {
    // not on PATH
  }
  return knownLocations(name).find((file) => fs.existsSync(file)) || null;
}

/**
 * Turn a command into something spawn() can start without a shell. npm's .cmd shims are
 * unwrapped to their JS entry so prompt text never passes through cmd.exe quoting.
 */
export function toSpawnable(command, args) {
  const resolved = resolveCommand(command);
  if (!resolved) return { cmd: command, args, error: `"${command}" is not installed (not found on this computer).` };
  if (!isWindows || !/\.(cmd|bat)$/i.test(resolved)) return { cmd: resolved, args };

  let shim = '';
  try {
    shim = fs.readFileSync(resolved, 'utf8');
  } catch {
    // handled below
  }
  const match = shim.match(/"%(?:~dp0|dp0%)\\?([^"]+\.(?:c|m)?js)"/i);
  const script = match ? path.join(path.dirname(resolved), match[1]) : null;
  const node = resolveCommand('node');
  if (script && node && fs.existsSync(script)) return { cmd: node, args: [script, ...args] };
  return { cmd: resolved, args, error: `Cannot safely start ${resolved}. Point this agent at its .exe instead.` };
}

/** Stop an agent together with everything it started. */
export function killProcessTree(child) {
  if (!child?.pid) return;
  try {
    if (isWindows) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // already gone
  }
}
