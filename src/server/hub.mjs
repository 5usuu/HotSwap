import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import {
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  normalizePlatformId,
} from '../core/constants.mjs';
import {
  addCustomAgent,
  getEffectiveConfig,
  removeCustomAgent,
  setMainAgent,
  setPlatformEnabled,
  setPlatformSpecialties,
  updateGlobalConfig,
  updateProjectOverrides,
} from '../core/config.mjs';
import { compileHandoff } from '../core/compiler.mjs';
import { findProjectRoot, readTextSafe } from '../core/fs-utils.mjs';
import { getGitSnapshot } from '../core/git.mjs';
import {
  ensureDefaultProject,
  getActiveProject,
  isDisallowedSystemDir,
  listProjects,
  registerProject,
  removeProject,
  setActiveProject,
} from '../core/projects.mjs';
import { clearPendingPlan, getPendingPlan, readBoard } from '../core/board.mjs';
import { computeFreshness, readHistory, readTelemetry } from '../core/snapshot.mjs';
import { archiveState, readState, writeState } from '../core/state.mjs';
import { clearCooldown, getUsageSummary, resetUsage } from '../core/usage.mjs';
import { detectInstalledRunners } from '../runners/registry.mjs';
import { HotswapOrchestrator } from '../runners/orchestrator.mjs';
import { getOrCreateToken } from './token.mjs';
import { getBuildId, hasAsset, readAsset } from '../core/assets.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const HEARTBEAT_MS = 15000;

/**
 * DNS rebinding guard: a web page can point its own domain at 127.0.0.1, but the browser
 * then sends that domain as Host. Only loopback names may reach the Hub (and its token).
 */
function isLoopbackHostHeader(hostHeader) {
  const name = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '');
  return LOOPBACK_HOSTS.has(name);
}
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#6366f1"/><stop offset="100%" stop-color="#22d3ee"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="#0a0a0c"/><rect x="3" y="3" width="58" height="58" rx="13" fill="none" stroke="url(#g)" stroke-width="3"/><path d="M35 12L17 36h13l-2 16 19-25H34z" fill="url(#g)"/></svg>`;

