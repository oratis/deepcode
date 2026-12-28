// What the model got with a message is more than what the user wrote. The
// thread keeps both, so that the next request begins with the same.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RuntimeHost,
  SessionManager,
  ToolRegistry,
  type Provider,
  type StoredMessage,
} from '@deepcode/core';
import type { ThreadSnapshot } from '@deepcode/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { historyFromThread, RuntimeHostExecutor } from './runtime-executor.js';
import { AppServer } from './server.js';
import { CanonicalThreadStore } from './store.js';

let root: string;
let cwd: string;
let store: CanonicalThreadStore;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-sent-')));
  cwd = join(root, 'project');
  await mkdir(cwd);
  store = new CanonicalThreadStore(join(root, 'threads-v1'), join(root, 'sessions'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const textOf = (message: StoredMessage | undefined): string => {
  const block = message?.content[0];
  return block?.type === 'text' ? block.text : '';
};

it('keeps reminders and resources in the conversation, and shows what the user wrote', async () => {
  const requests: StoredMessage[][] = [];
  const provider: Provider = {
    name: 'scripted',
    runTurn: async ({ messages }) => {
      requests.push(structuredClone(messages));
      const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
      return { content: [{ type: 'text', text: 'fine' }], stopReason: 'end_turn', usage };
    },
  };
  const server = new AppServer({
    store,
    executor: new RuntimeHostExecutor({
      sessionManager: new SessionManager({ root: join(root, 'sessions') }),
      createHost: () => ({
        host: new RuntimeHost({ provider, cwd, tools: new ToolRegistry(), disableLedger: true }),
        prepareUserMessage: async (text) => ({ text: `${text}\n\nPAGE`, diagnostics: [] }),
      }),
      model: 'fake',
    }),
  });
  try {
    const call = async (method: 'thread/start' | 'turn/start' | 'thread/read', params: object) =>
      (await server.handle({ id: 1, method, params: { ...params } })).result as ThreadSnapshot;
    const { id: threadId } = await call('thread/start', { cwd });
    for (const text of ['read @page', 'and again']) {
      await call('turn/start', { threadId, input: { text } });
      await server.waitForIdle();
    }
    const [first, second] = requests;
    expect(textOf(first![0])).toMatch(
      /^<system-reminder>\nToday's date is [^]*Current working directory: [^]*\n\nread @page\n\nPAGE$/,
    );
    // The provider's cache holds the beginning only as long as it stays the same.
    expect(second!.slice(0, 1)).toEqual(first);
    const { turns } = await call('thread/read', { threadId });
    expect(turns.map(({ items }) => items.map(({ type }) => type))).toEqual([
      ['user_message', 'assistant_message'],
      ['user_message', 'assistant_message'],
    ]);
    expect(turns.map(({ items }) => items[0]!.payload.text)).toEqual(['read @page', 'and again']);
  } finally {
    await server.shutdown();
  }
});

it('shows a session of the CLI without what DeepCode told the model', async () => {
  const sessions = new SessionManager({ root: join(root, 'sessions') });
  const { id } = await sessions.create(cwd);
  const text = "<system-reminder>\nToday's date is 2026-12-27 (UTC).\n</system-reminder>\n\nhello";
  await sessions.append(id, { role: 'user', content: [{ type: 'text', text }] });
  const thread = (await store.load(id))!;
  expect(thread.turns[0]!.items[0]).toMatchObject({
    type: 'user_message',
    payload: { text: 'hello' },
  });
  expect(textOf(historyFromThread(thread)[0])).toBe(text);
});
