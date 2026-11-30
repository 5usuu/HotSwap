import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// Isolate HOTSWAP_HOME and user home BEFORE importing core modules
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hotswap-test-'));
const ISOLATED_HOME = path.join(TEST_ROOT, 'hotswap-home');
const ISOLATED_USER_HOME = path.join(TEST_ROOT, 'user-home');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(ISOLATED_USER_HOME, { recursive: true });
process.env.HOTSWAP_HOME = ISOLATED_HOME;
process.env.HOTSWAP_TEST_USER_HOME = ISOLATED_USER_HOME;

const {
  addCustomAgent,
  archiveState,
  captureSnapshot,
  compileHandoff,
  createHubServer,
  findAppBrowser,
  findProjectRoot,
  getEffectiveConfig,
  getGitSnapshot,
  getUsageSummary,
  HotswapOrchestrator,
  isDisallowedSystemDir,
  listProjects,
  processAgentHook,
  readHistory,
  readState,
  redactSecrets,
  registerProject,
  resolveAdapterList,
  setActiveProject,
  setMainAgent,
  setPlatformEnabled,
  writeState,
  writeWindowsLauncherScripts,
} = await import('../src/index.mjs');

function initGitRepo(name) {
  const dir = path.join(TEST_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'line1\nline2\nline3\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ui.js'), 'ui1\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. All-directional multi-hop handoff chain
test('1. Multi-hop all-directional hotswap chain preserves STATE.md and lineage', async () => {
  const repo = initGitRepo('repo-chain');
  const agents = ['claude', 'codex', 'opencode', 'hermes', 'antigravity', 'cursor', 'claude'];
  writeState(repo, {
    meta: { status: 'active', task_id: 'multi-hop-auth', updated_by: 'claude', session_id: 's-1' },
    sections: {
      goal: 'Implement token refresh across backend and UI',
      cursor: '- **Current Step:** Step 1\n- **Next Atomic Action:** Update auth.js:42',
      decisions: '- Use sliding refresh window over fixed expiry',
      deadEnds: '- Do not use localStorage for refresh secret',
    },
  });

  for (let i = 0; i < agents.length; i += 1) {
    const agent = agents[i];
    const snap = getGitSnapshot(repo);
    writeState(repo, {
      meta: { updated_by: agent, session_id: `s-${i + 1}`, workspace_hash: snap.workspaceHash },
    });
    captureSnapshot({ projectRoot: repo, agentId: agent, sessionId: `s-${i + 1}`, event: 'Stop' });
  }

  const finalState = readState(repo);
  const history = readHistory(repo, 20);
  const handoff = fs.readFileSync(path.join(repo, '.hotswap', 'HANDOFF.md'), 'utf8');

  assert.equal(finalState.meta.updated_by, 'claude');
  assert.equal(history.length, agents.length);
  assert.match(handoff, /`FRESH`/);
  assert.match(handoff, /sliding refresh window/);
  assert.match(handoff, /Do not use localStorage/);
});

// 2. Sudden mid-edit crash / rate-limit recovery (STALE_AFTER_EDITS + patch + transcript error)
test('2. Mid-edit crash recovery flags STALE_AFTER_EDITS and captures diff & transcript error', async () => {
  const repo = initGitRepo('repo-crash');
  const initialHash = getGitSnapshot(repo).workspaceHash;
  writeState(repo, {
    meta: { status: 'active', task_id: 'crash-recovery', updated_by: 'claude', session_id: 'c-1', workspace_hash: initialHash },
    sections: { goal: 'Fix parser bug', cursor: '- **Next Atomic Action:** Edit app.js' },
  });

  // Simulate edits made without updating STATE.md + crash transcript
  fs.writeFileSync(path.join(repo, 'app.js'), 'line1\nBROKEN_LINE\nline3\n', 'utf8');
  const transcriptPath = path.join(TEST_ROOT, 'crash-transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ role: 'assistant', content: 'Editing app.js to handle null tokens' }),
      JSON.stringify({ role: 'tool_result', content: 'TypeError: Cannot read properties of undefined (reading token)' }),
    ].join('\n'),
    'utf8',
  );

  const res = captureSnapshot({
    projectRoot: repo,
    agentId: 'claude',
    sessionId: 'c-1',
    event: 'Stop',
    transcriptPath,
  });

  assert.equal(res.freshness.status, 'STALE_AFTER_EDITS');
  const handoff = fs.readFileSync(path.join(repo, '.hotswap', 'HANDOFF.md'), 'utf8');
  const patch = fs.readFileSync(path.join(repo, '.hotswap', 'workspace.patch'), 'utf8');
  assert.match(handoff, /STALE_AFTER_EDITS/);
  assert.match(handoff, /Cannot read properties of undefined/);
  assert.match(patch, /BROKEN_LINE/);
});

