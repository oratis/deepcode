// A bundled app-server and a model on this machine that answers at once: for
// measuring, and for one version of DeepCode after another on the same data.

import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { createInterface } from 'node:readline';

/** Reads `notes.md` once for every message of the user, and then says so. */
export async function openHarness(name) {
  const work = await mkdtemp(join(tmpdir(), `deepcode-${name}-`));
  const workspace = join(work, 'workspace');
  const data = join(work, 'data');
  await Promise.all([mkdir(workspace), mkdir(data)]);
  await writeFile(join(workspace, 'notes.md'), 'A line of text to read.\n'.repeat(40));

  /** When the model was asked and had answered, and what it got. */
  const requests = [];
  const sse = (value) => `data: ${JSON.stringify(value)}\n\n`;
  const model = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const at = performance.now();
      const { messages } = JSON.parse(body);
      const call = {
        index: 0,
        id: `call-${requests.length}`,
        type: 'function',
        function: { name: 'Read', arguments: JSON.stringify({ file_path: 'notes.md' }) },
      };
      const tool = messages.at(-1).role !== 'tool';
      const delta = tool ? { tool_calls: [call] } : { content: 'The notes have forty lines.' };
      const finish_reason = tool ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse({ choices: [{ index: 0, delta }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason }], usage }));
      response.end('data: [DONE]\n\n');
      requests.push({ at, messages, answered: performance.now() });
    });
  });
  await new Promise((listening) => model.listen(0, '127.0.0.1', listening));
  await writeFile(
    join(data, 'settings.json'),
    JSON.stringify({ baseURL: `http://127.0.0.1:${model.address().port}/v1` }),
  );

  return {
    workspace,
    data,
    requests,
    start: (bundle) => startServer(bundle, { work, workspace, data }),
    async close() {
      model.close();
      model.closeAllConnections();
      await rm(work, { recursive: true, force: true });
    },
  };
}

function startServer(bundle, { work, workspace, data }) {
  const begun = performance.now();
  const child = spawn(process.execPath, [bundle], {
    cwd: workspace,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: work,
      DEEPCODE_HOME: data,
      // Goes to the model above only.
      DEEPSEEK_API_KEY: 'local-fixture',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  const listeners = new Set();
  let sequence = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'event') for (const listener of listeners) listener(message.params);
    if (message.id === null) for (const { reject } of waiting.values()) reject(new Error(line));
    const answer = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) answer?.reject(new Error(JSON.stringify(message.error)));
    else answer?.resolve(message.result);
  });
  const exit = new Promise((ended) => child.once('exit', ended));
  void exit.then((code) => {
    for (const { reject } of waiting.values()) reject(new Error(`The server ended: ${code}`));
  });
  const request = (method, params = {}) => {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  };
  return {
    begun,
    request,
    /** Resolves with the time of the turn's end, once it is `until`. */
    async turn(threadId, text, until = /^turn\.completed$/) {
      const { promise, resolve, reject } = Promise.withResolvers();
      const listener = (event) => {
        if (until.test(event.type)) resolve(performance.now());
        else if (/^turn\.(?:failed|interrupted)$/.test(event.type))
          reject(new Error(JSON.stringify(event.turn.items.at(-1))));
      };
      listeners.add(listener);
      try {
        await request('turn/start', { threadId, input: { text } });
        return await promise;
      } finally {
        listeners.delete(listener);
      }
    },
    megabytes: () =>
      Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)])) / 102.4) / 10,
    async close() {
      child.stdin.end();
      await exit;
    },
    async kill() {
      child.kill('SIGKILL');
      await exit;
    },
  };
}
