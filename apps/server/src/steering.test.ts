// A message for a turn that is under way, from the client that writes it to the
// thread that keeps it.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RuntimeHost,
  ToolRegistry,
  withoutReminders,
  type Provider,
  type ProviderResult,
} from '@deepcode/core';
import type {
  InitializeResult,
  ProtocolEvent,
  ProtocolMethod,
  ThreadSnapshot,
  TurnSnapshot,
  TurnSteerResult,
} from '@deepcode/protocol';

import { historyFromThread, RuntimeHostExecutor } from './runtime-executor.js';
import { AppServer, type AppServerOptions } from './server.js';
import { CanonicalThreadStore } from './store.js';

let root: string;
let stop: () => Promise<void>;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-server-steering-')));
  await mkdir(join(root, 'project'));
});
afterEach(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
});

const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
const look: ProviderResult = {
  content: [{ type: 'tool_use', id: 'call', name: 'Glob', input: { pattern: '*' } }],
  stopReason: 'tool_use',
  usage,
};
const say = (text: string): ProviderResult => ({
  content: [{ type: 'text', text }],
  stopReason: 'end_turn',
  usage,
});

/** `answer` is asked for each request to the model, with the texts of the user in it. */
function serve(
  answer: (texts: string[]) => Promise<ProviderResult> | ProviderResult,
  options: Partial<AppServerOptions> = {},
) {
  const events: ProtocolEvent[] = [];
  const provider: Provider = {
    name: 'scripted',
    runTurn: async ({ messages }) =>
      answer(
        messages.flatMap(({ role, content }) =>
          content.flatMap((block) =>
            role === 'user' && block.type === 'text' ? withoutReminders(block.text) : [],
          ),
        ),
      ),
  };
  const server = new AppServer({
    store: new CanonicalThreadStore(join(root, 'threads-v1'), join(root, 'sessions')),
    executor: new RuntimeHostExecutor({
      createHost: (cwd) => ({
        host: new RuntimeHost({
          ...{ provider, cwd, tools: new ToolRegistry(), mode: 'bypassPermissions' as const },
          ...{ disableLedger: true, sandboxDefaultMode: 'danger-full-access' as const },
        }),
        prepareUserMessage: async (text) => ({
          text: text.replace('@page', 'PAGE'),
          diagnostics: [],
        }),
      }),
      model: 'fake',
    }),
    onEvent: (event) => events.push(event),
    ...options,
  });
  stop = () => server.shutdown();
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  const thread = async () => {
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', {
      cwd: join(root, 'project'),
    });
    const send = async (text: string) =>
      (await call<TurnSnapshot>('turn/start', { threadId, input: { text } })).id;
    return {
      threadId,
      send,
      steer: (turnId: string, text: string, messageId = 'm1') =>
        call<TurnSteerResult>('turn/steer', { threadId, turnId, messageId, text }),
      ended: (turnId: string) =>
        vi.waitFor(
          () =>
            expect(
              events.some(
                (event) =>
                  'turn' in event && event.type !== 'turn.started' && event.turn.id === turnId,
              ),
            ).toBe(true),
          { timeout: 10_000 },
        ),
      read: () => call<ThreadSnapshot>('thread/read', { threadId }),
    };
  };
  return { call, events, thread };
}

/** A model that waits to be told to go on. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe('turn/steer', () => {
  it('reaches the turn under way, and stays in the thread as a message of the user', async () => {
    const { open, opened } = gate();
    const requests: string[][] = [];
    const { events, thread } = serve(async (texts) => {
      requests.push(texts);
      if (requests.length > 1) return say('done');
      await opened;
      return look;
    });
    const { send, steer, ended, read, threadId } = await thread();
    const turnId = await send('main');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(await steer(turnId, 'see @page')).toEqual({ accepted: true });
    expect(events.map(({ type }) => type)).not.toContain('turn.steered');
    open();
    await ended(turnId);
    expect(requests).toEqual([['main'], ['main', 'see PAGE']]);
    expect(events.find(({ type }) => type === 'turn.steered')).toMatchObject({
      ...{ threadId, turnId, messageId: 'm1', text: 'see @page' },
    });

    const { turns } = await read();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.items.map(({ type }) => type)).toEqual([
      ...['user_message', 'assistant_message', 'tool_result', 'user_message', 'assistant_message'],
    ]);
    expect(turns[0]!.items[3]!.payload.text).toBe('see @page');
    // The next turn is told what this one was told.
    const texts = historyFromThread(await read()).flatMap(({ role, content }) =>
      content.flatMap((block) => (role === 'user' && block.type === 'text' ? block.text : [])),
    );
    expect(texts).toEqual(['main', 'see PAGE']);
  });

  it('is refused by a turn that is over, and not lost with one that is stopped', async () => {
    const { opened, open } = gate();
    let asked = 0;
    const { call, events, thread } = serve(async () => {
      asked++;
      await opened;
      return look;
    });
    const { send, steer, ended, threadId, read } = await thread();
    const turnId = await send('main');
    await vi.waitFor(() => expect(asked).toBe(1));
    expect(await steer(turnId, 'never read')).toEqual({ accepted: true });
    const stopped = call('turn/interrupt', { threadId, turnId });
    open();
    await stopped;
    await ended(turnId);
    expect(events.map(({ type }) => type)).not.toContain('turn.steered');
    expect(JSON.stringify(await read())).not.toContain('never read');
    expect(await steer(turnId, 'too late')).toEqual({ accepted: false });
  });

  it('is refused by a turn that broke, as soon as others hear of it', async () => {
    const accepted: unknown[] = [];
    const { call, thread } = serve(() => say('done'), {
      executor: {
        steerable: true,
        execute: async () => {
          throw new Error('broken');
        },
      },
      onEvent: (event) => {
        if (event.type !== 'turn.failed') return;
        const { id: turnId, threadId } = event.turn;
        accepted.push(call('turn/steer', { threadId, turnId, messageId: 'm', text: 'and?' }));
      },
    });
    await (await thread()).send('main');
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    expect(await accepted[0]).toEqual({ accepted: false });
  });

  it('takes a message for its own thread only, and not without end', async () => {
    const { open, opened } = gate();
    const { thread } = serve(async () => {
      await opened;
      return say('done');
    });
    const [one, other] = [await thread(), await thread()];
    const turnId = await one.send('main');
    await expect(other.steer(turnId, 'hi')).rejects.toThrow('does not belong');
    await expect(one.steer(turnId, '  ')).rejects.toThrow('characters');
    await expect(one.steer(turnId, 'x'.repeat(100_001))).rejects.toThrow('characters');
    for (let i = 0; i < 20; i++) await one.steer(turnId, `${i}`, `m${i}`);
    await expect(one.steer(turnId, 'one more')).rejects.toThrow('Too many');
    open();
    await one.ended(turnId);
  });

  it('is advertised only by a server whose turns read it', async () => {
    const steering = async (options?: Partial<AppServerOptions>) => {
      const { call } = serve(() => say('done'), options);
      const { capabilities } = await call<InitializeResult>('initialize');
      await stop();
      return capabilities.steering;
    };
    expect(await steering()).toBe(true);
    expect(await steering({ executor: { execute: async () => ({}) } })).toBeUndefined();
  });
});
