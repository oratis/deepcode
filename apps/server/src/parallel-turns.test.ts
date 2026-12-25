import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AttentionItem,
  AttentionListResult,
  InitializeResult,
  ProtocolEvent,
  ProtocolMethod,
  ThreadSnapshot,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AttentionQueue } from './attention.js';
import { AppServer, type AppServerOptions, type TurnExecutionArgs } from './server.js';
import { CanonicalThreadStore } from './store.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dc-parallel-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The store production uses, for tests about what is saved. Its fsyncs are slow. */
const durable = () => new CanonicalThreadStore(join(root, 'threads'), join(root, 'sessions'));

/** `vi.waitFor` gives up after one second, which a busy machine can exceed. */
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 4_000 });

/** A server whose turns end only when the test says so. */
function harness(options: Partial<AppServerOptions> = {}) {
  const events: ProtocolEvent[] = [];
  const running = new Map<string, { args: TurnExecutionArgs; end: (error?: Error) => void }>();
  const server = new AppServer({
    onEvent: (event) => events.push(event),
    executor: {
      execute: (args) =>
        new Promise((resolve, reject) => {
          const end = (error?: Error) => (error ? reject(error) : resolve({}));
          running.set(args.thread.id, { args, end });
          args.signal.addEventListener('abort', () => end(), { once: true });
        }),
    },
    attention: AttentionQueue,
    ...options,
  });
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  const begin = async (text: string, cwd = '/work') => {
    const threadId = (await call<{ id: string }>('thread/start', { cwd })).id;
    const turnId = (await call<{ id: string }>('turn/start', { threadId, input: { text } })).id;
    return { threadId, turnId };
  };
  const statuses = async (threadId: string) =>
    (await call<ThreadSnapshot>('thread/read', { threadId })).turns.map(({ status }) => status);
  const queue = async () => (await call<AttentionListResult>('attention/list')).items;
  return { server, events, running, call, begin, statuses, queue };
}

const kinds = (items: AttentionItem[]) => items.map(({ kind, title }) => `${kind} ${title}`);

describe('the parallel turn limit', () => {
  it('queues turns over the limit and starts them in order', async () => {
    const { server, running, begin, statuses } = harness({ maxParallelTurns: async () => 2 });
    const a = await begin('a');
    const b = await begin('b');
    const c = await begin('c');
    const d = await begin('d');
    await until(() => expect(running.size).toBe(2));
    // Accepted and saved, just not started.
    expect(await statuses(c.threadId)).toEqual(['in_progress']);
    expect([...running.keys()]).toEqual([a.threadId, b.threadId]);
    running.get(b.threadId)!.end();
    await until(() => expect(running.has(c.threadId)).toBe(true));
    expect(running.has(d.threadId)).toBe(false);
    running.get(a.threadId)!.end(new Error('boom'));
    await until(() => expect(running.has(d.threadId)).toBe(true));
    running.get(c.threadId)!.end();
    running.get(d.threadId)!.end();
    await server.waitForIdle();
    expect(await Promise.all([a, b, c, d].map((turn) => statuses(turn.threadId)))).toEqual([
      ['failed'],
      ['completed'],
      ['completed'],
      ['completed'],
    ]);
  });

  it.each([
    ['no setting', undefined],
    ['zero', async () => 0],
    ['text', async () => 'many'],
    ['an unreadable file', async () => Promise.reject(new Error('unreadable'))],
  ])('is four with %s', async (_case, maxParallelTurns) => {
    const { server, running, begin } = harness({ maxParallelTurns });
    for (let i = 0; i < 5; i++) await begin(`t${i}`);
    await until(() => expect(running.size).toBe(4));
    await server.shutdown();
    expect(running.size).toBe(4);
  });

  it('ends an interrupted queued turn at once and lets the next one take its place', async () => {
    const { server, running, call, begin, statuses, queue } = harness({
      store: durable(),
      maxParallelTurns: async () => 1,
    });
    const a = await begin('a');
    const b = await begin('b');
    const c = await begin('c');
    await until(() => expect(running.size).toBe(1));
    expect(await call('turn/interrupt', b)).toEqual({ interrupted: true });
    expect(await statuses(b.threadId)).toEqual(['interrupted']);
    expect(kinds(await queue())).toEqual(['running a', 'running c']);
    running.get(a.threadId)!.end();
    await until(() => expect(running.has(c.threadId)).toBe(true));
    running.get(c.threadId)!.end();
    await server.waitForIdle();
    expect(running.has(b.threadId)).toBe(false);
    // The thread is usable again.
    await call('turn/start', { threadId: b.threadId, input: { text: 'again' } });
    await until(() => expect(running.has(b.threadId)).toBe(true));
    await server.shutdown();
  });

  it('settles running and queued turns on shutdown without starting any', async () => {
    const { server, running, begin, statuses } = harness({
      store: durable(),
      maxParallelTurns: async () => 1,
    });
    const turns = [await begin('a'), await begin('b'), await begin('c')];
    await until(() => expect(running.size).toBe(1));
    await server.shutdown();
    expect(running.size).toBe(1);
    for (const { threadId } of turns) expect(await statuses(threadId)).toEqual(['interrupted']);
  });
});

