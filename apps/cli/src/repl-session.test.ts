// A whole CLI session, against a server on this machine that speaks the
// protocol of the model. For what goes on between turns, and ends with it.

import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHeadless } from './headless.js';
import { startRepl, type ReplOpts } from './repl.js';

interface Request {
  /** What the user said, or the prompt of the task. */
  prompt: string;
  /** Results the model has been given so far. */
  results: string[];
  closed: Promise<void>;
}
type Answer = string | { tool: string; input: object };

let home: string;
let cwd: string;
let server: Server;
let requests: Request[];
let answer: (request: Request) => Answer | Promise<Answer>;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'dc-repl-')));
  cwd = join(home, 'project');
  requests = [];
  server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body) as {
      messages: Array<{ role: string; content: string }>;
    };
    const asked: Request = {
      prompt: messages
        .filter(({ role }) => role === 'user')
        .at(-1)!
        .content.replace(/^<system-reminder>(?!\nThe background)[^]*<\/system-reminder>\s*/, ''),
      results: messages.filter(({ role }) => role === 'tool').map(({ content }) => content),
      closed: new Promise((resolve) => response.on('close', resolve)),
    };
    requests.push(asked);
    const reply = await answer(asked);
    if (response.destroyed) return;
    const delta =
      typeof reply === 'string'
        ? { content: reply }
        : {
            tool_calls: [
              {
                index: 0,
                id: `call-${requests.length}`,
                type: 'function',
                function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
              },
            ],
          };
    const finish_reason = typeof reply === 'string' ? 'stop' : 'tool_calls';
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { choices: [{ index: 0, delta }] },
      { choices: [{ index: 0, delta: {}, finish_reason }], usage },
    ])
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await mkdir(join(home, '.deepcode'));
  await mkdir(cwd);
  await writeFile(
    join(home, '.deepcode', 'settings.json'),
    JSON.stringify({
      baseURL: `http://127.0.0.1:${port}/v1`,
      permissions: { allow: ['TaskCreate', 'Glob'] },
    }),
  );
  vi.stubEnv('DEEPSEEK_API_KEY', 'not-a-key');
  for (const name of ['DEEPSEEK_AUTH_TOKEN', 'DEEPCODE_API_KEY_HELPER', 'DEEPSEEK_BASE_URL'])
    vi.stubEnv(name, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(home, { recursive: true, force: true });
});

/** Where readline puts the cursor. */
// eslint-disable-next-line no-control-regex
const CURSOR = /\x1b\[\d*[A-Z]/g;

function session(options: Partial<ReplOpts> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => (text += chunk));
  const ended = startRepl({ input, output, cwd, home, noColor: true, bare: true, ...options });
  return {
    ended,
    /** Type a line when asked for one: what comes before that is lost. */
    say: async (line: string, prompt = '› ') => {
      await vi.waitFor(() => expect(text.replace(CURSOR, '')).toMatch(new RegExp(`${prompt}$`)), {
        timeout: 10_000,
      });
      input.write(`${line}\r`);
    },
    seen: (what: string | RegExp) =>
      vi.waitFor(() => expect(text).toMatch(what), { timeout: 10_000 }),
    text: () => text,
  };
}

