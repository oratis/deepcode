import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { records, type Records } from '../changes/records.test-util.js';
import type { RecordedChange } from '../changes/recorder.js';
import { applyWithCeremony } from '../runtime/apply-ceremony.js';
import { captureSnapshot } from '../sessions/snapshots.js';
import { planRollback, type RollbackContext } from './rollback.js';
import { buildToolCallRecord } from './record-tool-call.js';
import type { LedgerRecord } from './index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('planRollback', () => {
  let r: Records;

  beforeEach(async () => {
    r = await records();
  });
  afterEach(() => r.remove());

  function record(change: RecordedChange, overrides: Partial<LedgerRecord> = {}): LedgerRecord {
    return {
      id: 'chg-1',
      timestamp: '2026-08-08T00:00:00.000Z',
      ...buildToolCallRecord({
        ...{ tool: 'Write', input: {}, cwd: r.repo, threadId: r.sessionId, change },
      }),
      ...overrides,
    };
  }
  const plan = (record: LedgerRecord, how: Partial<RollbackContext> = {}) =>
    planRollback({ record, manager: r.manager, cwd: r.repo, ...how });

  async function ready(record: LedgerRecord, how: Partial<RollbackContext> = {}) {
    const planned = await plan(record, how);
    if (planned.status !== 'ready') throw new Error(`expected a plan: ${planned.reason}`);
    return planned.plan;
  }

  it('restores the pre-change contents through the ceremony', async () => {
    const undo = await ready(record(await r.edit('a.txt', 'changed\n')));
    expect(undo.preview).toEqual(['restore a.txt']);
    expect(undo.warnings).toEqual([]);
    const outcome = await applyWithCeremony(undo, async () => 'accept');
    expect(outcome.status).toBe('applied');
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });

  it('changes nothing when the user rejects', async () => {
    const undo = await ready(record(await r.edit('a.txt', 'changed\n')));
    await applyWithCeremony(undo, async () => 'reject');
    expect(await r.read('a.txt')).toBe('changed\n');
  });

  it('undoes what came after as well, if asked to', async () => {
    const first = record(await r.edit('a.txt', 'v2\n'));
    await r.edit('a.txt', 'v3\n', 'turn-2');
    await r.command(() => r.write('new.txt', 'x'), 'turn-3');
    const undo = await ready(first, { andLater: true });
    expect(undo.preview).toEqual(['restore a.txt', 'delete new.txt']);
    await applyWithCeremony(undo, async () => 'accept');
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });

  it('warns about what is not undone', async () => {
    const first = record(await r.edit('a.txt', 'v2\n'));
    await r.command(() => undefined, 'turn-2', r.root);
    const undo = await ready(first, { andLater: true });
    expect(undo.warnings).toEqual([expect.stringContaining('not in a Git repository')]);
  });

  it('explains all four things before asking', async () => {
    const { explanation } = await ready(record(await r.edit('a.txt', 'changed\n')));
    expect(explanation.source).toContain('chg-1');
    expect(explanation.method).toBeTruthy();
    expect(explanation.application).toBeTruthy();
    expect(explanation.rollback).toBeTruthy();
  });

  describe('what it refuses to plan', () => {
    it('a file that changed since, unless the others may go alone', async () => {
      const change = record(
        await r.command(async () => {
          await r.write('a.txt', 'changed\n');
          await r.write('b.txt', 'changed\n');
        }),
      );
      await r.write('a.txt', 'by the user\n');
      expect(await plan(change)).toMatchObject({
        status: 'unavailable',
        files: [{ path: 'a.txt', conflict: 'it has changed since' }, { path: 'b.txt' }],
      });
      const undo = await ready(change, { skipConflicts: true });
      expect(undo.preview).toEqual(['restore b.txt']);
      expect(undo.warnings).toEqual(['a.txt is left alone: it has changed since']);
      await applyWithCeremony(undo, async () => 'accept');
      expect(await r.read('a.txt')).toBe('by the user\n');
      expect(await r.read('b.txt')).toBe('b\n');
    });

    it('a command nobody watched', async () => {
      const change = record(await r.command(() => undefined, 'turn-1', r.root));
      expect(await plan(change)).toEqual({
        status: 'unavailable',
        reason: "it isn't known what it changed: this folder is not in a Git repository",
      });
    });

    it('a record that is undone already', async () => {
      const change = record(await r.edit('a.txt', 'changed\n'));
      await applyWithCeremony(await ready(change), async () => 'accept');
      expect(await plan(change)).toMatchObject({
        reason: 'the files are already as they were before this change',
      });
    });

    it('a record with no rollback hint, or not tied to a session', async () => {
      const change = await r.edit('a.txt', 'changed\n');
      expect(await plan(record(change, { rollbackHint: undefined }))).toMatchObject({
        reason: 'this record has no rollback point',
      });
      expect(await plan(record(change, { threadId: undefined }))).toMatchObject({
        status: 'unavailable',
      });
    });

    it('a snapshot that has aged out', async () => {
      // Snapshots and ledger records expire on different schedules, so this is
      // normal rather than corruption — the user gets a reason, not a stack.
      const change = record(await r.edit('a.txt', 'changed\n'));
      expect(
        await plan({ ...change, rollbackHint: { kind: 'snapshot', ref: '99' } }),
      ).toMatchObject({ reason: 'snapshot 99 is no longer available' });
    });
  });

  it('still undoes records of an older version, except for its commands', async () => {
    const args = {
      ...{ sessionsRoot: r.manager.resourceRoot, sessionId: r.sessionId, cwd: r.repo },
      filePath: `${r.repo}/a.txt`,
    };
    await captureSnapshot({ ...args, reason: 'pre-Edit' });
    await r.write('a.txt', 'changed\n');
    await captureSnapshot({ ...args, reason: 'post-Edit' });
    const old: LedgerRecord = {
      ...{ id: 'chg-1', timestamp: '2026-08-08T00:00:00.000Z', actor: 'agent' },
      ...{ threadId: r.sessionId, paths: ['a.txt'], summary: 'edited a.txt' },
      rollbackHint: { kind: 'snapshot', ref: '1' },
    };
    expect((await ready(old)).preview).toEqual(['restore a.txt']);
  });
});