// 3. Per-agent hook contracts & completed-task silence
test('3. Hook contracts emit valid Antigravity/Claude responses and stay silent when completed', async () => {
  const repo = initGitRepo('repo-hooks');
  writeState(repo, {
    meta: { status: 'active', task_id: 'hook-test', updated_by: 'claude', session_id: 'claude-sess-1' },
    sections: { goal: 'Test hooks' },
  });

  // Antigravity SessionStart receives injectSteps
  const agyRes = processAgentHook({
    adapterId: 'antigravity',
    eventArg: 'SessionStart',
    rawStdin: JSON.stringify({ conversationId: 'agy-conv-9', workspacePaths: [repo], hookEventName: 'SessionStart' }),
  });
  const agyJson = JSON.parse(agyRes.stdout);
  assert.equal(agyRes.exitCode, 0);
  assert.ok(Array.isArray(agyJson.injectSteps));
  assert.match(agyJson.injectSteps[0].systemMessage.systemMessage, /Test hooks/);

  // Antigravity Stop emits empty decision
  const agyStop = processAgentHook({
    adapterId: 'antigravity',
    eventArg: 'Stop',
    rawStdin: JSON.stringify({ conversationId: 'agy-conv-9', cwd: repo, hookEventName: 'Stop' }),
  });
  assert.equal(JSON.parse(agyStop.stdout).decision, '');

  // Claude SessionStart injects stdout
  const claudeStart = processAgentHook({
    adapterId: 'claude-code',
    eventArg: 'SessionStart',
    rawStdin: JSON.stringify({ session_id: 'claude-sess-2', cwd: repo, hook_event_name: 'SessionStart' }),
  });
  assert.equal(claudeStart.exitCode, 0);
  assert.match(claudeStart.stdout, /HotSwap Auto-Resume Brief/);

  // Invalid stdin does not throw
  const badRes = processAgentHook({ adapterId: 'claude-code', eventArg: 'Stop', rawStdin: '{broken json' });
  assert.equal(badRes.exitCode, 0);

  // Completed task emits no injection
  archiveState(repo, 'done');
  const afterDone = processAgentHook({
    adapterId: 'antigravity',
    eventArg: 'SessionStart',
    rawStdin: JSON.stringify({ conversationId: 'agy-conv-10', cwd: repo, hookEventName: 'SessionStart' }),
  });
  assert.deepEqual(JSON.parse(afterDone.stdout), {});
});

