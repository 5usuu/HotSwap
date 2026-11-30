import { spawn } from 'node:child_process';
import { normalizePlatformId } from '../core/constants.mjs';
import { resolveCommand, toSpawnable, killProcessTree } from './resolve.mjs';
import { logApp } from '../server/app-log.mjs';
import { redactSecrets } from '../core/redact.mjs';

const BUILTIN_CLI_SPECS = {
  claude: {
    cmd: 'claude',
    buildArgs(prompt, permissionMode) {
      const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
      if (permissionMode === 'workspace-auto') {
        args.push('--permission-mode', 'acceptEdits');
      } else if (permissionMode === 'read-only') {
        args.push('--permission-mode', 'plan');
      }
      return args;
    },
  },
  codex: {
    cmd: 'codex',
    buildArgs(prompt, permissionMode) {
      const args = ['exec', '--skip-git-repo-check', prompt];
      if (permissionMode === 'workspace-auto') {
        args.push('--sandbox', 'workspace-write');
      } else if (permissionMode === 'read-only') {
        args.push('--sandbox', 'read-only');
      }
      return args;
    },
  },
  opencode: {
    cmd: 'opencode',
    buildArgs(prompt, permissionMode) {
      const args = ['run', prompt, '--format', 'json'];
      if (permissionMode === 'workspace-auto') {
        args.push('--auto');
      }
      return args;
    },
  },
  hermes: {
    cmd: 'hermes',
    buildArgs(prompt, permissionMode) {
      const args = ['chat', '-Q', '--oneshot', '-q', prompt];
      if (permissionMode === 'workspace-auto') {
        args.push('--yolo');
      }
      return args;
    },
  },
  antigravity: {
    cmd: 'agy',
    buildArgs(prompt, permissionMode, cwd) {
      // agy takes its workspace from --add-dir, not from the process cwd.
      const args = ['--print', prompt];
      if (cwd) args.push('--add-dir', cwd);
      if (permissionMode === 'workspace-auto') {
        args.push('--mode', 'accept-edits', '--sandbox');
      } else if (permissionMode === 'read-only') {
        args.push('--mode', 'plan', '--sandbox');
      }
      return args;
    },
  },
  gemini: {
    cmd: 'gemini',
    buildArgs(prompt, permissionMode) {
      const args = ['-p', prompt];
      if (permissionMode === 'workspace-auto') {
        args.push('--yolo');
      }
      return args;
    },
  },
  cursor: {
    cmd: 'cursor-agent',
    buildArgs(prompt, _permissionMode) {
      return ['-p', prompt];
    },
  },
};

const RATE_LIMIT_PATTERNS = [
  /\b429\b/i,
  /rate[- ]?limit/i,
  /too many requests/i,
  /quota\s+exceeded/i,
  /usage\s+limit\s+reached/i,
  /hit your .{0,20}limit/i,
  /RESOURCE_EXHAUSTED/,
  /credit\s+balance\s+is\s+too\s+low/i,
  /overloaded_error/i,
];

export function detectBinaryOnPath(binaryName) {
  const found = resolveCommand(binaryName);
  return { installed: Boolean(found), path: found };
}

export function detectInstalledRunners(config) {
  const results = {};
  for (const [id, platform] of Object.entries(config?.platforms || {})) {
    if (platform.runner?.type === 'openai-http') {
      results[id] = {
        type: 'openai-http',
        installed: Boolean(platform.runner.baseUrl),
        command: platform.runner.baseUrl || null,
      };
      continue;
    }
    const cmd = platform.runner?.command || BUILTIN_CLI_SPECS[id]?.cmd || id;
    const probe = detectBinaryOnPath(cmd);
    results[id] = {
      type: 'cli',
      installed: probe.installed,
      command: cmd,
      path: probe.path,
    };
  }
  return results;
}

export function detectRateLimit(text) {
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some((rx) => rx.test(text));
}

/**
 * Lines of a failed run that are really about the failure. Text we sent ourselves is
 * removed first: CLIs echo the prompt, and our handoff talks about rate limits.
 */
function errorLines(output, prompt) {
  return String(output || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('{') && !(prompt && prompt.includes(l)))
    .filter((l) => /^(\S+\s+){0,3}?\W*(error|fatal|api error|stream error)\b|usage limit|hit your .*limit|quota exceeded|too many requests|RESOURCE_EXHAUSTED/i.test(l));
}

