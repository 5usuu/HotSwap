/**
 * Stdio bridge for the installed Claude artifact app.
 *
 * The artifact page may not reach localhost (CSP), but with the `desktop` capability it may
 * start a program and talk to it. One JSON object per line:
 *   in   {"id":1,"method":"GET","path":"/api/status","body":{...}}
 *   out  {"hs":"ready","buildId":"..."} | {"hs":"res","id":1,"status":200,"data":{...}}
 *        {"hs":"event","event":"message","data":{...}}
 * The Hub itself listens only on a random loopback port that the page never sees.
 * When stdin closes (window closed or reloaded) running agents are stopped and we exit.
 */
import readline from 'node:readline';
import { createHubServer } from './hub.mjs';
import { getBuildId } from '../core/assets.mjs';
import { ensureDefaultProject } from '../core/projects.mjs';
import { logApp } from './app-log.mjs';

export async function runBridge({ input = process.stdin, output = process.stdout } = {}) {
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);
  const hub = createHubServer({ port: 0, exitOnClose: false, defaultProjectDir: ensureDefaultProject() });
  const { url, token } = await hub.listen();
  const auth = { Authorization: `Bearer ${token}` };
  const eventsAbort = new AbortController();

  const forwardEvents = async () => {
    const res = await fetch(`${url}/api/events`, { headers: auth, signal: eventsAbort.signal });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const event = frame.match(/^event: (.+)$/m)?.[1];
        const data = frame.match(/^data: (.+)$/m)?.[1];
        if (event && data) send({ hs: 'event', event, data: JSON.parse(data) });
      }
    }
  };
  forwardEvents().catch((err) => {
    if (!eventsAbort.signal.aborted) logApp(`Bridge event stream ended: ${err.message}`);
  });

  const handle = async (line) => {
    let request;
    try {
      request = JSON.parse(line.replace(/^﻿/, '')); // some Windows writers prepend a BOM
    } catch {
      logApp(`Bridge ignored an unreadable request (${line.length} chars).`);
      return;
    }
    const { id, method = 'GET', path = '', body } = request;
    try {
      if (!String(path).startsWith('/api/')) throw new Error('Only /api/ routes are available.');
      const res = await fetch(`${url}${path}`, {
        method,
        headers: body === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      send({ hs: 'res', id, status: res.status, data: await res.json() });
    } catch (err) {
      send({ hs: 'res', id, status: 500, data: { ok: false, error: err.message } });
    }
  };

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    handle(line);
  });
  const closed = new Promise((resolve) => lines.once('close', resolve));

  logApp('Bridge started (Claude artifact app).');
  send({ hs: 'ready', buildId: getBuildId() });
  await closed;

  hub.orchestrator.abort();
  eventsAbort.abort();
  hub.server.closeAllConnections?.();
  await hub.close();
  logApp('Bridge stopped (app window closed).');
}