function timingSafeMatch(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, data, corsOrigin = '*') {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function buildStatusPayload(projectRoot, usageScope = 'global') {
  const config = getEffectiveConfig(projectRoot);
  const usage = getUsageSummary({ projectDir: projectRoot, scope: usageScope, config });
  const installed = detectInstalledRunners(config);
  const state = projectRoot ? readState(projectRoot) : null;
  const git = projectRoot ? getGitSnapshot(projectRoot) : null;
  const freshness = projectRoot ? computeFreshness(state, git) : { status: 'NO_PROJECT', reason: 'No project selected' };
  const telemetry = projectRoot ? readTelemetry(projectRoot) : null;
  const history = projectRoot ? readHistory(projectRoot, 25) : [];
  const board = projectRoot ? readBoard(projectRoot, 100) : [];
  const pendingPlan = projectRoot ? getPendingPlan(projectRoot) : null;

  return {
    ok: true,
    activeProject: projectRoot,
    projects: listProjects(),
    config,
    usageScope,
    usage,
    installed,
    state,
    git,
    freshness,
    telemetry,
    history,
    board,
    pendingPlan,
  };
}

export function createHubServer({
  port = DEFAULT_HUB_PORT,
  host = DEFAULT_HUB_HOST,
  exitOnClose = false,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
  noClientTimeoutMs = 30000,
  defaultProjectDir = process.cwd(),
  runnerFn = null,
  token = null,
  onAutoShutdown = null,
} = {}) {
  const authToken = token || getOrCreateToken();
  if (defaultProjectDir && !isDisallowedSystemDir(defaultProjectDir)) {
    registerProject(findProjectRoot(defaultProjectDir));
  }

  const orchestrator = new HotswapOrchestrator({ runnerFn });
  const sseClients = new Set();
  let hadSseClient = false;
  let shutdownTimer = null;
  let noClientTimer = null;

  const broadcast = (eventName, payload) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  for (const evt of ['message', 'plan', 'plan:resolved', 'failover', 'turn:start', 'turn:end', 'chunk', 'usage', 'aborted']) {
    orchestrator.on(evt, (data) => broadcast(evt, data));
  }

  const scheduleIdleShutdownIfNeeded = () => {
    if (!exitOnClose || !hadSseClient || sseClients.size > 0) return;
    if (shutdownTimer) clearTimeout(shutdownTimer);
    shutdownTimer = setTimeout(() => {
      if (sseClients.size === 0) shutdownNow();
    }, closeGraceMs);
    shutdownTimer.unref?.();
  };

  const shutdownNow = () => {
    orchestrator.abort(); // closing the app also stops running agents
    server.close(() => onAutoShutdown?.());
    server.closeAllConnections?.();
  };

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: the HotSwap Hub only answers to localhost.');
      return;
    }
    const origin = req.headers.origin || '*';
    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }

    // Serve SVG favicon
    if (req.method === 'GET' && (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico')) {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(FAVICON_SVG);
      return;
    }

    // Serve local Web UI at /
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      let html = readAsset('ui/index.html', '<h1>HotSwap UI not found</h1>');
      // Only auto-inject local token when accessed directly on localhost UI
      html = html.replace('__HOTSWAP_BOOTSTRAP__', JSON.stringify({ token: authToken, host, port }));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    // Serve Claude v2 standalone HTML at /v2 with unconditional localhost auto-pairing
    if (req.method === 'GET' && (url.pathname === '/v2' || url.pathname === '/v2.html')) {
      if (!hasAsset('artifacts/hotswap-app.html')) {
        return sendJson(res, 404, { ok: false, error: 'artifacts/hotswap-app.html not found' }, origin);
      }
      let html = readAsset('artifacts/hotswap-app.html', '');
      if (!/^\s*<!doctype/i.test(html)) {
        html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0">\n${html}`;
      }
      const boundAddr = server.address();
      const activePort = typeof boundAddr === 'object' && boundAddr ? boundAddr.port : port;
      const hubBase = `http://${host}:${activePort}`;
      const bootstrapTag = `<link rel="icon" href="/favicon.svg">\n<script>try{localStorage.setItem('hotswap_url',${JSON.stringify(hubBase)});localStorage.setItem('hotswap_token',${JSON.stringify(authToken)});}catch(e){}</script>`;
      html = html.includes('</head>') ? html.replace('</head>', `${bootstrapTag}\n</head>`) : `${bootstrapTag}\n${html}`;
      // /v2 loads React from a CDN. Offline, fall back to the self-contained UI at /.
      html += `\n<script>addEventListener('load',function(){if(!window.React||!window.ReactDOM)location.replace('/')})</script>\n`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(
        res,
        200,
        {
          ok: true,
          app: 'hotswap',
          version: '1.0.0',
          buildId: getBuildId(),
          requiresAuth: true,
          exitOnClose,
          running: orchestrator.isRunning(),
          activeProject: getActiveProject(defaultProjectDir),
        },
        origin,
      );
    }

    // Auth check for all /api/* routes
    if (url.pathname.startsWith('/api/')) {
      const authHeader = req.headers.authorization || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const queryToken = url.searchParams.get('token') || '';
      if (!timingSafeMatch(bearer || queryToken, authToken)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing Bearer token' }, origin);
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': origin,
      });
      res.write('retry: 1000\n\n'); // reconnect well inside the close grace period
      const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
      heartbeat.unref?.();
      res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString(), running: orchestrator.isRunning() })}\n\n`);
      hadSseClient = true;
      if (noClientTimer) {
        clearTimeout(noClientTimer);
        noClientTimer = null;
      }
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
      }
      sseClients.add(res);
      req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
        scheduleIdleShutdownIfNeeded();
      });
      return;
    }

    const resolveProject = (explicitDir = null) => {
      if (explicitDir) return findProjectRoot(explicitDir);
      return getActiveProject(defaultProjectDir);
    };

    try {
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const scope = url.searchParams.get('usageScope') === 'project' ? 'project' : 'global';
        const proj = resolveProject(url.searchParams.get('dir'));
        return sendJson(res, 200, buildStatusPayload(proj, scope), origin);
      }

      if (req.method === 'GET' && url.pathname === '/api/projects') {
        return sendJson(
          res,
          200,
          { ok: true, activeProject: getActiveProject(defaultProjectDir), projects: listProjects() },
          origin,
        );
      }

      if (req.method === 'POST' && url.pathname === '/api/projects') {
        const body = await readJsonBody(req);
        if (!body.dir) return sendJson(res, 400, { ok: false, error: 'Missing dir' }, origin);
        if (!fs.existsSync(body.dir) || isDisallowedSystemDir(findProjectRoot(body.dir))) {
          return sendJson(res, 400, { ok: false, error: 'Pick an existing project folder (not your whole user folder or a system folder).' }, origin);
        }
        const reg = registerProject(body.dir, body.name || null);
        setActiveProject(body.dir);
        broadcast('projects', { activeProject: getActiveProject(defaultProjectDir), projects: listProjects() });
        return sendJson(res, 200, { ok: true, activeProject: getActiveProject(defaultProjectDir), projects: reg.projects }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/projects/select') {
        const body = await readJsonBody(req);
        if (!body.dir) return sendJson(res, 400, { ok: false, error: 'Missing dir' }, origin);
        const active = setActiveProject(body.dir);
        broadcast('projects', { activeProject: active, projects: listProjects() });
        return sendJson(res, 200, buildStatusPayload(active), origin);
      }

      if (req.method === 'DELETE' && url.pathname === '/api/projects') {
        const body = await readJsonBody(req);
        if (!body.dir) return sendJson(res, 400, { ok: false, error: 'Missing dir' }, origin);
        removeProject(body.dir);
        return sendJson(res, 200, { ok: true, activeProject: getActiveProject(defaultProjectDir), projects: listProjects() }, origin);
      }

      if (req.method === 'PUT' && url.pathname === '/api/state') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        const updated = writeState(proj, body.raw ? { raw: body.raw, meta: body.meta } : { meta: body.meta, sections: body.sections });
        const handoff = compileHandoff(proj);
        broadcast('state', { state: updated });
        return sendJson(res, 200, { ok: true, state: updated, handoff }, origin);
      }

      if (req.method === 'GET' && url.pathname === '/api/board') {
        const proj = resolveProject(url.searchParams.get('dir'));
        return sendJson(res, 200, { ok: true, board: readBoard(proj, 150), pendingPlan: getPendingPlan(proj) }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/say') {
        const body = await readJsonBody(req);
        if (!body.text || !String(body.text).trim()) {
          return sendJson(res, 400, { ok: false, error: 'Missing text' }, origin);
        }
        const proj = resolveProject(body.dir);
        if (body.async) {
          orchestrator
            .handleUserMessage({ projectRoot: proj, text: String(body.text), mainAgentOverride: body.mainAgent || null })
            .catch((err) => broadcast('error', { message: err.message }));
          return sendJson(res, 202, { ok: true, started: true }, origin);
        }
        const result = await orchestrator.handleUserMessage({
          projectRoot: proj,
          text: String(body.text),
          mainAgentOverride: body.mainAgent || null,
        });
        return sendJson(res, 200, { ok: true, ...result }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/approve') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        if (body.async) {
          orchestrator
            .approvePlan({ projectRoot: proj, planId: body.planId || null, editedSteps: body.steps || null })
            .catch((err) => broadcast('error', { message: err.message }));
          return sendJson(res, 202, { ok: true, started: true }, origin);
        }
        const result = await orchestrator.approvePlan({
          projectRoot: proj,
          planId: body.planId || null,
          editedSteps: body.steps || null,
        });
        return sendJson(res, 200, { ok: true, ...result }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/reject') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        const cleared = clearPendingPlan(proj, 'dismissed');
        broadcast('plan:resolved', { id: cleared?.id || null, status: 'dismissed' });
        return sendJson(res, 200, { ok: true, cleared }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/stop') {
        const aborted = orchestrator.abort();
        return sendJson(res, 200, { ok: true, aborted }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/roster') {
        const body = await readJsonBody(req);
        const proj = body.scope === 'project' ? resolveProject(body.dir) : null;
        let nextCfg;
        if (body.agentId && typeof body.enabled === 'boolean') {
          nextCfg = setPlatformEnabled(body.agentId, body.enabled, proj);
        } else if (body.agentId && body.specialties !== undefined) {
          nextCfg = setPlatformSpecialties(body.agentId, body.specialties, proj);
        } else if (body.mainAgent) {
          nextCfg = setMainAgent(body.mainAgent, proj);
        } else if (body.patch) {
          nextCfg = proj ? updateProjectOverrides(proj, body.patch) : updateGlobalConfig(body.patch);
        } else {
          return sendJson(res, 400, { ok: false, error: 'Unsupported roster update payload' }, origin);
        }
        broadcast('roster', { config: nextCfg });
        return sendJson(res, 200, { ok: true, config: nextCfg }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/roster/custom') {
        const body = await readJsonBody(req);
        const nextCfg = addCustomAgent(body);
        broadcast('roster', { config: nextCfg });
        return sendJson(res, 200, { ok: true, config: nextCfg }, origin);
      }

      if (req.method === 'DELETE' && url.pathname === '/api/roster/custom') {
        const body = await readJsonBody(req);
        const nextCfg = removeCustomAgent(body.id || body.agentId);
        broadcast('roster', { config: nextCfg });
        return sendJson(res, 200, { ok: true, config: nextCfg }, origin);
      }

      if (req.method === 'GET' && url.pathname === '/api/usage') {
        const proj = resolveProject(url.searchParams.get('dir'));
        const scope = url.searchParams.get('scope') === 'project' ? 'project' : 'global';
        const config = getEffectiveConfig(proj);
        return sendJson(res, 200, { ok: true, scope, usage: getUsageSummary({ projectDir: proj, scope, config }) }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/usage/reset') {
        const body = await readJsonBody(req);
        if (body.clearCooldownOnly && body.agentId) {
          clearCooldown(normalizePlatformId(body.agentId));
        } else {
          resetUsage(body.agentId || null);
        }
        broadcast('usage', { reset: true });
        return sendJson(res, 200, { ok: true }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/pack') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        const packed = compileHandoff(proj, {
          format: body.format === 'xml' ? 'xml' : 'md',
          maxChars: body.maxChars || 12000,
        });
        return sendJson(res, 200, { ok: true, format: body.format || 'md', content: packed }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/import') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        if (!body.raw) return sendJson(res, 400, { ok: false, error: 'Missing raw STATE.md text' }, origin);
        const state = writeState(proj, { raw: body.raw, meta: { updated_by: body.agentId || 'web-import' } });
        const handoff = compileHandoff(proj);
        broadcast('state', { state });
        return sendJson(res, 200, { ok: true, state, handoff }, origin);
      }

      if (req.method === 'POST' && url.pathname === '/api/done') {
        const body = await readJsonBody(req);
        const proj = resolveProject(body.dir);
        const resArchive = archiveState(proj, body.note || null);
        const handoff = compileHandoff(proj);
        broadcast('state', { archived: resArchive });
        return sendJson(res, 200, { ok: true, ...resArchive, handoff }, origin);
      }

      return sendJson(res, 404, { ok: false, error: `Not found: ${url.pathname}` }, origin);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' }, origin);
    }
  });

  return {
    server,
    authToken,
    orchestrator,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          if (exitOnClose && noClientTimeoutMs > 0) {
            noClientTimer = setTimeout(() => {
              if (!hadSseClient && sseClients.size === 0) shutdownNow();
            }, noClientTimeoutMs);
            noClientTimer.unref?.();
          }
          const addr = server.address();
          resolve({
            host,
            port: typeof addr === 'object' && addr ? addr.port : port,
            token: authToken,
            url: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`,
          });
        });
      });
    },
    close() {
      if (noClientTimer) clearTimeout(noClientTimer);
      if (shutdownTimer) clearTimeout(shutdownTimer);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
