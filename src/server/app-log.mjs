import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, getHotswapHome } from '../core/fs-utils.mjs';

export function getAppLogPath() {
  return path.join(getHotswapHome(), 'app.log');
}

export function logApp(message) {
  try {
    ensureDir(getHotswapHome());
    const file = getAppLogPath();
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.rmSync(file);
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // logging must never break the app
  }
}

/** The app has no terminal, so a start-up failure must show up as a window. */
export function reportFatal(err) {
  const message = err?.message || String(err);
  logApp(`FATAL ${err?.stack || message}`);
  if (process.platform !== 'win32') return;
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "(New-Object -ComObject WScript.Shell).Popup($env:HOTSWAP_ERROR, 0, 'HotSwap', 16)"],
      { env: { ...process.env, HOTSWAP_ERROR: `HotSwap could not start:\n\n${message}\n\nLog: ${getAppLogPath()}` }, windowsHide: true, stdio: 'ignore' },
    );
  } catch {
    // the log still has the details
  }
}
