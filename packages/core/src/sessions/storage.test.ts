import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listSessions,
  newSessionId,
  readMessages,
  readMeta,
  readSessionRecords,
  SessionCorruptionError,
  sessionFiles,
} from './storage.js';
import { writeMeta } from './legacy.test-util.js';
import { SessionManager } from './manager.js';

describe('session storage', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dc-sessions-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('newSessionId is unique enough', () => {
    const ids = new Set(Array.from({ length: 100 }, () => newSessionId()));
    expect(ids.size).toBe(100);
  });

  it('readMessages returns [] when jsonl missing', async () => {
    expect(await readMessages(root, 'nope')).toEqual([]);
  });

  it('reads desktop header + typed message JSONL without changing its bytes', async () => {
    const id = 'desktop-old';
    const path = sessionFiles(root, id).legacyJsonlPath;
    const original = [
      JSON.stringify({
        type: 'session_meta',
        id,
        cwd: '/desktop',
        created_at: 1_767_225_600,
        title: 'Legacy desktop',
      }),
      JSON.stringify({
        type: 'message',
        role: 'user',
        content: [{ type: 'text', text: 'hello from desktop' }],
        timestamp: '2026-01-01T00:00:01.000Z',
      }),
      '',
    ].join('\n');
    await writeFile(path, original, 'utf8');

    const parsed = await readSessionRecords(root, id);
    expect(parsed.format).toBe('desktop-v0');
    expect(parsed.meta).toMatchObject({ id, cwd: '/desktop', title: 'Legacy desktop' });
    expect(parsed.messages).toHaveLength(1);
    expect(await readFile(path, 'utf8')).toBe(original);
    await expect(readMeta(root, id)).resolves.toMatchObject({ id, cwd: '/desktop' });
  });

  it('tolerates only an incomplete final JSONL record', async () => {
    const id = 'truncated-tail';
    await writeFile(
      sessionFiles(root, id).legacyJsonlPath,
      `${JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'complete' }] })}\n{"role":"assistant"`,
      'utf8',
    );

    const parsed = await readSessionRecords(root, id);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ line: 2, code: 'truncated_tail', fatal: false }),
    ]);
    await expect(readMessages(root, id)).resolves.toHaveLength(1);
  });

  it('reports middle corruption instead of silently dropping history', async () => {
    const id = 'middle-corrupt';
    await writeFile(
      sessionFiles(root, id).legacyJsonlPath,
      [
        JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'before' }] }),
        '{not-json}',
        JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'after' }] }),
        '',
      ].join('\n'),
      'utf8',
    );

    const parsed = await readSessionRecords(root, id);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ line: 2, code: 'invalid_json', fatal: true }),
    ]);
    await expect(readMessages(root, id)).rejects.toBeInstanceOf(SessionCorruptionError);
  });

  it('listSessions sorts newest first', async () => {
    await writeMeta(root, {
      id: 'a',
      cwd: '/x',
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-01T00:00:00Z',
    });
    await writeMeta(root, {
      id: 'b',
      cwd: '/x',
      createdAt: '2025-02-01T00:00:00Z',
      updatedAt: '2026-06-01T00:00:00Z',
    });
    const list = await listSessions(root);
    expect(list.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('listSessions includes desktop-only JSONL sessions', async () => {
    await writeFile(
      sessionFiles(root, 'desktop-list').legacyJsonlPath,
      `${JSON.stringify({
        type: 'session_meta',
        id: 'desktop-list',
        cwd: '/desktop',
        created_at: 1_767_225_600,
      })}\n`,
      'utf8',
    );
    await expect(listSessions(root)).resolves.toEqual([
      expect.objectContaining({ id: 'desktop-list', cwd: '/desktop' }),
    ]);
  });

  it('sessionFiles returns sensible paths', () => {
    const f = sessionFiles('/root', 'abc');
    expect(f.metaPath).toBe('/root/abc.meta.json');
    expect(f.jsonlPath).toBe('/root/abc.v1.jsonl');
    expect(f.legacyJsonlPath).toBe('/root/abc.jsonl');
    expect(f.writerLockPath).toBe('/root/abc.writer.lock');
    expect(f.snapshotsDir).toBe('/root/abc/snapshots');
  });
});

// A delete ends in a recursive `rm` of `<root>/<id>`, so the id is a path
// segment resolved from a string the caller received. AGENTS.md asks for
// adversarial tests where a mistake destroys user work; this is that place.
describe('SessionManager.delete', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'deepcode-delete-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(['..', '.', '', '../..', 'a/b', '../escape'])(
    'refuses the id %j instead of resolving it into a path',
    async (id) => {
      // `..` is the one that matters: it is spelled entirely in characters an
      // id may legitimately contain, so a character-class check alone admits
      // it — and `join(sessionsRoot, '..')` is the directory above it.
      //
      // The sessions root is nested deep enough that every id here still
      // resolves inside `root`. Without that, a run with the guard removed
      // walks `rm -rf` up out of the fixture and into the system temp
      // directory — which is how this was confirmed, and not something a test
      // should be able to do by accident.
      const sessionsRoot = join(root, 'deep', 'deeper', 'sessions');
      await mkdir(sessionsRoot, { recursive: true });
      const guarded = join(root, 'keep-me.txt');
      await writeFile(guarded, 'not mine to delete', 'utf8');

      const manager = new SessionManager({ root: sessionsRoot });
      await expect((async () => manager.delete(id))()).rejects.toThrow(/session id/i);

      expect(await readFile(guarded, 'utf8')).toBe('not mine to delete');
      expect(await readdir(join(root, 'deep', 'deeper'))).toEqual(['sessions']);
    },
  );
});
