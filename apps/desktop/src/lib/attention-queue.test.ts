import type { AttentionItem, AttentionListResult } from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';
import { AttentionQueue } from './attention-queue.js';

const item = (id: string, kind: 'running' | 'finished' = 'running'): AttentionItem => ({
  id,
  kind,
  threadId: `thread-${id}`,
  turnId: `turn-${id}`,
  cwd: '/repo',
  since: '2026-12-22T00:00:00.000Z',
});

/** A server whose answers are released by hand, in any order. */
function rig() {
  const readings: Array<{
    resolve: (result: AttentionListResult) => void;
    reject: (error: Error) => void;
  }> = [];
  const queue = new AttentionQueue(
    () => new Promise((resolve, reject) => readings.push({ resolve, reject })),
  );
  const answer = async (index: number, revision: number, ...ids: string[]): Promise<void> => {
    readings[index]!.resolve({ revision, items: ids.map((id) => item(id)) });
    await flush();
  };
  return { queue, readings, answer, ids: () => queue.getState().items.map(({ id }) => id) };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('AttentionQueue', () => {
  it('re-reads on a new revision and ignores one already seen', async () => {
    const { queue, readings, answer, ids } = rig();
    void queue.refresh();
    await answer(0, 4, 'a');

    queue.changed(4);
    queue.changed(3);
    expect(readings).toHaveLength(1);

    queue.changed(5);
    expect(readings).toHaveLength(2);
    await answer(1, 5, 'b');
    expect(ids()).toEqual(['b']);
  });

  it('never shows an answer older than the list on screen', async () => {
    const { queue, answer, ids } = rig();
    void queue.refresh();
    await answer(0, 9, 'new');
    void queue.refresh();
    await answer(1, 8, 'stale');
    expect(ids()).toEqual(['new']);
    expect(queue.getState().revision).toBe(9);
  });

  it('reads once more when something changed during a reading', async () => {
    const { queue, readings, answer, ids } = rig();
    void queue.refresh();
    queue.changed(1);
    queue.changed(2);
    await answer(0, 0);
    expect(readings).toHaveLength(2);
    await answer(1, 2, 'a');
    expect(readings).toHaveLength(2);
    expect(ids()).toEqual(['a']);
  });

  it('starts over when another server counts from the beginning', async () => {
    const { queue, answer, ids } = rig();
    void queue.refresh();
    await answer(0, 50, 'old');
    void queue.refresh(); // in flight to the old server
    queue.reset();
    expect(ids()).toEqual([]);
    await answer(1, 51, 'from the old server');
    expect(ids()).toEqual([]);
    await answer(2, 1, 'fresh');
    expect(ids()).toEqual(['fresh']);
    queue.changed(2);
    await answer(3, 2, 'next');
    expect(ids()).toEqual(['next']);
  });

  it('keeps the last list when a reading fails, and recovers', async () => {
    const { queue, readings, answer, ids } = rig();
    void queue.refresh();
    await answer(0, 1, 'a');
    void queue.refresh();
    readings[1]!.reject(new Error('pipe closed'));
    await flush();
    expect(ids()).toEqual(['a']);
    expect(queue.getState().error).toBe('pipe closed');
    void queue.refresh();
    await answer(2, 1, 'a');
    expect(queue.getState().error).toBeNull();
  });

  it('orders items by what needs the user first', async () => {
    const { queue, readings } = rig();
    void queue.refresh();
    readings[0]!.resolve({ revision: 1, items: [item('r'), item('f', 'finished')] });
    await flush();
    expect(queue.getState().items.map(({ kind }) => kind)).toEqual(['finished', 'running']);
  });
});