// 4. Plan-First delegation + Parallel Isolated Git Worktrees + Conflict Auto-Resolve
test('4. Plan-First delegation executes parallel isolated worktrees and auto-resolves merge conflict', async () => {
  const repo = initGitRepo('repo-worktree');
  setMainAgent('claude');
  writeState(repo, {
    meta: { status: 'active', task_id: 'parallel-wt', updated_by: 'claude' },
    sections: { goal: 'Build UI and backend in parallel' },
  });

  // Scenario A: Clean parallel worktree edits on disjoint files
  const orchClean = new HotswapOrchestrator({
    runnerFn: async ({ agentId, cwd }) => {
      if (agentId === 'claude') {
        return {
          ok: true,
          text: [
            'Here is the delegation plan:',
            '```hotswap-plan',
            JSON.stringify({
              summary: 'Split UI to Antigravity and backend to Codex',
              steps: [
                { id: 's1', agent: 'antigravity', task: 'Edit ui.js', mode: 'write', parallelGroup: 'g1' },
                { id: 's2', agent: 'codex', task: 'Edit app.js', mode: 'write', parallelGroup: 'g1' },
              ],
            }),
            '```',
          ].join('\n'),
          inputTokens: 100,
          outputTokens: 50,
        };
      }
      if (agentId === 'antigravity') {
        fs.writeFileSync(path.join(cwd, 'ui.js'), 'ui1\nui-from-agy\n', 'utf8');
        return { ok: true, text: 'Updated ui.js @user', inputTokens: 80, outputTokens: 40 };
      }
      if (agentId === 'codex') {
        fs.writeFileSync(path.join(cwd, 'app.js'), 'line1\nline2\ncodex-backend\n', 'utf8');
        return { ok: true, text: 'Updated app.js @user', inputTokens: 90, outputTokens: 40 };
      }
      return { ok: true, text: 'ok' };
    },
  });

  const planRes = await orchClean.handleUserMessage({ projectRoot: repo, text: 'Build UI and backend' });
  assert.ok(planRes.plan);
  assert.equal(planRes.plan.steps.length, 2);

  await orchClean.approvePlan({ projectRoot: repo, planId: planRes.plan.id });
  assert.match(fs.readFileSync(path.join(repo, 'ui.js'), 'utf8'), /ui-from-agy/);
  assert.match(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), /codex-backend/);

  // Scenario B: Overlapping edit triggers conflict -> Main Model auto-resolves
  const orchConflict = new HotswapOrchestrator({
    runnerFn: async ({ agentId, cwd, prompt }) => {
      if (agentId === 'antigravity') {
        fs.writeFileSync(path.join(cwd, 'app.js'), 'AGY_TOP\nline2\ncodex-backend\n', 'utf8');
        return { ok: true, text: 'AGY touched app.js line 1' };
      }
      if (agentId === 'codex') {
        fs.writeFileSync(path.join(cwd, 'app.js'), 'CODEX_TOP\nline2\ncodex-backend\n', 'utf8');
        return { ok: true, text: 'Codex touched app.js line 1' };
      }
      if (agentId === 'claude' && prompt.includes('Resolve git merge conflicts')) {
        fs.writeFileSync(path.join(cwd, 'app.js'), 'MERGED_BY_CLAUDE\nline2\ncodex-backend\n', 'utf8');
        execFileSync('git', ['add', 'app.js'], { cwd, stdio: 'ignore' });
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'resolved', '--no-verify'], {
          cwd,
          stdio: 'ignore',
        });
        return { ok: true, text: 'Conflict cleanly resolved and verified @user' };
      }
      return { ok: true, text: 'ok' };
    },
  });

  await orchConflict.approvePlan({
    projectRoot: repo,
    editedSteps: [
      { id: 'c1', agent: 'antigravity', task: 'Edit line 1 of app.js', mode: 'write', parallelGroup: 'cg' },
      { id: 'c2', agent: 'codex', task: 'Also edit line 1 of app.js', mode: 'write', parallelGroup: 'cg' },
    ],
  });
  assert.match(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), /MERGED_BY_CLAUDE/);
});