describe('background tasks', () => {
  const startTask = { tool: 'TaskCreate', input: { prompt: 'dig', description: 'digging' } };

  it('of the agent end with its turn, which waits for them', async () => {
    answer = async ({ prompt, results }) => {
      if (prompt === 'dig') {
        await sleep(200);
        return results.length === 0 ? { tool: 'Glob', input: { pattern: '*' } } : 'gold';
      }
      if (prompt.includes('gold')) return 'They found gold.';
      return results.length === 0 ? startTask : 'It is on its way.';
    };
    const cli = session();
    await cli.say('go');
    await cli.seen('They found gold.');
    expect(cli.text()).toMatch(/It is on its way\.[^]*Waiting for 1 background task[^]*They found/);
    await cli.say('/tasks');
    await cli.seen(/task-0 +\[completed\]/);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(cli.text()).not.toContain('Stopping');
  });

  it('of the agent ask one after the other', async () => {
    let started = 0;
    answer = ({ prompt, results }) => {
      if (prompt.startsWith('make '))
        return results.length === 0
          ? { tool: 'Bash', input: { command: prompt.replace('make', 'touch') } }
          : 'made it';
      if (prompt.includes('made it')) return 'Both are there.';
      if (started === 2) return 'Started both.';
      return { tool: 'TaskCreate', input: { prompt: `make file-${++started}` } };
    };
    const cli = session({ sandbox: 'danger-full-access' });
    await cli.say('go');
    await cli.seen(/Approve Bash/);
    await sleep(300);
    expect(cli.text().match(/Approve Bash/g)).toHaveLength(1);
    await cli.say('y', 'lways: ');
    await cli.seen(/Approve Bash[^]*Approve Bash/);
    await cli.say('y', 'lways: ');
    await cli.seen('Both are there.');
    await Promise.all(['file-1', 'file-2'].map((name) => access(join(cwd, name))));
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('of the user go on across turns, and end before the session does', async () => {
    let stopped = false;
    let digging!: (reply: Answer) => void;
    answer = ({ prompt, results, closed }) => {
      if (prompt !== 'dig') return `You said ${prompt}.`;
      if (results.length > 0) void closed.then(() => (stopped = true));
      return new Promise((resolve) => (digging = resolve));
    };
    const cli = session();
    await cli.say('one');
    await cli.seen('You said one.');
    await cli.say('/background dig');
    await cli.seen('Started background task task-0');
    await cli.say('two');
    await cli.seen('You said two.');
    // It still can use tools, which it asks for in a turn that is not its own.
    digging({ tool: 'Glob', input: { pattern: '*' } });
    await vi.waitFor(() => expect(requests.at(-1)!.results).toEqual(['(no matches)']));
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(cli.text()).toContain('Stopping 1 background task(s)');
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  it('of the user are refused what would need an answer', async () => {
    let refused = '';
    answer = ({ results }) => {
      if (results.length === 0) return { tool: 'Bash', input: { command: 'touch dug' } };
      refused = results.at(-1)!;
      return 'could not';
    };
    const cli = session();
    await cli.say('/background dig');
    await vi.waitFor(() => expect(refused).toMatch(/^Tool call blocked/), { timeout: 10_000 });
    await cli.say('/tasks');
    await cli.seen(/task-0 +\[completed\]/);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });
});

describe('the token budget', () => {
  it('stops a turn in a session, and the next message goes on', async () => {
    let greedy = true;
    answer = ({ results }) =>
      greedy ? { tool: 'Glob', input: { pattern: `*${results.length}` } } : 'All done.';
    const cli = session({ tokenBudget: 300 });
    await cli.say('go');
    await cli.seen('used up its token budget');
    expect(requests).toHaveLength(3);
    greedy = false;
    await cli.say('go on');
    await cli.seen('All done.');
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('ends a headless run with exit code 4', async () => {
    answer = ({ results }) => ({ tool: 'Glob', input: { pattern: `*${results.length}` } });
    const output = new PassThrough();
    output.resume();
    const options = { output, errOutput: output, cwd, home, prompt: 'go' };
    const run = (tokenBudget?: number) =>
      runHeadless({ ...options, outputFormat: 'text', tokenBudget });
    expect(await run(300)).toBe(4);
    expect(requests).toHaveLength(3);
    await writeFile(
      join(home, '.deepcode', 'settings.json'),
      JSON.stringify({
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        limits: { tokenBudget: 200 },
      }),
    );
    requests = [];
    expect(await run()).toBe(4);
    expect(requests).toHaveLength(2);
    requests = [];
    expect(await run(100)).toBe(4);
    expect(requests).toHaveLength(1);
  });
});
