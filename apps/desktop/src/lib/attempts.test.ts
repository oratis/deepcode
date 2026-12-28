import type { Attempt } from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';
import { compareFiles, duration, workedMs } from './attempts.js';

const file = (path: string, additions = 1): Attempt['files'][number] => ({
  ...{ path, status: 'modified', additions, deletions: 0 },
});
const attempt = (over: Partial<Attempt>): Attempt =>
  ({ number: 1, state: 'completed', turns: [], files: [], ...over }) as Attempt;

describe('compareFiles', () => {
  it('puts what most of them changed first, with what each did in its place', () => {
    const rows = compareFiles([
      attempt({ files: [file('b.ts', 2), file('a.ts')] }),
      attempt({ files: [] }),
      attempt({ files: [file('b.ts', 5), file('c.ts')] }),
    ]);
    expect(rows.map(({ path }) => path)).toEqual(['b.ts', 'a.ts', 'c.ts']);
    expect(rows[0]!.changes.map((change) => change?.additions)).toEqual([2, undefined, 5]);
    expect(rows[2]!.changes.map((change) => change?.additions)).toEqual([undefined, undefined, 1]);
  });
});

describe('the time an attempt took', () => {
  const at = (seconds: number): string => new Date(seconds * 1000).toISOString();
  const turn = (over: Partial<Attempt['turns'][number]>): Attempt['turns'][number] => ({
    ...{ id: 't', threadId: 'x', status: 'completed', startedAt: at(0) },
    ...over,
  });

  it('is that of its turns, and of the one that runs until now', () => {
    const turns = [
      turn({ completedAt: at(60) }),
      turn({ startedAt: at(100), status: 'in_progress' }),
      // DeepCode was closed in the middle of it, so nobody knows.
      turn({ startedAt: at(10), status: 'interrupted' }),
    ];
    expect(workedMs(attempt({ turns }), 130_000)).toBe(90_000);
  });

  it('is said in words', () => {
    expect([4_400, 95_000, 7_260_000].map(duration)).toEqual(['4 s', '1 min 35 s', '2 h 1 min']);
  });
});