// 5. Rate-limit auto-failover + Unlimited hops + Smart Cycle Guard
test('5. Rate-limit auto-failover skips disabled agents, supports 5+ unlimited hops, and cycle guard halts stalls', async () => {
  const repo = initGitRepo('repo-failover');
  setPlatformEnabled('gemini', false); // disabled must NOT receive failover

  let hopSeq = 0;
  const orch = new HotswapOrchestrator({
    runnerFn: async ({ agentId }) => {
      if (agentId === 'claude' && hopSeq === 0) {
        return { ok: false, rateLimited: true, error: '429 rate limit exceeded', text: '' };
      }
      hopSeq += 1;
      // Chain across 5 hops (no artificial cap!) then terminate with @user
      if (hopSeq === 1) {
        fs.writeFileSync(path.join(repo, 'app.js'), `hop-${hopSeq}\n`, 'utf8');
        return { ok: true, text: 'Hop 1 done, passing to @codex' };
      }
      if (hopSeq === 2) {
        fs.writeFileSync(path.join(repo, 'app.js'), `hop-${hopSeq}\n`, 'utf8');
        return { ok: true, text: 'Hop 2 done, passing to @opencode' };
      }
      if (hopSeq === 3) {
        fs.writeFileSync(path.join(repo, 'app.js'), `hop-${hopSeq}\n`, 'utf8');
        return { ok: true, text: 'Hop 3 done, passing to @hermes' };
      }
      if (hopSeq === 4) {
        fs.writeFileSync(path.join(repo, 'app.js'), `hop-${hopSeq}\n`, 'utf8');
        return { ok: true, text: 'Hop 4 done, passing to @antigravity' };
      }
      return { ok: true, text: 'Hop 5 complete! @user' };
    },
  });

  // Explicit @claude in Auto mode
  await orch.handleUserMessage({ projectRoot: repo, text: '@claude refactor backend architecture and tests' });
  assert.equal(hopSeq, 5);

  const usage = getUsageSummary({ projectDir: repo, scope: 'global', config: getEffectiveConfig(repo) });
  assert.equal(usage.claude.inCooldown, true);
  assert.equal(usage.gemini.turns, 0);

  // Cycle guard test: bounce @codex <-> @opencode with zero git/state progress
  const orchLoop = new HotswapOrchestrator({
    runnerFn: async ({ agentId }) => ({
      ok: true,
      text: agentId === 'codex' ? 'Ping @opencode' : 'Pong @codex',
    }),
  });
  const loopRes = await orchLoop.handleUserMessage({ projectRoot: repo, text: '@codex start pingpong' });
  assert.equal(loopRes.results.length, 4);
});

// 6. Secret redaction, budget enforcement & XML web chatbot round-trip
test('6. Secret redaction, char budget enforcement, and XML web-chatbot pack/import', async () => {
  const dirty = 'ANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890\nGITHUB=ghp_1234567890abcdefghijklmnop\nBearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
  const cleaned = redactSecrets(dirty);
  assert.doesNotMatch(cleaned, /sk-ant-api03/);
  assert.doesNotMatch(cleaned, /ghp_123456/);
  assert.doesNotMatch(cleaned, /eyJhbGciOi/);

  const repo = initGitRepo('repo-xml');
  writeState(repo, {
    meta: { status: 'active', task_id: 'xml-roundtrip', updated_by: 'claude' },
    sections: { goal: 'Roundtrip via Claude web', decisions: 'A'.repeat(6000) },
  });
  const xml = compileHandoff(repo, { format: 'xml', maxChars: 2500 });
  assert.ok(xml.length <= 2560);
  assert.match(xml, /<hotswap_handoff/);

  // Import updated STATE.md back
  writeState(repo, {
    raw: `---\nhotswap_schema: 1\nstatus: active\ntask_id: xml-roundtrip\nupdated_by: chatgpt-web\n---\n\n# Active Goal\nUpdated in web chat\n`,
  });
  const imported = readState(repo);
  assert.equal(imported.meta.updated_by, 'chatgpt-web');
  assert.match(imported.sections.goal, /Updated in web chat/);
});

// 7. Git hygiene (.git/info/exclude) in regular repo, worktree & non-git folder
test('7. Git hygiene excludes .hotswap/ in repos, worktrees, and supports non-git dirs', async () => {
  const repo = initGitRepo('repo-git-hygiene');
  compileHandoff(repo);
  const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  assert.equal(statusOut.trim(), '');

  const nonGit = path.join(TEST_ROOT, 'non-git-dir');
  fs.mkdirSync(nonGit, { recursive: true });
  const nonGitHandoff = compileHandoff(nonGit);
  assert.match(nonGitHandoff, /non-git/);
});

