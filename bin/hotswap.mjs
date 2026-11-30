#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  DEFAULT_MAX_CHARS,
  normalizePlatformId,
} from '../src/core/constants.mjs';
import { resolveAdapterList } from '../src/adapters/index.mjs';
import {
  addCustomAgent,
  getEffectiveConfig,
  setMainAgent,
  setPlatformEnabled,
  setPlatformSpecialties,
  updateGlobalConfig,
} from '../src/core/config.mjs';
import { compileHandoff, copyToClipboard } from '../src/core/compiler.mjs';
import { findProjectRoot, readTextSafe } from '../src/core/fs-utils.mjs';
import { getGitSnapshot } from '../src/core/git.mjs';
import { processAgentHook } from '../src/core/hook-handler.mjs';
import { ensureDefaultProject, getActiveProject, listProjects, registerProject, setActiveProject } from '../src/core/projects.mjs';
import { getBuildId, hasAsset, isCompiled } from '../src/core/assets.mjs';
import { logApp, reportFatal } from '../src/server/app-log.mjs';
import { runBridge } from '../src/server/bridge.mjs';
import { captureSnapshot, computeFreshness, readHistory, readTelemetry } from '../src/core/snapshot.mjs';
import { archiveState, readState, writeState } from '../src/core/state.mjs';
import { clearCooldown, getUsageSummary, resetUsage } from '../src/core/usage.mjs';
import { detectInstalledRunners } from '../src/runners/registry.mjs';
import { HotswapOrchestrator } from '../src/runners/orchestrator.mjs';
import { createHubServer } from '../src/server/hub.mjs';
import { getOrCreateToken, rotateToken } from '../src/server/token.mjs';
import { createDesktopShortcut, launchAppWindow, writeUnixLaunchers, writeWindowsLauncherScripts } from '../src/server/app-launcher.mjs';
import { PACKAGE_ROOT } from '../src/adapters/base.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function readStdinSyncSafe() {
  try {
    if (process.stdin.isTTY) return '';
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // non-fatal
  }
}

