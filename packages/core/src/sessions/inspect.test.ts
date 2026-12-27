import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StoredMessage } from '../types.js';
import { inspectSession, inspectSessions } from './inspect.js';
import { SessionManager } from './manager.js';
import { captureSnapshot } from './snapshots.js';
import { appendMessage, writeMeta } from './legacy.test-util.js';

let directory: string;
let manager: SessionManager;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dc-inspect-'));
  manager = new SessionManager({ root: join(directory, 'sessions') });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const said = (text: string): StoredMessage => ({ role: 'user', content: [{ type: 'text', text }] });
const meta = (id: string, day = 1) => ({
  id,
  cwd: '/work',
  title: `About ${id}`,
  createdAt: '2026-01-01',
  updatedAt: `2026-01-0${day}`,
});

async function old(id: string, day?: number) {
  await writeMeta(manager.root, meta(id, day));
  await appendMessage(manager.root, id, said('from before'));
}

async function current() {
  const { id } = await manager.create('/work', { title: 'New' });
  await manager.append(id, said('hello'));
  return id;
}

/** Puts something in the place of a session's first events. */
async function damage(id: string, change: (text: string) => string) {
  const folder = join(manager.resourceRoot, id);
  const log = join(
    folder,
    (await readdir(folder)).find((name) => name.startsWith('journal-'))!,
  );
  await writeFile(log, change(await readFile(log, 'utf8')));
}

/** Every file, with what is in it. */
async function everything() {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  return Object.fromEntries(
    await Promise.all(
      files.map(async ({ parentPath, name }) => {
        const path = join(parentPath, name);
        return [path, await readFile(path, 'utf8')];
      }),
    ),
  );
}

describe('inspectSessions', () => {
  it('says of each session what can be done with it, and changes none', async () => {
    const id = await current();
    await old('old', 3);
    await old('sdk', 2);
    await mkdir(join(manager.root, 'sdk/claude-sdk'), { recursive: true });
    await writeFile(
      join(manager.root, 'future.v1.jsonl'),
      '{"type":"session_meta","schema_version":99}\n',
    );
    const threads = join(directory, 'threads-v1');
    await mkdir(threads);
    await writeFile(join(threads, 'picture.json'), JSON.stringify(meta('picture', 1)));
    await writeFile(join(threads, 'old.json'), JSON.stringify(meta('old', 3)));
    await writeFile(join(threads, 'torn.json'), '{"id":');

    const before = await everything();
    const reports = await inspectSessions(manager, threads);
    expect(await everything()).toEqual(before);
    expect(reports.map(({ id, state }) => [id, state])).toEqual([
      [id, 'ready'],
      ['old', 'old'],
      ['sdk', 'view-only'],
      ['picture', 'view-only'],
      ['future', 'unreadable'],
      ['torn', 'unreadable'],
    ]);
    expect(reports[0]).toMatchObject({ title: 'New', cwd: '/work', messages: 1 });
    expect(reports[1]).toMatchObject({
      messages: 1,
      missing: ['turn-lifecycle', 'approval-history', 'execution-intents'],
    });
    expect(reports[2]!.problem).toContain('read-only');
    expect(reports[4]!.problem).toContain('Unsupported');
  });

  it('does not hide an old conversation whose first line is lost, nor name an empty file', async () => {
    await mkdir(manager.root, { recursive: true });
    const line = `${JSON.stringify({ type: 'message', schema_version: 1, ...said('hello') })}\n`;
    await writeFile(join(manager.root, 'headless.v1.jsonl'), line);
    await writeFile(join(manager.root, 'torn.v1.jsonl'), `{"type":"sess\n${line}`);
    await writeFile(join(manager.root, 'empty.v1.jsonl'), '');
    const reports = await inspectSessions(manager);
    expect(reports.map(({ id, state }) => `${id} ${state}`).sort()).toEqual([
      'headless unreadable',
      'torn unreadable',
    ]);
  });

  it('does not bring a deleted session back', async () => {
    const threads = join(directory, 'threads-v1');
    await mkdir(threads);
    const id = await current();
    await writeFile(join(threads, `${id}.json`), JSON.stringify(meta(id)));
    await manager.delete(id);
    expect(await inspectSessions(manager, threads)).toEqual([]);
    expect(await inspectSession(manager, id)).toBeUndefined();
    expect(await inspectSession(manager, 'never-there')).toBeUndefined();
  });

  it('notices damage in the middle, and events of a newer DeepCode', async () => {
    const damaged = await current();
    await damage(damaged, (text) => text.replace('hello', 'hullo'));
    const newer = await current();
    await manager.append(newer, said('more'));
    await damage(newer, (text) => text.replace('message.appended', 'message.imagined'));
    for (const id of [damaged, newer])
      expect(await inspectSession(manager, id)).toEqual({
        id,
        state: 'unreadable',
        problem: expect.any(String),
      });
  });

  it('knows whether the old files went on without it after an import', async () => {
    await old('old');
    await manager.append('old', said('from now'));
    const state = async () => (await inspectSession(manager, 'old'))?.imported?.since;
    expect(await state()).toBe('unchanged');
    await appendMessage(manager.root, 'old', said('from an older DeepCode'));
    expect(await state()).toBe('changed');
    await rm(join(manager.root, 'old.v1.jsonl'));
    expect(await state()).toBe('gone');
  });

  it('notices damaged versions of files, and a session that was given up', async () => {
    const id = await current();
    const file = join(directory, 'source');
    await writeFile(file, 'original');
    const snapshot = await captureSnapshot({
      ...{ sessionsRoot: manager.resourceRoot, sessionId: id, cwd: directory, filePath: file },
      ...{ reason: 'pre-Edit' as const, seq: 1 },
    });
    expect(await inspectSession(manager, id)).not.toHaveProperty('problem');
    await writeFile(snapshot!.blobPath, 'other');
    expect(await inspectSession(manager, id)).toMatchObject({
      state: 'ready',
      problem: '1 earlier version(s) of files are damaged',
    });
    await manager.journal(id).append([{ type: 'session.quarantined', payload: {} }]);
    expect(await inspectSession(manager, id)).toMatchObject({
      state: 'view-only',
      problem: expect.stringContaining('new session'),
    });
  });
});

describe('SessionManager.list', () => {
  it('lists the others when one cannot be read, and names that one', async () => {
    const good = await current();
    const bad = await current();
    await damage(bad, (text) => text.replace('hello', 'hullo'));
    // The import of this one is damaged. Its old file is another conversation by now.
    await old('taken');
    await manager.append('taken', said('hello'));
    await damage('taken', (text) => text.replace('hello', 'hullo'));

    const named: string[] = [];
    const listed = await manager.list((id) => named.push(id));
    expect(listed.map(({ id }) => id)).toEqual([good]);
    expect(named.sort()).toEqual([bad, 'taken'].sort());
    await expect(manager.load(bad)).rejects.toThrow();
  });
});