// 8. Idempotent init & clean uninstall across all adapters
test('8. Idempotent init and clean uninstall preserve pre-existing user hooks', async () => {
  const repo = initGitRepo('repo-install');
  // Seed pre-existing Claude hook & AGENTS.md content
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } }, null, 2),
  );
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Existing Project Rules\nKeep strict types.\n');

  const adapters = resolveAdapterList('all');
  adapters.forEach((a) => a.install({ scope: 'project', projectRoot: repo }));
  adapters.forEach((a) => a.install({ scope: 'project', projectRoot: repo }));

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.hooks.Stop.length, 2); // 1 user + 1 hotswap (no duplicate!)
  const agentsMd = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.equal(agentsMd.match(/<!-- hotswap:start -->/g).length, 1);

  adapters.forEach((a) => a.uninstall({ scope: 'project', projectRoot: repo }));
  const claudeAfter = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeAfter.hooks.Stop.length, 1);
  assert.equal(claudeAfter.hooks.Stop[0].hooks[0].command, 'echo user-hook');
  const agentsAfter = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.match(agentsAfter, /Keep strict types/);
  assert.doesNotMatch(agentsAfter, /hotswap:start/);
});

// 9. Multi-project registry, custom connector & project usage scope
test('9. Multi-project registry, custom connector, and project-scoped usage', async () => {
  const r1 = initGitRepo('repo-proj-1');
  const r2 = initGitRepo('repo-proj-2');
  registerProject(r1, 'Alpha');
  registerProject(r2, 'Beta');
  setActiveProject(r2);
  assert.ok(listProjects().length >= 2);

  const cfg = addCustomAgent({
    id: 'local-ollama',
    name: 'Local Ollama',
    type: 'openai-http',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-coder',
    specialties: 'local-models,refactor',
  });
  assert.equal(cfg.platforms['local-ollama'].runner.type, 'openai-http');
});

// 10. Local Hub HTTP/SSE, Bearer auth, CORS, and --exit-on-close auto-shutdown
test('10. Local Hub enforces Bearer auth, serves API/SSE, and auto-exits on close', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const repo = initGitRepo('repo-hub');
  let autoShutdownCalled = false;
  let resolveShutdown;
  const shutdownPromise = new Promise((r) => { resolveShutdown = r; });

  const hub = createHubServer({
    port: 0,
    host: '127.0.0.1',
    exitOnClose: true,
    closeGraceMs: 120,
    defaultProjectDir: repo,
    runnerFn: async ({ agentId }) => ({ ok: true, text: `Mock reply from @${agentId} @user`, inputTokens: 10, outputTokens: 15 }),
    onAutoShutdown: () => {
      autoShutdownCalled = true;
      resolveShutdown();
    },
  });

  function invokeHub({ method = 'GET', url = '/', headers = {}, body = null }) {
    return new Promise((resolve) => {
      const req = new PassThrough();
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:7420', ...headers };

      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      const chunks = [];
      res.writeHead = (status, hdrs = {}) => {
        res.statusCode = status;
        for (const [k, v] of Object.entries(hdrs)) {
          res.headers[k.toLowerCase()] = v;
        }
      };
      res.write = (chunk) => {
        chunks.push(Buffer.from(String(chunk)));
        res.emit('chunk', String(chunk));
        return true;
      };
      res.end = (chunk) => {
        if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      };

      hub.server.emit('request', req, res);
      if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  }

  const info = await hub.listen();
  assert.ok(info.port > 0);
  try {
    // 401 without token
    const unauth = await invokeHub({ method: 'GET', url: '/api/status' });
    assert.equal(unauth.status, 401);

    // 200 with Bearer token + CORS check
    const authRes = await invokeHub({
      method: 'GET',
      url: '/api/status',
      headers: { authorization: `Bearer ${info.token}`, origin: 'https://claude.ai' },
    });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.headers['access-control-allow-origin'], 'https://claude.ai');
    assert.equal(authRes.headers['access-control-allow-private-network'], 'true');
    assert.equal(authRes.json().ok, true);

    // Switch Main Model via API
    const rosterRes = await invokeHub({
      method: 'POST',
      url: '/api/roster',
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: { mainAgent: 'antigravity' },
    });
    assert.equal(rosterRes.json().config.mainAgent, 'antigravity');

    // Connect SSE client and disconnect to trigger --exit-on-close
    const sseReq = new PassThrough();
    sseReq.method = 'GET';
    sseReq.url = `/api/events?token=${encodeURIComponent(info.token)}`;
    sseReq.headers = { host: '127.0.0.1:7420' };
    const sseRes = new EventEmitter();
    const sseData = [];
    sseRes.writeHead = () => {};
    sseRes.write = (c) => { sseData.push(String(c)); return true; };
    sseRes.end = () => {};

    hub.server.emit('request', sseReq, sseRes);
    await new Promise((r) => setTimeout(r, 20));
    assert.match(sseData.join(''), /event: connected/);

    sseReq.emit('close');
    await Promise.race([
      shutdownPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Auto-shutdown timed out')), 3000)),
    ]);
    assert.equal(autoShutdownCalled, true);
  } finally {
    await hub.close().catch(() => {});
  }
});

