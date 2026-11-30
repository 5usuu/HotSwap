import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../core/fs-utils.mjs';
import { isCompiled } from '../core/assets.mjs';

function whichSync(bin) {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(locator, [bin], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

/**
 * Locate an installed Chromium-based browser supporting frameless --app= standalone window mode.
 */
export function findAppBrowser() {
  const candidates = [];

  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      whichSync('msedge'),
      whichSync('chrome'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else {
    candidates.push(
      whichSync('microsoft-edge'),
      whichSync('google-chrome'),
      whichSync('chromium'),
      whichSync('chromium-browser'),
      whichSync('brave-browser'),
    );
  }

  for (const exe of candidates) {
    if (exe && fs.existsSync(exe)) {
      return {
        exe,
        argsForUrl(url) {
          return [`--app=${url}`, '--window-size=1360,860', '--new-window'];
        },
      };
    }
  }
  return null;
}

/**
 * Launch the HotSwap Control Room in a frameless native desktop app window (with browser fallback).
 */
export function launchAppWindow(url) {
  const appBrowser = findAppBrowser();
  if (appBrowser) {
    const child = spawn(appBrowser.exe, appBrowser.argsForUrl(url), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { mode: 'app-window', exe: appBrowser.exe };
  }

  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
  return { mode: 'browser', exe: null };
}

/**
 * Write double-click Windows launchers (silent HotSwap.vbs, HotSwap.cmd, and Pin-to-Desktop.cmd).
 */
export function writeWindowsLauncherScripts(repoRoot) {
  const binRel = 'bin\\hotswap.mjs';
  const runtimeFallback = typeof process.versions?.bun === 'string' ? 'bun' : 'node';
  const runtimeExe = process.execPath || runtimeFallback;
  const cmdPath = path.join(repoRoot, 'HotSwap.cmd');
  const vbsPath = path.join(repoRoot, 'HotSwap.vbs');
  const pinPath = path.join(repoRoot, 'Pin-to-Desktop.cmd');

  const cmdContent = `@echo off\r\ncd /d "%~dp0"\r\n"${runtimeExe}" "%~dp0${binRel}" app %*\r\n`;
  const vbsContent = [
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set shell = CreateObject("WScript.Shell")',
    'repoDir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'shell.CurrentDirectory = repoDir',
    `runtimeExe = ${JSON.stringify(runtimeExe)}`,
    'If Not fso.FileExists(runtimeExe) Then',
    `  runtimeExe = ${JSON.stringify(runtimeFallback)}`,
    'End If',
    `cmd = """" & runtimeExe & """ """ & repoDir & "\\${binRel}"" app"`,
    'shell.Run cmd, 0, False',
    '',
  ].join('\r\n');
  const pinContent = `@echo off\r\ncd /d "%~dp0"\r\n"${runtimeExe}" "%~dp0${binRel}" shortcut\r\npause\r\n`;

  atomicWriteFile(cmdPath, cmdContent);
  atomicWriteFile(vbsPath, vbsContent);
  atomicWriteFile(pinPath, pinContent);
  return { cmdPath, vbsPath, pinPath };
}

/**
 * Write macOS (.command) and Linux (.sh) double-click launchers for open-source parity.
 */
export function writeUnixLaunchers(repoRoot) {
  const runtime = typeof process.versions?.bun === 'string' ? 'bun' : 'node';
  const macPath = path.join(repoRoot, 'HotSwap.command');
  const linuxPath = path.join(repoRoot, 'hotswap-app.sh');
  const script = `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "$0")" && pwd)"\ncd "$DIR"\nexec ${runtime} "$DIR/bin/hotswap.mjs" app "$@"\n`;
  atomicWriteFile(macPath, script, { mode: 0o755 });
  atomicWriteFile(linuxPath, script, { mode: 0o755 });
  return { macPath, linuxPath };
}

/**
 * Create a Windows Desktop shortcut (%USERPROFILE%\Desktop\HotSwap.lnk) pointing to HotSwap.vbs.
 */
export function createDesktopShortcut(repoRoot, targetDir = null) {
  if (process.platform !== 'win32') {
    throw new Error('Desktop .lnk shortcuts are only supported on Windows.');
  }
  const builtExe = path.join(repoRoot, 'dist', 'HotSwap.exe');
  const exe = isCompiled() ? process.execPath : fs.existsSync(builtExe) ? builtExe : null;
  const vbsPath = exe ? null : writeWindowsLauncherScripts(repoRoot).vbsPath;
  const desktopDir = targetDir || path.join(os.homedir(), 'Desktop');
  const lnkPath = path.join(desktopDir, 'HotSwap.lnk');
  const browser = findAppBrowser();
  const iconLoc = browser?.exe ? `${browser.exe},0` : 'shell32.dll,44';
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell literal string
  const psScript = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut(${q(lnkPath)})`,
    `$sc.TargetPath = ${q(exe || 'wscript.exe')}`,
    `$sc.Arguments = ${q(exe ? '' : `//B "${vbsPath}"`)}`,
    `$sc.WorkingDirectory = ${q(exe ? path.dirname(exe) : repoRoot)}`,
    `$sc.IconLocation = ${q(iconLoc)}`,
    '$sc.Description = "HotSwap — Multi-Agent Control Room"',
    '$sc.Save()',
  ].join('; ');

  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  return lnkPath;
}
