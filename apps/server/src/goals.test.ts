import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolResult } from '@deepcode/core';
import type {
  Goal,
  GoalResult,
  ProtocolEvent,
  ProtocolMethod,
  ThreadSnapshot,
  TurnSnapshot,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AttentionQueue } from './attention.js';
import { Goals } from './goals.js';
import { AppServer, type TurnExecutionArgs, type TurnExecutionResult } from './server.js';

let home: string;
let servers: AppServer[];
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'dc-goals-')));
  servers = [];
});
afterEach(async () => {
  await Promise.all(servers.map((server) => server.shutdown()));
  await rm(home, { recursive: true, force: true });
});

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });

const spec = {
  objective: 'A login\nthat checks the name',
  criteria: ['Tests pass', 'No new package'],
};
const input = { mode: 'acceptEdits', model: 'large' };

/** One turn: what it does with the tools that the goal gives it. */
interface Working extends TurnExecutionArgs {
  /** One request to the model. */
  spend: (tokens: number) => void;
  use: (name: string, input: Record<string, unknown>) => Promise<ToolResult>;
  prompt?: string;
  tokens?: number;
}
type Work = (args: Working) => Promise<TurnExecutionResult | void>;

const tool = { items: [{ type: 'tool_result' as const, payload: {} }] };
const failed = (payload: Record<string, unknown>): TurnExecutionResult => ({
  status: 'failed',
  items: [{ type: 'error', payload }],
});
const done = {
  status: 'done',
  summary: 'All done.',
  checks: [
    { criterion: 2, met: true, evidence: 'package.json is as it was' },
    { criterion: 1, met: true, evidence: 'npm test: 12 passed' },
  ],
};

function serve(work: Work, heard: (event: ProtocolEvent) => void = () => undefined) {
  const goals = new Goals(home, 5);
  const events: ProtocolEvent[] = [];
  const server = new AppServer({
    goals,
    attention: AttentionQueue,
    onEvent: (event) => {
      events.push(event);
      heard(event);
    },
    executor: {
      execute: async (args) => {
        const goal = await goals.turn(args.thread.id, args.turn.id, args.input);
        const result = await work({
          ...args,
          prompt: goal?.prompt,
          tokens: goal?.tokens,
          spend: (tokens) =>
            args.publishUsage({ model: 'large', inputTokens: tokens - 1, outputTokens: 1 }),
          use: async (name, given) => {
            const found = goal?.tools.find((tool) => tool.name === name);
            if (!found) throw new Error(`no tool ${name}`);
            return found.execute(given, { cwd: args.thread.cwd } as never);
          },
        });
        args.signal.throwIfAborted();
        return result ?? {};
      },
    },
  });
  servers.push(server);
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  return {
    ...{ server, events, call },
    thread: async () => (await call<ThreadSnapshot>('thread/start', { cwd: home })).id,
    start: (threadId: string, more: Record<string, unknown> = {}) =>
      call<GoalResult>('goals/start', { threadId, spec, input, tokens: 1_000, ...more }),
    goal: async (threadId: string) => (await call<GoalResult>('goals/read', { threadId })).goal,
    /** The goal, once it is no longer worked at. */
    end: (threadId: string) =>
      until(async () => {
        const { goal } = await call<GoalResult>('goals/read', { threadId });
        expect(goal?.state).not.toBe('running');
        return goal!;
      }),
    turns: async (threadId: string): Promise<TurnSnapshot[]> =>
      (await call<ThreadSnapshot>('thread/read', { threadId })).turns,
  };
}

/** Runs until it is stopped. */
const works = ({ signal }: TurnExecutionArgs): Promise<never> =>
  new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))),
  );