describe('the needs-me queue', () => {
  it('lets one session work while another waits for approval', async () => {
    const { server, running, events, call, begin, queue } = harness();
    const a = await begin('task a', '/a');
    await until(() => expect(running.has(a.threadId)).toBe(true));
    const decision = running
      .get(a.threadId)!
      .args.requestApproval('Bash', 'requires approval: rm -rf dist');
    const b = await begin('task b', '/b');
    await until(() => expect(running.has(b.threadId)).toBe(true));

    const [first, second, ...rest] = await queue();
    expect(rest).toEqual([]);
    // Waiting replaces running for that turn; it is not listed twice.
    expect(first).toMatchObject({
      kind: 'approval',
      ...a,
      cwd: '/a',
      title: 'task a',
      toolName: 'Bash',
      reason: 'requires approval: rm -rf dist',
    });
    expect(second).toMatchObject({ kind: 'running', ...b, title: 'task b' });

    running.get(b.threadId)!.end();
    await until(async () =>
      expect(kinds(await queue())).toEqual(['approval task a', 'finished task b']),
    );
    const { requestId } = first as Extract<AttentionItem, { kind: 'approval' }>;
    await call('approval/respond', { ...a, requestId, decision: 'allow' });
    expect(await decision).toBe('allow');
    expect(kinds(await queue())).toEqual(['finished task b', 'running task a']);
    running.get(a.threadId)!.end();
    await server.waitForIdle();
    const revisions = events.flatMap((event) =>
      event.type === 'attention.changed' ? [event.revision] : [],
    );
    expect(revisions).toEqual(revisions.map((_, index) => index + 1));
    const listed = await call<AttentionListResult>('attention/list');
    expect(listed.revision).toBe(revisions.at(-1));
    // A signal only: no payload that could go stale.
    expect(events.find((event) => event.type === 'attention.changed')).toEqual({
      type: 'attention.changed',
      revision: 1,
    });
  });

  it('answers a question from the queue alone', async () => {
    const { server, running, call, begin, queue } = harness();
    const a = await begin('ask');
    await until(() => expect(running.size).toBe(1));
    const options = [{ label: 'Yes', description: 'do it' }];
    const answer = running
      .get(a.threadId)!
      .args.requestUserInput({ question: 'Go?', options, multiSelect: false });
    const [item] = await queue();
    expect(item).toMatchObject({ kind: 'question', question: 'Go?', options, multiSelect: false });
    const { requestId } = item as Extract<AttentionItem, { kind: 'question' }>;
    await call('user-input/respond', { ...a, requestId, answer: 'Yes' });
    expect(await answer).toBe('Yes');
    await server.shutdown();
    expect(await queue()).toEqual([]);
  });

  it('acknowledges outcomes only', async () => {
    const { server, running, call, begin, queue } = harness();
    const failed = await begin('fails');
    const done = await begin('works');
    const waiting = await begin('waits');
    const busy = await begin('busy');
    await until(() => expect(running.size).toBe(4));
    void running.get(waiting.threadId)!.args.requestApproval('Bash', 'ls');
    running.get(failed.threadId)!.end(new Error('boom'));
    running.get(done.threadId)!.end();
    await until(async () =>
      expect(kinds(await queue())).toEqual([
        'approval waits',
        'failed fails',
        'finished works',
        'running busy',
      ]),
    );
    const items = await queue();
    for (const item of items) {
      const acknowledged = call('attention/ack', { id: item.id });
      if (item.kind === 'failed' || item.kind === 'finished')
        await expect(acknowledged).resolves.toEqual({ acknowledged: true });
      else await expect(acknowledged).rejects.toThrow(/invalid_request/);
    }
    // Two clients, or two clicks, may race.
    await call('attention/ack', { id: items[1]!.id });
    expect(kinds(await queue())).toEqual(['approval waits', 'running busy']);
    expect(busy.threadId).toBe((await queue())[1]!.threadId);
    await server.shutdown();
  });

  it('drops an outcome once its thread continues or is archived, and follows a rename', async () => {
    const { server, running, call, begin, queue } = harness({ store: durable() });
    const a = await begin('first');
    const b = await begin('second');
    await until(() => expect(running.size).toBe(2));
    running.get(a.threadId)!.end();
    running.get(b.threadId)!.end();
    await server.waitForIdle();
    await call('thread/rename', { threadId: a.threadId, title: 'Renamed' });
    expect(kinds(await queue()).sort()).toEqual(['finished Renamed', 'finished second']);
    await call('thread/archive', { threadId: b.threadId });
    await call('turn/start', { threadId: a.threadId, input: { text: 'more' } });
    expect(kinds(await queue())).toEqual(['running Renamed']);
    await server.shutdown();
  });

  it('is advertised, while workspaces need a service', async () => {
    const without = await harness().call<InitializeResult>('initialize');
    expect(without.capabilities.attention).toBe(true);
    expect(without.capabilities).not.toHaveProperty('workspaces');
    await expect(harness().call('workspaces/list')).rejects.toThrow(/not available/);
  });

  it('stays silent in a host without it, where turns and approvals still work', async () => {
    const { server, events, running, call, begin, statuses } = harness({
      attention: undefined,
      store: durable(),
    });
    const { capabilities } = await call<InitializeResult>('initialize');
    expect(capabilities).not.toHaveProperty('attention');
    await expect(call('attention/list')).rejects.toThrow(/invalid_request.*not available/);
    await expect(call('attention/ack', { id: 'x' })).rejects.toThrow(/not available/);

    const { threadId, turnId } = await begin('first');
    await until(() => expect(running.size).toBe(1));
    const { args, end } = running.get(threadId)!;
    const decision = args.requestApproval('Bash', 'why');
    const answer = args.requestUserInput({ question: 'Which?', options: [] });
    const requestId = (type: ProtocolEvent['type']) =>
      (events.find((event) => event.type === type) as { requestId: string }).requestId;
    await call('approval/respond', {
      threadId,
      turnId,
      requestId: requestId('approval.requested'),
      decision: 'allow',
    });
    await call('user-input/respond', {
      threadId,
      turnId,
      requestId: requestId('user-input.requested'),
      answer: 'this',
    });
    expect([await decision, await answer]).toEqual(['allow', 'this']);
    end();
    await server.waitForIdle();
    expect(await statuses(threadId)).toEqual(['completed']);
    await call('thread/rename', { threadId, title: 'Renamed' });
    await call('thread/archive', { threadId });
    expect(events.map(({ type }) => type)).not.toContain('attention.changed');
    await server.shutdown();
  });
});