export function parseRunnerOutput(agentId, stdout = '', stderr = '', { exitCode = 0, prompt = '' } = {}) {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const events = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // not JSON
    }
  }
  // Only a pure NDJSON stream is machine output. A normal reply may contain a JSON line.
  const isEventStream = lines.length > 0 && events.length === lines.length;

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let limitRejected = false;
  const chunks = [];
  const structuredErrors = [];

  for (const obj of isEventStream ? events : []) {
    if (obj.usage) {
      inputTokens = Math.max(inputTokens, Number(obj.usage.input_tokens || obj.usage.prompt_tokens || 0));
      outputTokens = Math.max(outputTokens, Number(obj.usage.output_tokens || obj.usage.completion_tokens || 0));
    }
    if (typeof obj.total_cost_usd === 'number') costUsd = Math.max(costUsd, obj.total_cost_usd);
    if (obj.type === 'system') continue; // hook and session noise, never a reply
    if (obj.type === 'rate_limit_event') {
      if (obj.rate_limit_info?.status === 'rejected') limitRejected = true;
      continue;
    }
    if (obj.is_error === true || obj.type === 'error' || obj.error) {
      const detail = obj.result || obj.message?.content || obj.message || obj.error || obj.subtype;
      structuredErrors.push(typeof detail === 'string' ? detail : JSON.stringify(detail));
      continue;
    }
    if (obj.type === 'user') continue; // tool results
    if (typeof obj.result === 'string' && obj.result.trim()) {
      chunks.push(obj.result);
    } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      const msgText = obj.message.content.filter((c) => c.type === 'text' && c.text).map((c) => c.text).join('\n');
      if (msgText) chunks.push(msgText);
    } else if (typeof obj.text === 'string' && obj.text.trim()) {
      chunks.push(obj.text);
    } else if (typeof obj.part?.text === 'string' && obj.part.text.trim()) {
      chunks.push(obj.part.text);
    } else if (typeof obj.content === 'string' && obj.content.trim()) {
      chunks.push(obj.content);
    }
  }

  const failed = exitCode !== 0 || structuredErrors.length > 0 || limitRejected;
  const evidence = failed
    ? [...structuredErrors, ...errorLines(stderr, prompt), ...(isEventStream ? [] : errorLines(stdout, prompt))]
    : [];
  // A run that succeeded did not hit a limit, whatever words appear in its output.
  const limitLine = evidence.find((l) => detectRateLimit(l)) || null;
  const rateLimited = failed && (limitRejected || Boolean(limitLine));

  let text = isEventStream ? chunks[chunks.length - 1] || '' : stdout.trim();
  if (!text && failed) text = evidence.slice(-5).join('\n') || stderr.trim().slice(-600);

  return {
    agentId,
    text,
    failed,
    errorDetail: failed ? String(limitLine || evidence[evidence.length - 1] || '').slice(0, 300) : '',
    inputTokens,
    outputTokens,
    costUsd,
    rateLimited,
  };
}

export function buildCliInvocation(agentId, platform, prompt, permissionMode, cwd) {
  if (platform?.runner?.type === 'cli' && platform.runner.command) {
    const args = (platform.runner.args || ['{{prompt}}']).map((a) =>
      String(a).replace(/\{\{prompt\}\}/g, prompt),
    );
    return { cmd: platform.runner.command, args };
  }
  const spec = BUILTIN_CLI_SPECS[normalizePlatformId(agentId)];
  if (!spec) {
    throw new Error(`No CLI runner configured for "${agentId}".`);
  }
  return { cmd: spec.cmd, args: spec.buildArgs(prompt, permissionMode, cwd) };
}

async function runOpenAiHttp({ platform, prompt, systemPrompt, signal }) {
  const { baseUrl, model, apiKeyEnv } = platform.runner || {};
  if (!baseUrl) throw new Error(`Missing baseUrl for HTTP connector "${platform.id}".`);
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] || '' : '';
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const startedAt = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: model || 'gpt-4o-mini',
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        { role: 'user', content: prompt },
      ],
    }),
  });

  const rawBody = await res.text();
  if (!res.ok) {
    const rateLimited = res.status === 429 || detectRateLimit(rawBody);
    return {
      ok: false,
      exitCode: res.status,
      text: rawBody,
      stderr: rawBody,
      rateLimited,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const data = JSON.parse(rawBody);
  const reply = data?.choices?.[0]?.message?.content || '';
  const usage = data?.usage || {};
  return {
    ok: true,
    exitCode: 0,
    text: reply,
    stderr: '',
    rateLimited: false,
    inputTokens: Number(usage.prompt_tokens || 0),
    outputTokens: Number(usage.completion_tokens || 0),
    costUsd: 0,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Execute a prompt against any configured platform (CLI subprocess or OpenAI-compatible HTTP).
 */
export async function executeAgentTurn({
  agentId,
  platform,
  prompt,
  systemPrompt = '',
  cwd,
  permissionMode = 'cli-defaults',
  signal,
  onChunk,
}) {
  const id = normalizePlatformId(agentId);
  if (platform?.runner?.type === 'openai-http') {
    return runOpenAiHttp({ platform, prompt, systemPrompt, signal });
  }

  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
  const invocation = buildCliInvocation(id, platform, fullPrompt, permissionMode, cwd);
  const { cmd, args, error: resolveError } = toSpawnable(invocation.cmd, invocation.args);
  if (resolveError) {
    return {
      ok: false, exitCode: 127, text: '', stderr: resolveError, error: resolveError,
      rateLimited: false, inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
    };
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const onAbort = () => killProcessTree(child);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout += s;
      onChunk?.(s, 'stdout');
    });

    child.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
      onChunk?.(s, 'stderr');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: false,
        exitCode: 127,
        text: '',
        stderr: err.message,
        error: err.message,
        rateLimited: false,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      const aborted = Boolean(signal?.aborted);
      const parsed = parseRunnerOutput(id, stdout, stderr, { exitCode: code ?? 1, prompt: fullPrompt });
      const ok = !aborted && !parsed.failed;
      if (!ok && !aborted) {
        logApp(`@${id} failed (exit ${code}): ${redactSecrets(parsed.errorDetail || stderr.trim().slice(-400))}`);
      }
      resolve({
        ok,
        aborted,
        exitCode: code ?? (aborted ? 130 : 1),
        // A cancelled run has no answer, only half-finished CLI output.
        text: aborted ? '' : parsed.text,
        stderr: stderr.trim(),
        error: ok
          ? null
          : aborted
            ? 'Aborted by user'
            : parsed.rateLimited
              ? `Rate limit / quota reached: ${parsed.errorDetail || 'reported by the CLI'}`
              : parsed.errorDetail || stderr.trim().slice(-600) || `Exited with code ${code}`,
        rateLimited: !aborted && parsed.rateLimited,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        costUsd: parsed.costUsd,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