// 11. System-directory project guard + native app browser detection + launcher generation
test('11. Disallows system directories and generates desktop app launchers cleanly', async () => {
  assert.equal(isDisallowedSystemDir('C:\\Windows\\System32'), true);
  assert.equal(isDisallowedSystemDir('C:\\Windows'), true);
  assert.equal(isDisallowedSystemDir(REPO_ROOT), false);

  const beforeCount = listProjects().length;
  registerProject('C:\\Windows\\System32');
  assert.equal(listProjects().length, beforeCount);

  const browser = findAppBrowser();
  if (browser) {
    assert.ok(typeof browser.exe === 'string' && browser.exe.length > 0);
    assert.ok(browser.argsForUrl('http://127.0.0.1:7420').includes('--app=http://127.0.0.1:7420'));
  }

  const tmpLauncherDir = path.join(TEST_ROOT, 'launcher-out');
  fs.mkdirSync(tmpLauncherDir, { recursive: true });
  const files = writeWindowsLauncherScripts(tmpLauncherDir);
  assert.match(fs.readFileSync(files.cmdPath, 'utf8'), /bin\\hotswap\.mjs.*app/);
  const vbsText = fs.readFileSync(files.vbsPath, 'utf8');
  assert.match(vbsText, /bin\\hotswap\.mjs.*app/);
  assert.match(vbsText, /shell\.Run cmd, 0, False/);
  assert.match(fs.readFileSync(files.pinPath, 'utf8'), /shortcut/);
});

// 12. findProjectRoot ignores global ~/.hotswap dir, /v2 unconditionally pairs, /favicon.svg works, no-client timeout shuts down
test('12. findProjectRoot ignores global HOTSWAP_HOME, /v2 auto-pairs unconditionally, and no-client timeout closes Hub', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const simUserHome = path.join(TEST_ROOT, 'sim-user-home');
  const simGlobalHotswap = path.join(simUserHome, '.hotswap');
  const plainProject = path.join(simUserHome, 'Projects', 'plain-app');
  const realProject = path.join(simUserHome, 'Projects', 'real-proj');
  const realSubdir = path.join(realProject, 'src', 'components');
  fs.mkdirSync(simGlobalHotswap, { recursive: true });
  fs.mkdirSync(plainProject, { recursive: true });
  fs.mkdirSync(path.join(realProject, '.hotswap'), { recursive: true });
  fs.mkdirSync(realSubdir, { recursive: true });

  const prevTestHome = process.env.HOTSWAP_TEST_USER_HOME;
  process.env.HOTSWAP_TEST_USER_HOME = simUserHome;
  try {
    assert.equal(findProjectRoot(plainProject), plainProject);
    assert.equal(findProjectRoot(realSubdir), realProject);
  } finally {
    process.env.HOTSWAP_TEST_USER_HOME = prevTestHome;
  }

  let noClientShutdown = false;
  let resolveNoClient;
  const noClientPromise = new Promise((r) => { resolveNoClient = r; });

  const hub = createHubServer({
    port: 0,
    host: '127.0.0.1',
    exitOnClose: true,
    noClientTimeoutMs: 120,
    defaultProjectDir: REPO_ROOT,
    onAutoShutdown: () => {
      noClientShutdown = true;
      resolveNoClient();
    },
  });
  const info = await hub.listen();
  try {
    const fetchInProc = (reqUrl) =>
      new Promise((resolve) => {
        const req = new PassThrough();
        req.method = 'GET';
        req.url = reqUrl;
        req.headers = { host: `127.0.0.1:${info.port}` };
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        const chunks = [];
        res.writeHead = (s, hdrs = {}) => {
          res.statusCode = s;
          res.headers = hdrs;
        };
        res.write = (c) => { chunks.push(Buffer.from(String(c))); return true; };
        res.end = (c) => {
          if (c) chunks.push(Buffer.from(String(c)));
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
        };
        hub.server.emit('request', req, res);
        req.end();
      });

    const v2Res = await fetchInProc('/v2');
    assert.equal(v2Res.status, 200);
    assert.match(v2Res.text, /HotSwap Control Room/);
    assert.match(v2Res.text, /localStorage\.setItem\('hotswap_url'/);
    assert.match(v2Res.text, /localStorage\.setItem\('hotswap_token'/);
    assert.doesNotMatch(v2Res.text, /if\(!localStorage\.getItem\('hotswap_url'\)\)/);
    assert.match(v2Res.text, /favicon\.svg/);

    const icoRes = await fetchInProc('/favicon.svg');
    assert.equal(icoRes.status, 200);
    assert.match(icoRes.headers['Content-Type'], /image\/svg\+xml/);

    await Promise.race([
      noClientPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('noClientTimeoutMs did not fire')), 2500)),
    ]);
    assert.equal(noClientShutdown, true);
  } finally {
    await hub.close().catch(() => {});
  }
});

