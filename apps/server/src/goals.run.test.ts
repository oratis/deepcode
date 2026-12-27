// A goal as the desktop app runs it: settings and sessions on disk, and a model
// behind HTTP that is played by the test.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { GoalResult, ProtocolEvent, ProtocolMethod, ThreadSnapshot } from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Goals } from './goals.js';
import { createAppServer } from './run.js';
import type { AppServer } from './server.js';
import { SessionMessages } from './session-messages.js';

interface Asked {
  messages: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string } }>;
}
type Reply = string | { name: string; input: Record<string, unknown> };

let root: string;
let home: string;
let cwd: string;
let model: Server;
let app: AppServer;
let flush: () => Promise<void>;
let events: ProtocolEvent[];
/** Gets what the model got, and says what it answers. Each request uses 100 tokens. */
let answer: (asked: Asked) => Reply;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-goals-run-')));
  home = join(root, '.deepcode');
  cwd = join(root, 'repo');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_AUTH_TOKEN', 'DEEPSEEK_BASE_URL'])
    vi.stubEnv(name, undefined);
  let call = 0;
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
                  ...{ index: 0, id: `call-${++call}` },
                  function: { name: reply.name, arguments: JSON.stringify(reply.input) },
                },
              ],
            };
      const finish_reason = typeof reply === 'string' ? 'stop' : 'tool_calls';
      const usage = { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ choices: [{ delta, finish_reason }], usage })}\n\ndata: [DONE]\n\n`,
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
    {
      ...{ home, profileId: 'desktop', forceFileCredentials: true },
      ...{ messages: SessionMessages, goals: new Goals(home, 5) },
    },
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
const session = async () => (await call<ThreadSnapshot>('thread/start', { cwd })).id;
const read = (threadId: string) => call<ThreadSnapshot>('thread/read', { threadId });
const end = (threadId: string) =>
  until(async () => {
    const { goal } = await call<GoalResult>('goals/read', { threadId });
    expect(goal?.state).not.toBe('running');
    return goal!;
  });
const last = ({ messages }: Asked) => messages.at(-1)!;
const names = ({ tools }: Asked) => tools!.map((tool) => tool.function.name);

const spec = { objective: 'Say hello', criteria: ['hello.txt has the word hello'] };
const report = {
  name: 'GoalReport',
  input: {
    status: 'done',
    summary: 'hello.txt is there.',
    checks: [{ criterion: 1, met: true, evidence: 'Read hello.txt: hello' }],
  },
};

describe('a goal', () => {
  it('goes from the proposal to the report without a question about either', async () => {
    const seen: Asked[] = [];
    answer = (asked) => {
      seen.push(asked);
      return last(asked).role === 'tool' ? 'See the goal.' : { name: 'GoalPropose', input: spec };
    };
    const threadId = await session();
    await call('goals/draft', { threadId });
    await call('turn/start', { threadId, input: { text: 'Greet people', mode: 'plan' } });
    const { spec: proposed } = await until(async () => {
      const { goal } = await call<GoalResult>('goals/read', { threadId });
      expect(goal?.spec).toBeDefined();
      expect((await read(threadId)).turns[0]!.status).toBe('completed');
      return goal!;
    });
    expect(proposed).toEqual(spec);
    expect(seen[0]!.messages[0]!.content).toContain('before any work begins');
    expect(names(seen[0]!)).toContain('GoalPropose');
    expect(names(seen[0]!)).not.toContain('GoalReport');

    seen.length = 0;
    const steps: Reply[] = [
      { name: 'Write', input: { file_path: join(cwd, 'hello.txt'), content: 'hello' } },
      'Written.',
      report,
      'Done.',
    ];
    answer = (asked) => {
      seen.push(asked);
      return steps[seen.length - 1]!;
    };
    await call('goals/start', {
      ...{ threadId, spec: proposed, tokens: 5_000 },
      input: { mode: 'acceptEdits' },
    });
    expect(await end(threadId)).toMatchObject({
      ...{ state: 'reported', turns: 2, used: 400, budget: 5_000 },
      report: { checks: [{ met: true, evidence: 'Read hello.txt: hello' }] },
    });
    expect(await readFile(join(cwd, 'hello.txt'), 'utf8')).toBe('hello');
    expect(events.filter(({ type }) => type === 'approval.requested')).toEqual([]);
    expect(names(seen[0]!)).toContain('GoalReport');
    expect(names(seen[0]!)).not.toContain('GoalPropose');
    // The other session would work without this budget.
    expect(names(seen[0]!)).not.toContain('SessionSend');
    expect(seen[0]!.messages[0]!.content).not.toContain('before any work begins');
  });

  it('asks for approval like any other turn, and can not get around a rule', async () => {
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ permissions: { deny: ['GoalReport'] } }),
    );
    const results: string[] = [];
    let step = 0;
    answer = (asked) => {
      if (last(asked).role === 'tool') results.push(last(asked).content);
      return ([report, { name: 'Bash', input: { command: 'echo hi' } }, 'Stuck.'] as const)[
        step++ % 3
      ]!;
    };
    const threadId = await session();
    await call('goals/start', { threadId, spec, tokens: 300, input: { mode: 'default' } });
    const request = await until(() => {
      const found = events.find((event) => event.type === 'approval.requested');
      expect(found).toBeDefined();
      return found as Extract<ProtocolEvent, { type: 'approval.requested' }>;
    });
    expect(request).toMatchObject({ threadId, toolName: 'Bash' });
    expect(results).toEqual([expect.stringContaining('blocked')]);
    await call('approval/respond', {
      ...{ threadId, turnId: request.turnId, requestId: request.requestId, decision: 'deny' },
    });
    expect(await end(threadId)).toMatchObject({ stopped: { by: 'budget' }, used: 300 });
  });

  it('never uses more than its budget but for the request on its way', async () => {
    await writeFile(join(home, 'settings.json'), JSON.stringify({ limits: { tokenBudget: 250 } }));
    let requests = 0;
    answer = () => {
      requests++;
      return { name: 'Glob', input: { pattern: `${requests}.txt` } };
    };
    const threadId = await session();
    await call('goals/start', { threadId, spec, tokens: 750, input: { mode: 'default' } });
    expect(await end(threadId)).toMatchObject({ stopped: { by: 'budget' }, used: 800, turns: 3 });
    expect(requests).toBe(8);
    // The limit for each turn holds in it as well.
    const { turns } = await read(threadId);
    expect(turns.map(({ usage }) => usage!.models[0]!.inputTokens)).toEqual([270, 270, 180]);
  });
});
