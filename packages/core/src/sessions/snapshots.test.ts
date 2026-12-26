import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureSnapshot, listSnapshots, readSnapshot, snapshotsDirFor } from './snapshots.js';

describe('snapshots', () => {
  let root: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dc-snaps-root-'));
    cwd = await mkdtemp(join(tmpdir(), 'dc-snaps-cwd-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it('captures a snapshot of an existing file', async () => {
    const path = join(cwd, 'foo.txt');
    await fs.writeFile(path, 'original content');
    const snap = await captureSnapshot({
      sessionsRoot: root,
      sessionId: 'sid',
      cwd,
      filePath: 'foo.txt',
      reason: 'pre-Edit',
      seq: 1,
    });
    expect(snap).toBeTruthy();
    expect(snap?.size).toBe(16);
    expect(snap?.existed).toBe(true);
    expect(snap?.reason).toBe('pre-Edit');
    expect(snap?.filePath).toBe(path);
    expect(snap?.capturedAtMs).toBeTypeOf('number');
    expect(new Date(snap!.capturedAtMs!).toISOString()).toBe(snap?.capturedAt);
    expect(await fs.readFile(snap!.blobPath, 'utf8')).toBe('original content');
  });

  it('captures empty snapshot for non-existent file', async () => {
    const snap = await captureSnapshot({
      sessionsRoot: root,
      sessionId: 'sid',
      cwd,
      filePath: 'missing.txt',
      reason: 'pre-Write',
      seq: 1,
    });
    expect(snap?.size).toBe(0);
    expect(snap?.existed).toBe(false);
  });

  it('listSnapshots reads back manifest', async () => {
    const path = join(cwd, 'x.txt');
    await fs.writeFile(path, 'v1');
    await captureSnapshot({
      sessionsRoot: root,
      sessionId: 'sid',
      cwd,
      filePath: 'x.txt',
      reason: 'pre-Edit',
      seq: 1,
      turnId: 'turn-1',
    });
    await fs.writeFile(path, 'v2');
    await captureSnapshot({
      sessionsRoot: root,
      sessionId: 'sid',
      cwd,
      filePath: 'x.txt',
      reason: 'post-Edit',
      seq: 2,
    });
    const snaps = await listSnapshots({ sessionsRoot: root, sessionId: 'sid' });
    expect(snaps).toHaveLength(2);
    expect(snaps[0]?.reason).toBe('pre-Edit');
    expect(snaps[0]?.turnId).toBe('turn-1');
    expect(snaps[1]?.reason).toBe('post-Edit');
  });

  it('gives the content back, or says that it is damaged', async () => {
    await fs.writeFile(join(cwd, 'y.txt'), 'original', { mode: 0o755 });
    const args = { sessionsRoot: root, sessionId: 'sid', cwd, filePath: 'y.txt', reason: 'pre' };
    const snap = await captureSnapshot(args);
    const directory = snapshotsDirFor(root, 'sid');
    expect(await readSnapshot(snap, directory)).toMatchObject({
      type: 'file',
      mode: 0o755,
      bytes: Buffer.from('original'),
    });
    expect(await readSnapshot({ ...snap, existed: false }, directory)).toEqual({ type: 'absent' });
    await expect(readSnapshot(snap, cwd)).rejects.toThrow('outside the session');
    await fs.writeFile(snap.blobPath, 'damaged!');
    await expect(readSnapshot(snap, directory)).rejects.toThrow('integrity check failed');
  });

  it('numbers snapshots that are taken at the same time', async () => {
    const args = { sessionsRoot: root, sessionId: 'sid', cwd, reason: 'pre-Write' };
    await Promise.all(
      [1, 2, 3, 4, 5].map((at) => captureSnapshot({ ...args, filePath: `${at}.txt` })),
    );
    const snaps = await listSnapshots({ sessionsRoot: root, sessionId: 'sid' });
    expect(snaps.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('listSnapshots returns [] for unknown session', async () => {
    expect(await listSnapshots({ sessionsRoot: root, sessionId: 'nope' })).toEqual([]);
  });
});