// 13. Regressions found on a real Windows PC: DNS rebinding, home folder as project, wrong CLI flags
test('13. Hub rejects foreign Host headers, home is not a project, CLI flags match the installed tools', async () => {
  const http = await import('node:http');
  const { buildCliInvocation } = await import('../src/runners/registry.mjs');

  const hub = createHubServer({ port: 0, host: '127.0.0.1', defaultProjectDir: REPO_ROOT });
  const info = await hub.listen();
  try {
    const get = (route, hostHeader) =>
      new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: info.port, path: route, headers: { host: hostHeader } }, (res) => {
          let text = '';
          res.on('data', (c) => { text += c; });
          res.on('end', () => resolve({ status: res.statusCode, text }));
        }).on('error', reject);
      });
    for (const route of ['/', '/v2', '/api/health']) {
      const bad = await get(route, `evil.example:${info.port}`);
      assert.equal(bad.status, 403);
      assert.ok(!bad.text.includes(info.token));
    }
    const health = JSON.parse((await get('/api/health', `localhost:${info.port}`)).text);
    assert.equal(health.app, 'hotswap');
    assert.match(health.buildId, /^[0-9a-f]{16}$/);
  } finally {
    await hub.close();
  }

  assert.equal(isDisallowedSystemDir(os.homedir()), true);
  assert.equal(isDisallowedSystemDir(path.dirname(os.homedir())), true);
  assert.equal(isDisallowedSystemDir(path.join(os.homedir(), 'code', 'app')), false);

  const argsFor = (id, mode) => buildCliInvocation(id, {}, 'hi', mode, REPO_ROOT).args;
  for (const mode of ['cli-defaults', 'workspace-auto', 'read-only']) {
    assert.ok(!argsFor('antigravity', mode).includes('--yolo'));
    assert.ok(!argsFor('codex', mode).includes('--full-auto'));
    assert.ok(argsFor('antigravity', mode).includes('--add-dir'));
  }
  assert.ok(!argsFor('claude', 'workspace-auto').includes('--dangerously-skip-permissions'));
});