describe('a goal', () => {
  it('is worked out with the agent before anything runs towards it', async () => {
    const { call, thread, goal, events } = serve(async ({ input, prompt, use }) => {
      if (input.text === 'nothing about a goal') {
        expect(prompt).toBeUndefined();
        return;
      }
      expect(prompt).toContain('GoalPropose');
      expect(await use('GoalPropose', { objective: 'x', criteria: [] })).toEqual({
        content: 'Error: criteria must be a list of 1 to 12',
        isError: true,
      });
      expect(await use('GoalPropose', { ...spec, bounds: ' ' })).not.toHaveProperty('isError');
    });
    const session = await thread();
    expect(await goal(session)).toBeUndefined();
    await call('turn/start', { threadId: session, input: { text: 'nothing about a goal' } });
    await until(() => expect(events.at(-1)?.type).toBe('attention.changed'));

    const begun = await call<GoalResult>('goals/draft', { threadId: session });
    expect(begun.goal).toEqual({
      ...{ threadId: session, revision: 1, state: 'draft', turns: 0, used: 0, budget: 0 },
    });
    await until(() =>
      call('turn/start', { threadId: session, input: { text: 'I want a login', mode: 'plan' } }),
    );
    const proposed = await until(async () => {
      const now = await goal(session);
      expect(now?.spec).toBeDefined();
      return now!;
    });
    expect(proposed).toEqual({ ...begun.goal, revision: 2, spec });
    expect(events).toContainEqual({ type: 'goal.changed', threadId: session, goal: proposed });
    // Nobody started it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await goal(session)).toEqual(proposed);
  });

  it('gets one turn after another until the agent reports it, and is reached when the user says so', async () => {
    const seen: Working[] = [];
    const { call, thread, start, end, turns, events } = serve(async (turn) => {
      seen.push(turn);
      turn.spend(100);
      if (seen.length < 3) return tool;
      expect(await turn.use('GoalReport', { ...done, checks: done.checks.slice(1) })).toEqual({
        content: expect.stringContaining('Missing: 2.'),
        isError: true,
      });
      await turn.use('GoalReport', done);
    });
    const session = await thread();
    const { goal } = await start(session, { note: 'Mind the umlauts.' });
    expect(goal).toMatchObject({ state: 'running', budget: 1_000, spec, input });
    expect(goal).not.toHaveProperty('owner');
    expect(await end(session)).toEqual({
      ...{ threadId: session, state: 'reported', spec, input, revision: expect.any(Number) },
      ...{ turns: 3, used: 300, budget: 1_000 },
      report: {
        summary: 'All done.',
        checks: [
          { met: true, evidence: 'npm test: 12 passed' },
          { met: true, evidence: 'package.json is as it was' },
        ],
      },
    });
    expect(seen.map(({ tokens }) => tokens)).toEqual([1_000, 900, 800]);
    expect(seen.map(({ input: { mode, model } }) => ({ mode, model }))).toEqual([
      ...Array.from({ length: 3 }, () => input),
    ]);
    const texts = seen.map((turn) => turn.input.text as string);
    expect(texts[0]).toContain('A login\nthat checks the name');
    expect(texts[0]).toContain('1. Tests pass\n2. No new package');
    expect(texts[0]).toContain('The user adds:\nMind the umlauts.');
    expect(texts[1]).toMatch(/^Go on with the goal\.\n/);
    // Said once. The goal itself is in every turn, whatever became of the first one.
    expect(texts[1]).not.toContain('umlauts');
    expect(texts[2]).toContain('about 800 more tokens');
    expect((await turns(session)).map(({ items }) => items[0]!.payload.goal)).toEqual([
      { turn: 1, objective: 'A login', note: 'Mind the umlauts.' },
      { turn: 2, objective: 'A login' },
      { turn: 3, objective: 'A login' },
    ]);
    const { threads } = await call<{ threads: Array<{ title?: string }> }>('thread/list');
    expect(threads[0]!.title).toBe('A login');

    // What was used is known while it runs.
    const used = events.flatMap((event) => (event.type === 'goal.changed' ? event.goal!.used : []));
    expect(used).toEqual([...used].sort((a, b) => a - b));
    expect(new Set(used)).toEqual(new Set([0, 100, 200, 300]));

    const closed = await call<GoalResult>('goals/close', { threadId: session, reached: true });
    expect(closed.goal).toMatchObject({ state: 'reached', used: 300, turns: 3 });
    // The next one is another one.
    await call('goals/draft', { threadId: session });
    expect((await call<GoalResult>('goals/read', { threadId: session })).goal).toEqual({
      ...{ threadId: session, state: 'draft', turns: 0, used: 0, budget: 0 },
      revision: expect.any(Number),
    });
  });

  it('stops when the budget is used up, and goes on when the user gives it more', async () => {
    const budgets: unknown[] = [];
    const { thread, start, end } = serve(async ({ spend, tokens }) => {
      budgets.push(tokens);
      spend(400);
      // What a turn says when it has reached a limit of its own.
      return failed({ code: budgets.length % 2 ? 'max_turns' : 'budget', message: 'Run stopped' });
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({
      ...{ state: 'stopped', stopped: { by: 'budget' }, turns: 3, used: 1_200, budget: 1_000 },
    });
    expect(budgets).toEqual([1_000, 600, 200]);
    const { goal } = await start(session, { tokens: 300 });
    expect(goal).toMatchObject({ state: 'running', used: 1_200, budget: 1_500 });
    expect(goal).not.toHaveProperty('stopped');
    expect(await end(session)).toMatchObject({ turns: 4, used: 1_600, stopped: { by: 'budget' } });
  });

  it('is not tried again after an error', async () => {
    let turns = 0;
    const { thread, start, end } = serve(async () => {
      turns++;
      return failed({ message: 'Key rejected' });
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({
      ...{ state: 'stopped', stopped: { by: 'failed', message: 'Key rejected' }, turns: 1 },
    });
    expect(turns).toBe(1);
  });

  it('stops when the agent neither works nor reports', async () => {
    const texts: string[] = [];
    const { thread, start, end } = serve(async ({ input }) => {
      texts.push(input.text as string);
      return texts.length === 2 ? tool : {};
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({ stopped: { by: 'idle' }, turns: 4 });
    expect(texts.map((text) => text.includes('did no work'))).toEqual([false, true, false, true]);
  });

  it('waits for the user when the agent is blocked', async () => {
    const { thread, start, end } = serve(async ({ use }) => {
      await use('GoalReport', { status: 'blocked', summary: 'Which database?' });
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({
      state: 'blocked',
      report: { summary: 'Which database?', checks: [{ met: false }, { met: false }] },
    });
  });

  it('ends with the turn when the user stops it, however they do', async () => {
    const running = new Set<string>();
    const { call, thread, start, goal, turns, end } = serve(async (turn) => {
      running.add(turn.turn.id);
      turn.spend(10);
      await works(turn).finally(() => running.delete(turn.turn.id));
    });
    const session = await thread();
    await start(session);
    await until(() => expect(running.size).toBe(1));
    await expect(start(session)).rejects.toThrow('invalid_state: The goal runs already');
    for (const method of ['goals/draft', 'goals/close'] as const)
      await expect(call(method, { threadId: session })).rejects.toThrow('Stop the goal');
    const stopped = await call<GoalResult>('goals/stop', { threadId: session });
    expect(stopped.goal).toMatchObject({ stopped: { by: 'user' }, turns: 1, used: 10 });
    expect(running.size).toBe(0);
    expect((await turns(session)).map(({ status }) => status)).toEqual(['interrupted']);

    await start(session);
    await until(() => expect(running.size).toBe(1));
    await call('turn/interrupt', { threadId: session, turnId: [...running][0]! });
    expect(await end(session)).toMatchObject({ stopped: { by: 'user' }, turns: 2 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await turns(session)).toHaveLength(2);
    expect((await goal(session))!.state).toBe('stopped');
  });

  it('stops while its first turn is only beginning', async () => {
    let began = 0;
    const { call, thread, start, turns } = serve(async (turn) => {
      began++;
      await works(turn);
    });
    for (const wait of Array.from({ length: 60 }, (_, at) => (at % 12) / 2)) {
      const session = await thread();
      await start(session);
      await new Promise((resolve) => setTimeout(resolve, wait));
      const { goal } = await call<GoalResult>('goals/stop', { threadId: session });
      expect(goal).toMatchObject({ state: 'stopped', stopped: { by: 'user' } });
      const before = began;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(began).toBe(before);
      for (const { status } of await turns(session)) expect(status).toBe('interrupted');
    }
  });

  it('leaves room for what the user writes in between', async () => {
    const order: unknown[] = [];
    const work: Work = async ({ input, use, tokens }) => {
      order.push(input.text === 'And mine' ? 'mine' : 'goal');
      if (input.text === 'And mine') {
        expect(tokens).toBeUndefined();
        await expect(use('GoalReport', done)).rejects.toThrow('no tool');
        return;
      }
      if (order.length === 1) return tool;
      await use('GoalReport', done);
    };
    // As a client does that has a message in line.
    const { call, thread, start, end } = serve(work, (event) => {
      if (event.type === 'turn.completed' && order.length === 1)
        void until(() =>
          call('turn/start', { threadId: event.threadId, input: { text: 'And mine' } }),
        );
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({ state: 'reported', turns: 2 });
    expect(order).toEqual(['goal', 'mine', 'goal']);
  });

  it('says that it was closed, and does not go on by itself', async () => {
    const first = serve(async (turn) => {
      turn.spend(10);
      await works(turn);
    });
    const session = await first.thread();
    await first.start(session);
    await until(async () => expect((await first.goal(session))!.used).toBe(10));
    await first.server.shutdown();
    let began = 0;
    const second = serve(async () => void began++);
    expect(await second.goal(session)).toMatchObject({
      ...{ state: 'stopped', stopped: { by: 'closed' }, used: 10 },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(began).toBe(0);
  });

  it('knows from the file whether somebody still works towards it', async () => {
    const { thread, start, end, goal, call } = serve(async () => failed({ message: 'x' }));
    const session = await thread();
    await start(session);
    await end(session);
    const path = join(home, 'goals', `${session}.json`);
    const kept = JSON.parse(await readFile(path, 'utf8')) as { goal: Goal };
    const owned = (owner: object) =>
      writeFile(
        path,
        JSON.stringify({ version: 1, goal: { ...kept.goal, state: 'running', owner } }),
      );
    // The process is gone, or its number belongs to another one now.
    await owned({ pid: 2 ** 22 + 1 });
    expect(await goal(session)).toMatchObject({ stopped: { by: 'closed' } });
    await owned({ pid: process.ppid, start: 'some other time' });
    expect(await goal(session)).toMatchObject({ stopped: { by: 'closed' } });
    await owned({ pid: process.ppid });
    expect(await goal(session)).toMatchObject({ state: 'running' });
    for (const method of ['goals/draft', 'goals/close'] as const)
      await expect(call(method, { threadId: session })).rejects.toThrow('Another DeepCode');
    await expect(start(session)).rejects.toThrow('Another DeepCode');
    // Those that nobody works at can go on from where they were.
    for (const pid of [2 ** 22 + 1, process.pid]) {
      await owned({ pid });
      expect((await start(session)).goal).toMatchObject({
        state: 'running',
        turns: kept.goal.turns,
      });
      expect(await end(session)).toMatchObject({ stopped: { by: 'failed' } });
    }
    await writeFile(path, '{}');
    await expect(goal(session)).rejects.toThrow('Unreadable goal');
  });

  it('is not started without what the user has to confirm', async () => {
    const { call, thread, start, goal } = serve(async () => undefined);
    const session = await thread();
    const refused = async (more: Record<string, unknown>, message: string): Promise<void> =>
      expect(start(session, more)).rejects.toThrow(`invalid_request: ${message}`);
    await refused({ spec: { ...spec, objective: ' ' } }, 'objective is required');
    await refused({ spec: { ...spec, criteria: [] } }, 'criteria must be a list of 1 to 12');
    await refused({ spec: { ...spec, criteria: ['x'.repeat(501)] } }, 'Each criterion must have');
    await refused({ input: {} }, 'input.mode is required');
    await refused({ input: { mode: 'plan' } }, 'Nothing can be done in plan mode');
    for (const tokens of [undefined, 0, -1, 1.5, '5', Infinity])
      await refused({ tokens }, 'tokens must be a whole number above 0');
    expect(await goal(session)).toBeUndefined();
    // Nor by a client that says its turn belongs to one.
    await expect(
      call('turn/start', {
        threadId: session,
        input: { text: 'x', goal: { turn: 1, objective: 'x' } },
      }),
    ).rejects.toThrow('goal is reserved');
    await expect(call('goals/close', { threadId: session, reached: true })).resolves.toEqual({});
  });

  it('is news for the user only when it is over', async () => {
    const kinds = async () =>
      (await call<{ items: Array<{ kind: string }> }>('attention/list')).items.map(
        ({ kind }) => kind,
      );
    const during: string[][] = [];
    const between: Array<Promise<string[]>> = [];
    const { call, thread, start, end } = serve(
      async ({ use }) => {
        during.push(await kinds());
        if (during.length < 3) return tool;
        await use('GoalReport', done);
      },
      ({ type }) => {
        if (type === 'attention.changed' && during.length < 3) between.push(kinds());
      },
    );
    const session = await thread();
    await start(session);
    await end(session);
    expect(during).toEqual([['running'], ['running'], ['running']]);
    const told = (await Promise.all(between)).map((list) => list.join());
    expect(new Set(told)).toEqual(new Set(['running', '']));
    await until(async () => {
      const { items } = await call<{ items: unknown[] }>('attention/list');
      expect(items).toMatchObject([{ kind: 'finished', threadId: session, title: 'A login' }]);
    });
  });

  it('has come to an end, not failed, when the last turn was cut by a limit', async () => {
    const codes = ['max_turns', 'budget'];
    const { call, thread, start, end } = serve(async ({ spend }) => {
      const code = codes.shift();
      if (!code) spend(2_000);
      return failed({ code: code ?? 'budget', message: 'Run stopped' });
    });
    const session = await thread();
    await start(session);
    expect(await end(session)).toMatchObject({ turns: 3, stopped: { by: 'budget' } });
    await until(async () => {
      const { items } = await call<{ items: unknown[] }>('attention/list');
      expect(items).toMatchObject([{ kind: 'finished', threadId: session }]);
    });
    // The same end of a turn that the user began is a failure.
    await call('turn/start', { threadId: session, input: { text: 'Go on' } });
    await until(async () => {
      const { items } = await call<{ items: unknown[] }>('attention/list');
      expect(items).toMatchObject([{ kind: 'failed', threadId: session }]);
    });
  });

  it('goes with its session', async () => {
    const { call, thread, start, end, goal } = serve(async () => failed({ message: 'x' }));
    const session = await thread();
    await start(session);
    await end(session);
    await call('thread/delete', { threadId: session });
    expect(await goal(session)).toBeUndefined();
  });
});
