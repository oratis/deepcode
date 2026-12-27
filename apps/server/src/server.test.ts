import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type {
  InitializeResult,
  ProtocolEvent,
  ProtocolRequest,
  ThreadSnapshot,
} from '@deepcode/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppServer, type TurnExecutor } from './server.js';
import { CanonicalThreadStore, FileThreadStore } from './store.js';

let temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
  temporaryRoots = [];
});

function request(
  id: number,
  method: ProtocolRequest['method'],
  params: Record<string, unknown> = {},
): ProtocolRequest {
  return { id, method, params };
}

function deterministicOptions() {
  let sequence = 0;
  let tick = 0;
  return {
    now: () => `2026-08-01T00:00:0${tick++}.000Z`,
    newId: (prefix: 'thread' | 'turn' | 'item') => `${prefix}-${++sequence}`,
  };
}

describe('AppServer', () => {
  it('resolves review actions from canonical findings and persists their turn association', async () => {
    const executor: TurnExecutor = {
      execute: vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              type: 'review_finding',
              payload: {
                findingId: 'finding-1',
                title: 'Null crash',
                body: 'The branch dereferences null.',
                path: 'src/a.ts',
                startLine: 4,
                endLine: 4,
                priority: 1,
              },
            },
          ],
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({}),
    };
    const server = new AppServer({ executor, ...deterministicOptions() });
    const started = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (started.result as { id: string }).id;
    await server.handle(request(2, 'turn/start', { threadId, input: { text: 'review' } }));
    await server.waitForIdle();

    const applied = await server.handle(
      request(3, 'review/apply', { threadId, findingIds: ['finding-1'] }),
    );
    const turnId = (applied.result as { id: string }).id;
    await server.waitForIdle();
    const read = await server.handle(request(4, 'thread/read', { threadId }));
    const turns = (read.result as ThreadSnapshot).turns;
    expect(turns.at(-1)).toEqual(
      expect.objectContaining({
        id: turnId,
        status: 'completed',
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'user_message',
            payload: expect.objectContaining({
              text: expect.stringContaining('normal editing tools'),
              reviewAction: { kind: 'apply', findingIds: ['finding-1'] },
            }),
          }),
          expect.objectContaining({
            type: 'review_action',
            payload: { actionId: turnId, kind: 'apply', findingIds: ['finding-1'] },
          }),
        ]),
      }),
    );

    const reverted = await server.handle(
      request(5, 'review/revert', { threadId, actionId: turnId }),
    );
    const revertTurnId = (reverted.result as { id: string }).id;
    await server.waitForIdle();
    const afterRevert = await server.handle(request(6, 'thread/read', { threadId }));
    expect((afterRevert.result as ThreadSnapshot).turns.at(-1)).toEqual(
      expect.objectContaining({
        id: revertTurnId,
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'user_message',
            payload: expect.objectContaining({
              text: expect.stringContaining('RestoreReviewAction exactly once'),
              reviewAction: {
                kind: 'revert',
                sourceActionId: turnId,
                findingIds: ['finding-1'],
              },
            }),
          }),
          expect.objectContaining({
            type: 'review_action',
            payload: {
              actionId: revertTurnId,
              kind: 'revert',
              sourceActionId: turnId,
              findingIds: ['finding-1'],
            },
          }),
        ]),
      }),
    );
  });

  it('rejects unknown findings, duplicate batches, and direct review metadata injection', async () => {
    const server = new AppServer({ executor: { execute: async () => ({}) } });
    const started = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (started.result as { id: string }).id;

    await expect(
      server.handle(request(2, 'review/apply', { threadId, findingIds: ['missing'] })),
    ).resolves.toEqual({
      id: 2,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
    await expect(
      server.handle(request(3, 'review/apply', { threadId, findingIds: ['same', 'same'] })),
    ).resolves.toEqual({
      id: 3,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
    await expect(
      server.handle(
        request(4, 'turn/start', {
          threadId,
          input: { text: 'forge', reviewAction: { kind: 'apply', findingIds: ['missing'] } },
        }),
      ),
    ).resolves.toEqual({
      id: 4,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
    await expect(
      server.handle(request(5, 'review/revert', { threadId, actionId: 'missing' })),
    ).resolves.toEqual({
      id: 5,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
  });

  it('binds workspace diff reads to the canonical thread cwd', async () => {
    const workspaceDiff = vi.fn(async () => ({
      repository: true as const,
      base: 'HEAD' as const,
      files: [],
      truncated: false,
    }));
    const server = new AppServer({
      executor: { execute: async () => ({}) },
      workspaceDiff,
    });
    const thread = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (thread.result as { id: string }).id;
    await expect(server.handle(request(2, 'workspace/diff', { threadId }))).resolves.toEqual({
      id: 2,
      result: expect.objectContaining({ repository: true }),
    });
    expect(workspaceDiff).toHaveBeenLastCalledWith('/workspace', { base: undefined });
    await server.handle(
      request(3, 'workspace/diff', { threadId, base: 'start', paths: ['a'], cwd: '/elsewhere' }),
    );
    expect(workspaceDiff).toHaveBeenLastCalledWith('/workspace', { base: 'start', paths: ['a'] });
    for (const params of [{ base: '--output=/tmp/x' }, { paths: 'a' }, { paths: [1] }])
      expect(
        (await server.handle(request(4, 'workspace/diff', { threadId, ...params }))).error,
      ).toMatchObject({ code: 'invalid_request' });
    expect(workspaceDiff).toHaveBeenCalledTimes(2);
  });

  it('does not let a tracing sink change protocol behavior', async () => {
    const server = new AppServer({
      executor: { execute: async () => ({}) },
      onTrace: () => {
        throw new Error('trace sink failed');
      },
    });

    await expect(server.handle(request(1, 'initialize'))).resolves.toEqual({
      id: 1,
      result: expect.objectContaining({ protocolVersion: 1 }),
    });
  });

  it('advertises and returns value-free configuration diagnostics when provided', async () => {
    const server = new AppServer({
      executor: { execute: async () => ({}) },
      configDiagnostics: async (cwd) => ({
        cwd,
        trustStatus: 'untrusted',
        layers: [],
        provenance: { '/model': { layer: 'user', path: '/home/.deepcode/settings.json' } },
        gated: [],
        issues: [],
      }),
    });

    await expect(server.handle(request(1, 'initialize'))).resolves.toEqual({
      id: 1,
      result: expect.objectContaining({
        capabilities: expect.objectContaining({ configDiagnostics: true }),
      }),
    });
    await expect(
      server.handle(request(2, 'config/diagnostics', { cwd: '/workspace' })),
    ).resolves.toEqual({
      id: 2,
      result: expect.objectContaining({
        cwd: '/workspace',
        provenance: expect.objectContaining({
          '/model': expect.objectContaining({ layer: 'user' }),
        }),
      }),
    });
  });

  it('does not advertise unavailable configuration diagnostics', async () => {
    const server = new AppServer({ executor: { execute: async () => ({}) } });
    const initialized = await server.handle(request(1, 'initialize'));
    expect(initialized.result).toEqual(
      expect.objectContaining({
        capabilities: expect.objectContaining({ configDiagnostics: false }),
      }),
    );
    await expect(
      server.handle(request(2, 'config/diagnostics', { cwd: '/workspace' })),
    ).resolves.toEqual({
      id: 2,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
  });

  it('routes initialization and thread lifecycle requests', async () => {
    const server = new AppServer({
      executor: { execute: async () => ({}) },
      ...deterministicOptions(),
    });

    await expect(server.handle(request(1, 'initialize'))).resolves.toEqual({
      id: 1,
      result: expect.objectContaining({ protocolVersion: 1 }),
    });
    const started = await server.handle(request(2, 'thread/start', { cwd: '/workspace' }));
    expect(started).toEqual({
      id: 2,
      result: expect.objectContaining({ id: 'thread-1', cwd: '/workspace' }),
    });
    await expect(
      server.handle(request(3, 'thread/read', { threadId: 'thread-1' })),
    ).resolves.toEqual(started.id === 2 ? { id: 3, result: started.result } : undefined);
  });

  it('persists completed items and terminal state while publishing deltas transiently', async () => {
    const events: ProtocolEvent[] = [];
    const executor: TurnExecutor = {
      execute: async ({ publishDelta, publishToolStarted, publishToolCompleted, publishUsage }) => {
        publishDelta('assistant-stream', 'hel');
        publishToolStarted('tool-1', 'Read', { file_path: 'README.md' });
        publishToolCompleted('tool-1', { content: 'contents' });
        publishUsage({ model: 'main', inputTokens: 1, outputTokens: 2 });
        return {
          items: [{ type: 'assistant_message', payload: { text: 'hello' } }],
        };
      },
    };
    const server = new AppServer({
      executor,
      onEvent: (event) => events.push(event),
      ...deterministicOptions(),
    });
    await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const started = await server.handle(
      request(2, 'turn/start', { threadId: 'thread-1', input: { text: 'hello' } }),
    );
    const traceId = (started.result as { traceId: string }).traceId;
    expect(traceId).toMatch(/^trace-/);
    expect(started).toEqual({
      id: 2,
      result: expect.objectContaining({ id: 'turn-3', status: 'in_progress' }),
    });
    await server.waitForIdle();

    const read = await server.handle(request(3, 'thread/read', { threadId: 'thread-1' }));
    expect(read).toEqual({
      id: 3,
      result: expect.objectContaining({
        turns: [
          expect.objectContaining({
            status: 'completed',
            items: [
              expect.objectContaining({ type: 'user_message' }),
              expect.objectContaining({ type: 'assistant_message', payload: { text: 'hello' } }),
            ],
          }),
        ],
      }),
    });
    expect(events.map((event) => event.type)).toContain('item.delta');
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['tool.started', 'tool.completed', 'usage.updated']),
    );
    expect(
      events
        .filter(
          (event) =>
            ('turnId' in event && event.turnId === 'turn-3') ||
            ('turn' in event && event.turn.id === 'turn-3'),
        )
        .every((event) => event.traceId === traceId),
    ).toBe(true);
    expect((read.result as { turns: Array<{ items: unknown[] }> }).turns[0]?.items).toHaveLength(2);
  });

  it('records what a turn used, per model, however it ends', async () => {
    for (const end of ['completed', 'failed', 'thrown'] as const) {
      const server = new AppServer({
        executor: {
          execute: async ({ publishUsage }) => {
            const one = { model: 'main', inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 };
            publishUsage(one);
            publishUsage({ ...one, model: 'helper', inputTokens: 900, aside: true });
            publishUsage({ ...one, inputTokens: 130, reasoningTokens: 5 });
            if (end === 'thrown') throw new Error('gone');
            return { status: end };
          },
        },
        ...deterministicOptions(),
      });
      await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
      await server.handle(
        request(2, 'turn/start', { threadId: 'thread-1', input: { text: 'hello' } }),
      );
      await server.waitForIdle();
      const { result } = await server.handle(request(3, 'thread/read', { threadId: 'thread-1' }));
      expect((result as ThreadSnapshot).turns[0]!.usage, end).toEqual({
        models: [
          {
            model: 'main',
            inputTokens: 230,
            cacheReadTokens: 80,
            outputTokens: 40,
            reasoningTokens: 5,
          },
          {
            model: 'helper',
            inputTokens: 900,
            cacheReadTokens: 40,
            outputTokens: 20,
            reasoningTokens: 0,
          },
        ],
        // The helper's request says nothing about the conversation's own size.
        contextTokens: 150,
      });
    }
  });

  it('serves a usage summary only where the host offers one', async () => {
    const answer = { rows: [], unrecordedTurns: 3 };
    const executor: TurnExecutor = { execute: async () => ({}) };
    const offers = new AppServer({ executor, usage: async () => answer });
    const without = new AppServer({ executor });
    const initialized = async (server: AppServer) =>
      (await server.handle(request(1, 'initialize', {}))).result as InitializeResult;
    expect((await initialized(offers)).capabilities.usage).toBe(true);
    expect((await initialized(without)).capabilities.usage).toBeUndefined();
    expect((await offers.handle(request(2, 'usage/summary', {}))).result).toEqual(answer);
    expect((await without.handle(request(2, 'usage/summary', {}))).error?.code).toBe(
      'invalid_request',
    );
  });

  it('goes on with a session as soon as a client knows that its turn is over', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deepcode-again-'));
    temporaryRoots.push(root);
    /** On a slow disk it takes a while from the last event of a turn until the lease is back. */
    class SlowStore extends CanonicalThreadStore {
      override withWriter<T>(id: string, run: () => Promise<T>): Promise<T> {
        return super.withWriter(id, async () => {
          const result = await run();
          await sleep(100);
          return result;
        });
      }
    }
    const store = new SlowStore(join(root, 'threads'), join(root, 'sessions'));
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    // As a client in another process, and not as a part of the turn that ends.
    const fromOutside = AsyncLocalStorage.snapshot();
    let turns = 0;
    let again: () => Promise<void> = async () => undefined;
    const server = new AppServer({
      executor: { execute: async () => ({}) },
      store,
      onEvent: ({ type }) =>
        void (type === 'turn.completed' && fromOutside(() => again().catch(reject))),
    });
    const ask = async (method: ProtocolRequest['method'], params: Record<string, unknown>) => {
      const { error, result } = await server.handle(request(1, method, params));
      if (error) throw new Error(error.message);
      return result as { id: string };
    };
    const { id: threadId } = await ask('thread/start', { cwd: root });
    again = async () => {
      if (++turns === 4) {
        await ask('thread/rename', { threadId, title: 'Four' });
        resolve();
      } else await ask('turn/start', { threadId, input: { text: 'more' } });
    };
    await ask('turn/start', { threadId, input: { text: 'begin' } });
    await promise;
    await server.shutdown();
    expect(await store.load(threadId)).toMatchObject({ title: 'Four', turns: { length: 4 } });
  });

  it('interrupts the actual executor and emits one terminal event', async () => {
    const events: ProtocolEvent[] = [];
    let observedAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      observedAbort = resolve;
    });
    const executor: TurnExecutor = {
      execute: async ({ signal }) => {
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              observedAbort();
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      },
    };
    const server = new AppServer({
      executor,
      onEvent: (event) => events.push(event),
      ...deterministicOptions(),
    });
    await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    await server.handle(
      request(2, 'turn/start', { threadId: 'thread-1', input: { text: 'wait' } }),
    );

    await expect(
      server.handle(request(3, 'turn/interrupt', { threadId: 'thread-1', turnId: 'turn-3' })),
    ).resolves.toEqual({ id: 3, result: { interrupted: true } });
    await aborted;
    await server.waitForIdle();
    expect(events.filter((event) => event.type === 'turn.interrupted')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'turn.completed')).toHaveLength(0);
  });

  it('round-trips approval and user-input requests through the active turn', async () => {
    const events: ProtocolEvent[] = [];
    const responses: string[] = [];
    const executor: TurnExecutor = {
      execute: async ({ requestApproval, requestUserInput }) => {
        responses.push(await requestApproval('Bash', 'Run tests?'));
        responses.push(
          await requestUserInput({
            question: 'Choose scope',
            options: [{ label: 'All', description: 'Run every test' }],
          }),
        );
        return {};
      },
    };
    const server = new AppServer({ executor, onEvent: (event) => events.push(event) });
    const thread = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (thread.result as { id: string }).id;
    const started = await server.handle(
      request(2, 'turn/start', { threadId, input: { text: 'test' } }),
    );
    const turnId = (started.result as { id: string }).id;
    const approval = events.find((event) => event.type === 'approval.requested');
    expect(approval).toEqual(
      expect.objectContaining({ type: 'approval.requested', threadId, turnId, toolName: 'Bash' }),
    );

    await expect(
      server.handle(
        request(3, 'approval/respond', {
          threadId,
          turnId,
          requestId: approval?.type === 'approval.requested' ? approval.requestId : '',
          decision: 'allow',
        }),
      ),
    ).resolves.toEqual({ id: 3, result: { accepted: true } });
    await Promise.resolve();

    const question = events.find((event) => event.type === 'user-input.requested');
    expect(question).toEqual(
      expect.objectContaining({ type: 'user-input.requested', threadId, turnId }),
    );
    await server.handle(
      request(4, 'user-input/respond', {
        threadId,
        turnId,
        requestId: question?.type === 'user-input.requested' ? question.requestId : '',
        answer: 'All',
      }),
    );
    await server.waitForIdle();

    expect(responses).toEqual(['allow', 'All']);
    expect(events.filter((event) => event.type === 'turn.completed')).toHaveLength(1);
    await expect(
      server.handle(
        request(5, 'approval/respond', {
          threadId,
          turnId,
          requestId: approval?.type === 'approval.requested' ? approval.requestId : '',
          decision: 'allow',
        }),
      ),
    ).resolves.toEqual({
      id: 5,
      error: expect.objectContaining({ code: 'invalid_request' }),
    });
  });

  it.each([
    ['the rule it was offered', 'Bash(=ls)', 'Bash(=ls)', 'always'],
    ['a wider rule', 'Bash(=ls)', 'Bash', 'allow'],
    ['no rule, as older clients do', 'Bash(=ls)', undefined, 'allow'],
    ['a rule nobody offered', undefined, 'Bash', 'allow'],
    ['neither', undefined, undefined, 'allow'],
  ])('takes "always" with %s as told', async (_, offered, returned, outcome) => {
    const events: ProtocolEvent[] = [];
    let decision: string | undefined;
    const server = new AppServer({
      executor: {
        execute: async ({ requestApproval }) => {
          decision = await requestApproval('Bash', 'requires approval: ls', offered);
          return {};
        },
      },
      onEvent: (event) => events.push(event),
    });
    const thread = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (thread.result as { id: string }).id;
    const started = await server.handle(
      request(2, 'turn/start', { threadId, input: { text: 'list' } }),
    );
    const asked = events.find((event) => event.type === 'approval.requested');
    if (asked?.type !== 'approval.requested') throw new Error('nothing was asked');
    expect(asked.rule).toBe(offered);
    await server.handle(
      request(3, 'approval/respond', {
        threadId,
        turnId: (started.result as { id: string }).id,
        requestId: asked.requestId,
        decision: 'always',
        rule: returned,
      }),
    );
    await server.waitForIdle();
    expect(decision).toBe(outcome);
  });

  it('releases a pending interaction when its turn is interrupted', async () => {
    let decision: string | undefined;
    const executor: TurnExecutor = {
      execute: async ({ requestApproval }) => {
        decision = await requestApproval('Bash', 'Run forever?');
        return {};
      },
    };
    const server = new AppServer({ executor });
    const thread = await server.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    const threadId = (thread.result as { id: string }).id;
    const started = await server.handle(
      request(2, 'turn/start', { threadId, input: { text: 'wait' } }),
    );
    const turnId = (started.result as { id: string }).id;

    await server.handle(request(3, 'turn/interrupt', { threadId, turnId }));
    await server.waitForIdle();

    expect(decision).toBe('deny');
    const read = await server.handle(request(4, 'thread/read', { threadId }));
    expect(read.result).toEqual(
      expect.objectContaining({ turns: [expect.objectContaining({ status: 'interrupted' })] }),
    );
  });

  it('marks an orphaned active turn interrupted when a new process resumes it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deepcode-app-server-'));
    temporaryRoots.push(root);
    const store = new FileThreadStore(root);
    const first = new AppServer({
      store,
      executor: { execute: () => new Promise(() => {}) },
      ...deterministicOptions(),
    });
    await first.handle(request(1, 'thread/start', { cwd: '/workspace' }));
    await first.handle(
      request(2, 'turn/start', { threadId: 'thread-1', input: { text: 'unfinished' } }),
    );

    const restarted = new AppServer({ store, executor: { execute: async () => ({}) } });
    const response = await restarted.handle(request(3, 'thread/resume', { threadId: 'thread-1' }));
    expect(response).toEqual({
      id: 3,
      result: expect.objectContaining({
        turns: [expect.objectContaining({ status: 'interrupted' })],
      }),
    });
  });

  it('returns structured errors for invalid requests', async () => {
    const server = new AppServer({ executor: { execute: async () => ({}) } });
    await expect(server.handle(request(1, 'thread/start'))).resolves.toEqual({
      id: 1,
      error: { code: 'invalid_request', message: 'cwd is required' },
    });
    await expect(
      server.handle(request(2, 'thread/read', { threadId: '../credentials' })),
    ).resolves.toEqual({
      id: 2,
      error: { code: 'invalid_request', message: 'threadId is invalid' },
    });
  });
});