// 14. Seen on a real PC: successful or unrelated runs were marked as rate limited
test('14. Only a failed run that reports a limit counts as rate limited', async () => {
  const { parseRunnerOutput } = await import('../src/runners/registry.mjs');
  const { selectFailoverAgent } = await import('../src/runners/orchestrator.mjs');
  const prompt = 'Handoff\nAuto-Failover: @codex hit a rate limit/quota cap.\nError: HTTP 429 seen earlier';
  const stream = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

  const claudeOk = parseRunnerOutput('claude', stream(
    { type: 'system', subtype: 'hook_response', output: 'docs about rate limit and 429' },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    { type: 'result', subtype: 'success', is_error: false, result: 'OK' },
  ), '', { exitCode: 0, prompt });
  assert.deepEqual([claudeOk.rateLimited, claudeOk.failed, claudeOk.text], [false, false, 'OK']);

  const codexOk = parseRunnerOutput('codex', 'Tests pass. The API answers 429 when the rate limit is hit.', prompt, { exitCode: 0, prompt });
  assert.equal(codexOk.rateLimited, false);

  const echoed = parseRunnerOutput('codex', '', `${prompt}\nerror: sandbox could not start`, { exitCode: 1, prompt });
  assert.deepEqual([echoed.rateLimited, echoed.failed], [false, true]);

  const hooksOnly = parseRunnerOutput('claude', stream({ type: 'system', subtype: 'hook_started' }), '', { exitCode: 1, prompt });
  assert.ok(!hooksOnly.text.includes('hook_started'));

  const realClaude = parseRunnerOutput('claude', stream({ type: 'result', is_error: true, result: "You've hit your limit, resets 3pm" }), '', { exitCode: 1, prompt });
  assert.equal(realClaude.rateLimited, true);
  const realCodex = parseRunnerOutput('codex', '', 'ERROR: stream error: 429 Too Many Requests', { exitCode: 1, prompt });
  assert.equal(realCodex.rateLimited, true);

  const config = getEffectiveConfig(null);
  const next = selectFailoverAgent({ failedAgentId: 'claude', config, usage: {}, installed: { hermes: { installed: true } } });
  assert.equal(next, 'hermes');
});

// 15. Found by the agents in a real room: aborted and silent turns
test('15. Aborted turns save no raw output and every turn reports an outcome', async () => {
  const { executeAgentTurn } = await import('../src/runners/registry.mjs');
  const abortController = new AbortController();
  const output = '{"type":"system","subtype":"hook_started"}\n{"type":"result"';
  const result = await executeAgentTurn({
    agentId: 'claude',
    platform: {
      runner: {
        type: 'cli',
        command: process.execPath,
        args: ['-e', `console.log(${JSON.stringify(output)}); setTimeout(() => {}, 5000);`],
      },
    },
    cwd: REPO_ROOT,
    prompt: 'Run the abort regression',
    signal: abortController.signal,
    onChunk: () => abortController.abort(),
  });
  assert.deepEqual([result.aborted, result.ok, result.text, result.error], [true, false, '', 'Aborted by user']);

  const project = initGitRepo('outcome-room');
  const { readBoard } = await import('../src/core/board.mjs');
  const outcomes = [
    { ok: false, aborted: true, text: '', error: 'Aborted by user' },
    { ok: false, text: 'boom @antigravity', error: 'sandbox could not start' },
    { ok: true, text: '' },
    { ok: true, text: 'Hello!' },
  ];
  for (const planFirst of [true, false]) {
    const queue = [...outcomes];
    const seen = [];
    const orchestrator = new HotswapOrchestrator({
      runnerFn: async ({ agentId }) => {
        seen.push(agentId);
        return queue.shift();
      },
    });
    const { updateGlobalConfig } = await import('../src/core/config.mjs');
    (await import('../src/core/usage.mjs')).clearCooldown('claude');
    updateGlobalConfig({ planFirst, routingMode: planFirst ? 'plan-first' : 'auto', mainAgent: 'claude' });
    const before = readBoard(project, 200).length;
    for (let i = 0; i < outcomes.length; i += 1) {
      await orchestrator.handleUserMessage({ projectRoot: project, text: planFirst ? 'hi' : '@claude hi' });
    }
    const replies = readBoard(project, 200).slice(before).filter((m) => m.from !== 'user');
    assert.deepEqual(
      replies.map((m) => [m.from, m.kind, m.text]),
      [
        ['hotswap', 'system', '@claude was stopped by you.'],
        ['hotswap', 'system', '@claude failed: sandbox could not start'],
        ['hotswap', 'system', '@claude finished without a reply.'],
        ['claude', 'message', 'Hello!'],
      ],
    );
    assert.deepEqual(seen, ['claude', 'claude', 'claude', 'claude'], 'error text must not be relayed');
  }
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${t.name}`);
    console.error(err);
  }
}

try {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
} catch {
  // Windows may hold transient git file handles in temp dir
}
console.log(`\nResults: ${passed} passed, ${failed} failed (total ${tests.length})`);
if (failed > 0) process.exit(1);
