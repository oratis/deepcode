import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionManager } from '@deepcode/core/sessions';
import { ProtocolRuntime, type ThreadSnapshot } from '@deepcode/protocol';
import { afterEach, describe, expect, it } from 'vitest';

import { CanonicalThreadStore } from './store.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'deepcode-thread-store-'));
  roots.push(root);
  const sessionsRoot = join(root, 'sessions');
  return {
    store: new CanonicalThreadStore(join(root, 'threads-v1'), sessionsRoot),
    sessions: new SessionManager({ root: sessionsRoot }),
  };
}

describe('CanonicalThreadStore', () => {
  it.each(['native', 'sdk', 'future', 'orphaned-sdk'])(
    'enforces %s engine history boundaries when forking a protocol thread',
    async (kind) => {
      const { store, sessions } = await fixture();
      const runtime = new ProtocolRuntime({ store });
      const source = await runtime.startThread('/workspace');
      const directory = join(sessions.resourceRoot, source.id);
      await mkdir(directory, { recursive: true });
      if (kind === 'orphaned-sdk') await mkdir(join(directory, 'claude-sdk'));
      else
        await writeFile(
          join(directory, 'engine.json'),
          JSON.stringify({
            version: kind === 'future' ? 99 : 1,
            engine: kind === 'native' ? 'native' : 'claude-sdk',
          }),
        );
      if (kind === 'native') {
        expect((await runtime.forkThread(source.id)).id).not.toBe(source.id);
        expect(await sessions.list()).toHaveLength(2);
      } else {
        await expect(runtime.forkThread(source.id)).rejects.toThrow(/cannot be forked/);
        expect((await sessions.list()).map((s) => s.id)).toEqual([source.id]);
        expect((await store.list()).map((s) => s.id)).toEqual([source.id]);
      }
    },
  );
  it('lists the other threads when one cannot be read, and says which', async () => {
    const { store, sessions } = await fixture();
    const runtime = new ProtocolRuntime({ store });
    const good = await runtime.startThread('/workspace');
    expect(await runtime.listThreads()).not.toHaveProperty('unreadable');
    const bad = await runtime.startThread('/workspace');
    const folder = join(sessions.resourceRoot, bad.id);
    const log = (await readdir(folder)).find((name) => name.startsWith('journal-'))!;
    const text = await readFile(join(folder, log), 'utf8');
    await writeFile(join(folder, log), text.replaceAll('/workspace', '/elsewhere'));

    const { threads, unreadable } = await new ProtocolRuntime({ store }).listThreads();
    expect(threads.map(({ id }) => id)).toEqual([good.id]);
    expect(unreadable).toEqual([{ id: bad.id, reason: expect.stringMatching(/./) }]);
  });
  it('keeps the title that tells a fork from its original', async () => {
    const { store } = await fixture();
    const runtime = new ProtocolRuntime({ store });
    const source = await runtime.startThread('/workspace');
    await runtime.startTurn(source.id, { text: 'Add a boss' });
    const fork = await runtime.forkThread(source.id);
    expect((await store.load(fork.id))?.title).toBe('Add a boss (fork)');
    expect((await store.load(source.id))?.title).toBe('Add a boss');
  });

  it('materializes protocol history into the canonical session index', async () => {
    const { store, sessions } = await fixture();
    const thread: ThreadSnapshot = {
      id: 'thread-1',
      cwd: '/workspace',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:02.000Z',
      turns: [
        {
          id: 'turn-1',
          threadId: 'thread-1',
          status: 'completed',
          startedAt: '2026-08-01T00:00:01.000Z',
          completedAt: '2026-08-01T00:00:02.000Z',
          items: [
            {
              id: 'item-1',
              type: 'user_message',
              payload: { text: 'Review the repository', model: 'deepseek-chat' },
              completedAt: '2026-08-01T00:00:01.000Z',
            },
            {
              id: 'item-2',
              type: 'assistant_message',
              payload: {
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Done' }],
                },
              },
              completedAt: '2026-08-01T00:00:02.000Z',
            },
          ],
        },
      ],
    };

    await store.save(thread);

    await expect(sessions.list()).resolves.toEqual([
      expect.objectContaining({
        id: thread.id,
        cwd: '/workspace',
        title: 'Review the repository',
        model: 'deepseek-chat',
      }),
    ]);
    await expect(sessions.load(thread.id)).resolves.toEqual({
      meta: expect.objectContaining({ id: thread.id }),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Review the repository' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      ],
    });

    const current = await sessions.load(thread.id);
    await sessions.updateMeta({ ...current!.meta, title: 'Renamed by user' });
    await store.save({ ...thread, updatedAt: '2026-08-01T00:00:03.000Z' });
    await expect(sessions.load(thread.id)).resolves.toEqual({
      meta: expect.objectContaining({ title: 'Renamed by user' }),
      messages: expect.any(Array),
    });
  });

  it('lazily imports a canonical or legacy session as a resumable protocol thread', async () => {
    const { store, sessions } = await fixture();
    const meta = await sessions.create('/legacy', { title: 'Existing chat' });
    await sessions.append(meta.id, {
      role: 'user',
      content: [{ type: 'text', text: 'Continue this' }],
    });
    await sessions.append(meta.id, {
      role: 'assistant',
      content: [{ type: 'text', text: 'Ready' }],
    });

    const imported = await store.load(meta.id);

    expect(imported).toEqual(
      expect.objectContaining({
        id: meta.id,
        cwd: '/legacy',
        turns: [
          expect.objectContaining({
            status: 'completed',
            items: [
              expect.objectContaining({ type: 'user_message' }),
              expect.objectContaining({ type: 'assistant_message' }),
            ],
          }),
        ],
      }),
    );
    await expect(store.load(meta.id)).resolves.toEqual(imported);
  });
});

describe('CanonicalThreadStore.delete', () => {
  const thread = (id: string): ThreadSnapshot => ({
    id,
    cwd: '/workspace',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:02.000Z',
    turns: [
      {
        id: `${id}-turn-1`,
        threadId: id,
        status: 'completed',
        startedAt: '2026-08-01T00:00:01.000Z',
        completedAt: '2026-08-01T00:00:02.000Z',
        items: [
          {
            id: `${id}-item-1`,
            type: 'user_message',
            payload: { text: 'hello', model: 'deepseek-chat' },
            completedAt: '2026-08-01T00:00:01.000Z',
          },
        ],
      },
    ],
  });

  it('removes both representations, so the thread cannot come back', async () => {
    // The snapshot and the canonical session projection share an id and are two
    // views of one thing. `list` reads both, so removing one and leaving the
    // other means the row reappears on the next refresh — as an empty session
    // that cannot be opened.
    const { store, sessions } = await fixture();
    await store.save(thread('thread-del'));

    expect(await store.load('thread-del')).not.toBeNull();
    expect(await sessions.list()).toHaveLength(1);

    await store.delete('thread-del');

    expect(await store.load('thread-del')).toBeNull();
    expect(await sessions.list()).toHaveLength(0);
    expect(await store.list()).toHaveLength(0);
  });

  it('leaves other threads alone', async () => {
    const { store } = await fixture();
    await store.save(thread('thread-keep'));
    await store.save(thread('thread-drop'));

    await store.delete('thread-drop');

    expect((await store.list()).map((t) => t.id)).toEqual(['thread-keep']);
  });
});