function printHelp() {
  console.log(`HotSwap v1.0.0 — Universal All-Directional Agent Hotswap & Control Room

Usage:
  hotswap init [--global|--project] [--agents claude,codex,antigravity,cursor,opencode,hermes,universal] [--dir <path>]
  hotswap uninstall [--global|--project] [--agents ...] [--dir <path>]
  hotswap hook <agent> <event>                Lifecycle hook handler (reads stdin JSON)
  hotswap snapshot [--agent <id>] [--transcript <path>] [--dir <path>]
  hotswap pack [--format md|xml] [--max-chars 12000] [--copy] [--dir <path>]
  hotswap import [file|-] [--agent <id>] [--dir <path>]
  hotswap status [--json] [--dir <path>]
  hotswap done [--note "..."] [--dir <path>]

Multi-Agent Room & Orchestrator:
  hotswap say "<message with @agent>" [--main <id>] [--dir <path>]
  hotswap approve [--dir <path>]              Approve pending Delegation Plan
  hotswap swap <agent>                        Switch active Main Model (claude, antigravity, codex, ...)
  hotswap agents                              List connected platforms, specialties, usage & CLI probe
  hotswap enable <agent> / disable <agent>    Toggle a platform ON or OFF
  hotswap connect <id> --command <cmd> | --url <openai-v1-url> [--model <m>] [--specialties a,b]
  hotswap projects [add <dir> | use <dir>]    Manage Multi-Project Hub workspace list

Control Room & Standalone Desktop App (Optional On-Demand Localhost):
  hotswap app [--port 7420] [--dir <path>]    Open frameless standalone desktop app window (auto-exits on close)
  hotswap ui [--port 7420] [--dir <path>]     Launch Control Room in default browser + auto-exit on close
  hotswap serve [--port 7420] [--exit-on-close]
  hotswap launcher [--all]                    Generate double-click HotSwap.vbs / HotSwap.cmd / Pin-to-Desktop.cmd
  hotswap shortcut                            Create Desktop shortcut (HotSwap.lnk) on Windows
  hotswap token [show|rotate]                 Show or rotate local pairing Bearer token
`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  // Double-clicking the packaged app starts it with no arguments.
  const cmd = positionals[0] || (isCompiled() && !flags.help && !flags.version ? 'app' : undefined);

  if (flags.version) {
    console.log('hotswap 1.0.0');
    return;
  }
  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    return;
  }

  const projectRoot =
    cmd === 'app' && !flags.dir
      ? ensureDefaultProject()
      : findProjectRoot(flags.dir || getActiveProject(process.cwd()) || process.cwd());

  if (cmd === 'bridge') {
    await runBridge();
    process.exit(0);
  }

  if (cmd === 'hook') {
    const adapterId = positionals[1];
    const eventArg = positionals[2] || 'Stop';
    const rawStdin = readStdinSyncSafe();
    const result = processAgentHook({ adapterId, eventArg, rawStdin });
    if (result.stdout) process.stdout.write(result.stdout);
    process.exitCode = result.exitCode ?? 0;
    return;
  }

  if (cmd === 'init' || cmd === 'install') {
    const scope = flags.global ? 'global' : 'project';
    const adapters = resolveAdapterList(flags.agents || 'all');
    const results = adapters.map((a) => a.install({ scope, projectRoot }));
    registerProject(projectRoot);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, scope, projectRoot, results }, null, 2));
    } else {
      console.log(`HotSwap initialized (${scope}) for ${results.length} adapter(s):`);
      for (const r of results) {
        console.log(`  - ${r.adapter}: skill=${r.skillPath}${r.hooksPath ? ` hooks=${r.hooksPath}` : ''}`);
      }
    }
    return;
  }

  if (cmd === 'uninstall') {
    const scope = flags.global ? 'global' : 'project';
    const adapters = resolveAdapterList(flags.agents || 'all');
    const results = adapters.map((a) => a.uninstall({ scope, projectRoot }));
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, scope, results }, null, 2));
    } else {
      console.log(`HotSwap uninstalled (${scope}):`);
      for (const r of results) console.log(`  - ${r.adapter}`);
    }
    return;
  }

  if (cmd === 'snapshot') {
    const agentId = normalizePlatformId(flags.agent || 'manual') || 'manual';
    const res = captureSnapshot({
      projectRoot,
      agentId,
      event: flags.event || 'manual',
      transcriptPath: flags.transcript || null,
    });
    console.log(
      `Snapshot captured for ${projectRoot} (freshness=${res.freshness.status}, dirty=${res.telemetry.git.dirtyFiles.length})`,
    );
    return;
  }

  if (cmd === 'pack') {
    const format = flags.format === 'xml' ? 'xml' : 'md';
    const maxChars = Number(flags['max-chars'] || DEFAULT_MAX_CHARS);
    const out = compileHandoff(projectRoot, { format, maxChars });
    if (flags.copy) {
      const clip = copyToClipboard(out);
      if (!clip.ok) console.error(`Warning: ${clip.error}`);
      else console.error(`Copied ${format.toUpperCase()} handoff bundle (${out.length} chars) to clipboard via ${clip.tool}.`);
    }
    process.stdout.write(out);
    return;
  }

  if (cmd === 'import') {
    const target = positionals[1];
    const raw = !target || target === '-' ? readStdinSyncSafe() : readTextSafe(path.resolve(target), '');
    if (!raw || !raw.trim()) {
      throw new Error('No STATE.md content provided to import.');
    }
    const state = writeState(projectRoot, {
      raw,
      meta: { updated_by: normalizePlatformId(flags.agent || 'web-import') },
    });
    compileHandoff(projectRoot);
    console.log(`Imported STATE.md (status=${state.meta.status}, updated_by=${state.meta.updated_by}). HANDOFF.md refreshed.`);
    return;
  }

  if (cmd === 'status') {
    const config = getEffectiveConfig(projectRoot);
    const usage = getUsageSummary({ projectDir: projectRoot, scope: flags.scope || 'global', config });
    const state = readState(projectRoot);
    const git = getGitSnapshot(projectRoot);
    const freshness = computeFreshness(state, git);
    const telemetry = readTelemetry(projectRoot);
    const history = readHistory(projectRoot, 10);

    if (flags.json) {
      console.log(JSON.stringify({ projectRoot, config, usage, state, git, freshness, telemetry, history }, null, 2));
      return;
    }

    console.log(`Project:     ${projectRoot}`);
    console.log(`Main Model:  ${config.mainAgent} | Plan First: ${config.planFirst ? 'ON' : 'OFF'} | Permissions: ${config.permissionMode}`);
    console.log(`Freshness:   ${freshness.status} (${freshness.reason})`);
    console.log(`Task Status: ${state.exists ? `${state.meta.status} (${state.meta.task_id}) by @${state.meta.updated_by}` : 'none'}`);
    console.log(`Git:         ${git.isGit ? `${git.branch} @ ${git.headSha} (${git.dirtyFiles.length} dirty)` : 'non-git'}`);
    console.log(`Handoffs:    ${history.length} recorded`);
    return;
  }

  if (cmd === 'done') {
    const res = archiveState(projectRoot, flags.note || null);
    compileHandoff(projectRoot);
    console.log(res.archived ? `Task marked completed and archived to ${res.archiveFile}` : res.reason);
    return;
  }

  if (cmd === 'swap') {
    const nextAgent = normalizePlatformId(positionals[1]);
    if (!nextAgent) throw new Error('Specify a platform id: hotswap swap <claude|antigravity|codex|opencode|hermes|cursor|gemini>');
    const cfg = setMainAgent(nextAgent, flags.project ? projectRoot : null);
    console.log(`Main Model switched to @${cfg.mainAgent}`);
    return;
  }

  if (cmd === 'enable' || cmd === 'disable') {
    const id = normalizePlatformId(positionals[1]);
    if (!id) throw new Error(`Specify a platform id: hotswap ${cmd} <agent>`);
    setPlatformEnabled(id, cmd === 'enable', flags.project ? projectRoot : null);
    console.log(`Platform @${id} is now ${cmd === 'enable' ? 'ON' : 'OFF'}.`);
    return;
  }

  if (cmd === 'agents' || cmd === 'probe') {
    const config = getEffectiveConfig(projectRoot);
    const installed = detectInstalledRunners(config);
    const usage = getUsageSummary({ projectDir: projectRoot, scope: 'global', config });
    if (flags.json) {
      console.log(JSON.stringify({ platforms: config.platforms, installed, usage }, null, 2));
      return;
    }
    console.log('Connected Platforms:');
    for (const [id, p] of Object.entries(config.platforms)) {
      const probe = installed[id] || {};
      const u = usage[id] || {};
      const mainBadge = config.mainAgent === id ? ' [MAIN]' : '';
      const toggle = p.enabled ? 'ON ' : 'OFF';
      const cliState = probe.installed ? 'ready' : 'not-in-PATH';
      const cd = u.inCooldown ? ` COOLDOWN(${u.cooldownReason})` : '';
      console.log(
        `  ${p.icon} @${id.padEnd(12)} [${toggle}]${mainBadge} cli=${cliState.padEnd(11)} turns=${String(u.turns || 0).padEnd(3)} tokens=${u.totalTokens || 0}${cd} | ${(p.specialties || []).join(', ')}`,
      );
    }
    return;
  }

  if (cmd === 'connect') {
    const id = normalizePlatformId(positionals[1]);
    if (!id) throw new Error('Usage: hotswap connect <id> --command <cmd> | --url <baseUrl> [--model <model>]');
    const cfg = addCustomAgent({
      id,
      name: flags.name || id,
      type: flags.url ? 'openai-http' : 'cli',
      command: flags.command,
      args: flags.args,
      baseUrl: flags.url,
      model: flags.model,
      apiKeyEnv: flags['api-key-env'] || '',
      specialties: flags.specialties || 'custom',
    });
    console.log(`Connected custom agent @${id} (${cfg.platforms[id].runner.type}).`);
    return;
  }

  if (cmd === 'say') {
    const text = positionals.slice(1).join(' ');
    if (!text) throw new Error('Usage: hotswap say "<message>"');
    const orchestrator = new HotswapOrchestrator();
    orchestrator.on('message', (m) => {
      if (m.from !== 'user') console.log(`\n[@${m.from}]\n${m.text}\n`);
    });
    orchestrator.on('failover', (f) => console.error(`[HotSwap Auto-Failover] @${f.from} -> @${f.to} (${f.reason})`));
    const res = await orchestrator.handleUserMessage({
      projectRoot,
      text,
      mainAgentOverride: flags.main || null,
    });
    if (res.plan) {
      console.log('\nPlan First proposed. Run `hotswap approve` to execute this delegation plan.');
    }
    return;
  }

  if (cmd === 'approve') {
    const orchestrator = new HotswapOrchestrator();
    orchestrator.on('message', (m) => console.log(`\n[@${m.from}]\n${m.text}\n`));
    await orchestrator.approvePlan({ projectRoot });
    return;
  }

  if (cmd === 'projects') {
    const sub = positionals[1] || 'list';
    if (sub === 'add' && positionals[2]) {
      registerProject(positionals[2], flags.name || null);
      console.log(`Registered project ${path.resolve(positionals[2])}`);
      return;
    }
    if (sub === 'use' && positionals[2]) {
      const active = setActiveProject(positionals[2]);
      console.log(`Active project set to ${active}`);
      return;
    }
    const active = getActiveProject(projectRoot);
    for (const p of listProjects()) {
      console.log(`${p.dir === active ? '*' : ' '} ${p.name} — ${p.dir}${p.exists ? '' : ' (missing)'}`);
    }
    return;
  }

  if (cmd === 'config') {
    const patch = {};
    if (flags['plan-first'] !== undefined) {
      patch.planFirst = flags['plan-first'] === 'true' || flags['plan-first'] === true;
      patch.routingMode = patch.planFirst ? 'plan-first' : 'auto';
    }
    if (flags.permissions) patch.permissionMode = flags.permissions;
    if (flags['max-hops'] !== undefined) {
      patch.maxHops = flags['max-hops'] === 'unlimited' ? null : Number(flags['max-hops']);
    }
    if (flags.specialties && positionals[1]) {
      setPlatformSpecialties(positionals[1], flags.specialties);
    }
    if (Object.keys(patch).length > 0) updateGlobalConfig(patch);
    console.log(JSON.stringify(getEffectiveConfig(projectRoot), null, 2));
    return;
  }

  if (cmd === 'usage') {
    const sub = positionals[1];
    if (sub === 'reset') {
      resetUsage(positionals[2] || null);
      console.log('Usage reset.');
      return;
    }
    if (sub === 'clear-cooldown' && positionals[2]) {
      clearCooldown(positionals[2]);
      console.log(`Cleared cooldown for @${positionals[2]}.`);
      return;
    }
    const config = getEffectiveConfig(projectRoot);
    console.log(JSON.stringify(getUsageSummary({ projectDir: projectRoot, scope: flags.scope || 'global', config }), null, 2));
    return;
  }

  if (cmd === 'token') {
    const sub = positionals[1] || 'show';
    const token = sub === 'rotate' ? rotateToken() : getOrCreateToken();
    console.log(token);
    return;
  }

  if (cmd === 'launcher') {
    const targetDir = flags.dir ? path.resolve(flags.dir) : PACKAGE_ROOT;
    const files = writeWindowsLauncherScripts(targetDir);
    console.log(`Created launchers:\n  - Silent desktop launcher: ${files.vbsPath}\n  - Terminal launcher:       ${files.cmdPath}\n  - Desktop pin helper:      ${files.pinPath}`);
    if (flags.all) {
      const unix = writeUnixLaunchers(targetDir);
      console.log(`  - macOS launcher:          ${unix.macPath}\n  - Linux launcher:          ${unix.linuxPath}`);
    }
    return;
  }

  if (cmd === 'shortcut') {
    const lnkPath = createDesktopShortcut(PACKAGE_ROOT, flags.dir ? path.resolve(flags.dir) : null);
    console.log(`Created Desktop shortcut: ${lnkPath}`);
    return;
  }

  if (cmd === 'serve' || cmd === 'ui' || cmd === 'app') {
    const requestedPort = Number(flags.port || DEFAULT_HUB_PORT);
    const exitOnClose = cmd === 'ui' || cmd === 'app' ? flags['exit-on-close'] !== 'false' : Boolean(flags['exit-on-close']);
    const appRoute = hasAsset('artifacts/hotswap-app.html') ? '/v2' : '/';

    const makeHub = (listenPort) =>
      createHubServer({
        port: listenPort,
        host: DEFAULT_HUB_HOST,
        exitOnClose,
        closeGraceMs: cmd === 'app' ? 6000 : undefined,
        noClientTimeoutMs: cmd === 'app' ? 90000 : 0,
        defaultProjectDir: projectRoot,
        onAutoShutdown: () => {
          if (cmd === 'app') logApp('Hub stopped (window closed or never connected).');
          console.log('HotSwap Hub closed automatically after UI disconnected.');
          process.exit(0);
        },
      });

    let hub = makeHub(requestedPort);
    let info;
    try {
      info = await hub.listen();
    } catch (err) {
      if (cmd === 'app' && err?.code === 'EADDRINUSE') {
        const existingUrl = `http://${DEFAULT_HUB_HOST}:${requestedPort}`;
        try {
          const probe = await fetch(`${existingUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
          const json = await probe.json();
          // Only join a Hub running this exact code that stops itself again. An older or
          // manually started one stays untouched and we use a free port instead.
          if (probe.ok && json?.app === 'hotswap' && json.buildId === getBuildId() && json.exitOnClose) {
            const launched = launchAppWindow(`${existingUrl}${appRoute}`);
            console.log(`Attached to running HotSwap Hub at ${existingUrl}${appRoute} (${launched.mode}).`);
            return;
          }
        } catch {
          // Port owned by another process; fall through to ephemeral port
        }
        hub = makeHub(0);
        info = await hub.listen();
      } else {
        throw err;
      }
    }

    console.log(`HotSwap Local Hub listening on ${info.url}`);
    console.log(`Pairing Bearer Token: ${info.token}`);
    console.log(`Auto-exit on close:   ${exitOnClose ? 'enabled' : 'disabled'}`);
    if (cmd === 'app') {
      const targetUrl = `${info.url}${appRoute}`;
      const launched = launchAppWindow(targetUrl);
      logApp(`Window opened on ${info.url} (${launched.mode}), project ${projectRoot}`);
      console.log(`Opened HotSwap Desktop Window at ${targetUrl} (${launched.mode}${launched.exe ? `: ${launched.exe}` : ''}).`);
    } else if (cmd === 'ui' || flags.open) {
      openBrowserUrl(info.url);
    }
    process.on('SIGINT', async () => {
      await hub.close();
      process.exit(0);
    });
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run \`hotswap --help\` for usage.`);
}

main().catch((err) => {
  const startedAsApp = process.argv[2] === 'app' || (isCompiled() && process.argv.length <= 2);
  if (startedAsApp) reportFatal(err);
  console.error(`HotSwap error: ${err?.message || err}`);
  process.exitCode = 1;
});
