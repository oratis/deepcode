// Two sessions as the desktop app runs them: settings and sessions on disk, and
// a model behind HTTP that is played by the test.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ProtocolEvent, ProtocolMethod, ThreadSnapshot } from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAppServer } from './run.js';
import type { AppServer } from './server.js';
import { SessionMessages } from './session-messages.js';

interface Asked {
  messages: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string } }>;
}
type Reply = string | { name: string; input: Record<string, unknown> };

let root: string;
let cwd: string;
let model: Server;
let app: AppServer;
let flush: () => Promise<void>;
let events: ProtocolEvent[];
/** Gets what the model got, and says what it answers. */
let answer: (asked: Asked) => Reply;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-messages-run-')));
  cwd = join(root, 'repo');
  const home = join(root, '.deepcode');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_AUTH_TOKEN', 'DEEPSEEK_BASE_URL'])
    vi.stubEnv(name, undefined);
  model = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const reply = answer(JSON.parse(body) as Asked);
      const delta =
        typeof reply === 'string'
          ? { content: reply }
          : {
              tool_calls: [
                {
                  ...{ index: 0, id: 'call' },
                  function: { name: reply.name, arguments: JSON.stringify(reply.input) },
                },
              ],
            };
      const finish_reason = typeof reply === 'string' ? 'stop' : 'tool_calls';
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
  const { port } = model.address() as AddressInfo;
  await writeFile(
    join(home, 'credentials.json'),
    JSON.stringify({ apiKey: 'sk-test', baseURL: `http://127.0.0.1:${port}/v1` }),
  );
  events = [];
  ({ server: app, flush } = createAppServer(
    { home, profileId: 'desktop', forceFileCredentials: true, messages: SessionMessages },
    (event) => events.push(event),
  ));
});
afterEach(async () => {
  await app.shutdown();
  await flush();
  vi.unstubAllEnvs();
  await new Promise((done) => model.close(done));
  await rm(root, { recursive: true, force: true });
});

let id = 0;
async function call<T>(method: ProtocolMethod, params: Record<string, unknown> = {}): Promise<T> {
  const { result, error } = await app.handle({ id: ++id, method, params });
  if (error) throw new Error(`${error.code}: ${error.message}`);
  return result as T;
}
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });
const say = (threadId: string, text: string, mode = 'default') =>
  call<{ id: string }>('turn/start', { threadId, input: { text, mode } });
const over = (turnId: string) =>
  until(() => {
    const end = events.find(
      (event) =>
        ['turn.completed', 'turn.failed', 'turn.interrupted'].includes(event.type) &&
        'turn' in event &&
        event.turn.id === turnId,
    );
    expect(end).toBeDefined();
    return end!.type;
  });
const start = async () => (await call<ThreadSnapshot>('thread/start', { cwd })).id;
const read = (threadId: string) => call<ThreadSnapshot>('thread/read', { threadId });

const last = ({ messages }: Asked) => messages.at(-1)!;
const said = (asked: Asked) => JSON.stringify(asked.messages);

describe('a message between two sessions', () => {
  it('is approved by the user, and its answer comes back', async () => {
    await writeFile(join(cwd, 'secret.txt'), 'hunter2');
    const design = await start();
    answer = () => 'Designed.';
    expect(await over((await say(design, 'Design the API')).id)).toBe('turn.completed');

    const seen: Asked[] = [];
    answer = (asked) => {
      seen.push(asked);
      if (last(asked).content.includes('What does /login return?')) return 'It returns a token.';
      return last(asked).role === 'tool'
        ? 'Built with a token.'
        : {
            name: 'SessionSend',
            input: { session_id: design, message: 'What does /login return? @secret.txt' },
          };
    };
    const client = await start();
    const turn = await say(client, 'Build the client');
    const request = await until(() => {
      const found = events.find((event) => event.type === 'approval.requested');
      expect(found).toBeDefined();
      return found!;
    });
    expect(request).toMatchObject({
      ...{ threadId: client, toolName: 'SessionSend', rule: undefined },
      reason: `requires approval: to "Design the API" in ${cwd}: What does /login return? @secret.txt`,
    });
    // Nothing goes out before that.
    expect((await read(design)).turns).toHaveLength(1);
    await call('approval/respond', {
      ...{ threadId: client, turnId: turn.id, decision: 'allow' },
      requestId: (request as { requestId: string }).requestId,
    });
    expect(await over(turn.id)).toBe('turn.completed');

    const [ask, there, back] = seen;
    expect(ask!.tools!.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(['SessionList', 'SessionSend']),
    );
    expect(last(there!).role).toBe('user');
    expect(last(there!).content).toMatch(
      /\[Another session of the user, "Build the client" \([\w-]+\), sent this message\.[^\n]+\]\n\nWhat does/,
    );
    // It has the conversation of its own session, and not that of the sender.
    expect(said(there!)).toContain('Design the API');
    expect(JSON.stringify(there!.messages.slice(1, -1))).not.toContain('Build the client');
    // A mention in it reads nothing: only the user can point at a file.
    expect(said(there!)).not.toContain('hunter2');
    expect(last(back!)).toMatchObject({ role: 'tool' });
    expect(last(back!).content).toContain('It returns a token.');

    const { turns } = await read(design);
    expect(turns[1]!.items[0]!.payload).toMatchObject({
      text: 'What does /login return? @secret.txt',
      from: { threadId: client, turnId: turn.id, title: 'Build the client', hop: 1 },
    });

    // The session goes on with the same words that the model saw before.
    answer = (asked) => {
      seen.push(asked);
      return 'Fine.';
    };
    await over((await say(design, 'Thanks')).id);
    const again = seen.at(-1)!.messages.map(({ content }) => content);
    expect(again).toContain(last(there!).content);
  });

  it('does not go out when the user says no, or in plan mode', async () => {
    const other = await start();
    answer = () => 'ok';
    await over((await say(other, 'Hello')).id);
    const results: string[] = [];
    answer = (asked) => {
      if (last(asked).role !== 'tool')
        return { name: 'SessionSend', input: { session_id: other, message: 'Do it' } };
      results.push(last(asked).content);
      return 'Then not.';
    };
    const asker = await start();
    const turn = await say(asker, 'Ask them');
    const request = await until(() => {
      const found = events.find((event) => event.type === 'approval.requested');
      expect(found).toBeDefined();
      return found as { requestId: string };
    });
    await call('approval/respond', {
      ...{ threadId: asker, turnId: turn.id, decision: 'deny', requestId: request.requestId },
    });
    await over(turn.id);
    await over((await say(asker, 'Ask them', 'plan')).id);
    expect(results).toHaveLength(2);
    expect(results[1]).toMatch(/plan/);
    expect((await read(other)).turns).toHaveLength(1);
  });

  it('is not offered by a host without it', async () => {
    const { server } = createAppServer(
      { home: join(root, '.deepcode'), forceFileCredentials: true },
      (event) => events.push(event),
    );
    let tools: string[] = [];
    answer = (asked) => {
      tools = asked.tools!.map((tool) => tool.function.name);
      return 'ok';
    };
    const threadId = await start();
    const { result } = await server.handle({
      ...{ id: 1, method: 'turn/start', params: { threadId, input: { text: 'Hi' } } },
    });
    await over((result as { id: string }).id);
    await server.shutdown();
    expect(tools).toContain('Bash');
    expect(tools.filter((name) => /^Session(List|Send)$/.test(name))).toEqual([]);
  });
});
