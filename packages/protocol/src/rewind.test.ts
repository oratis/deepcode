import { describe, expect, it } from 'vitest';

import { allTurns, undoableRewind } from './rewind.js';
import { MemoryThreadStore, ProtocolRuntime } from './runtime.js';
import type { ThreadSnapshot, TurnSnapshot } from './types.js';

const turn = (id: string): TurnSnapshot => ({
  ...{ id, threadId: 't', status: 'completed', startedAt: '', items: [] },
});
const rewound = { at: 'now', after: 'a', turns: ['b'], files: 1, change: 'c' };
const thread = (over: Partial<ThreadSnapshot>): ThreadSnapshot => ({
  ...{ id: 't', cwd: '/repo', createdAt: '', updatedAt: '', turns: [turn('a')] },
  ...{ removedTurns: [turn('b')], rewound },
  ...over,
});

describe('a rewind', () => {
  it('can be undone until the thread goes on', () => {
    expect(undoableRewind(thread({}))).toBe(rewound);
    expect(undoableRewind(thread({ turns: [turn('a'), turn('next')] }))).toBeUndefined();
    expect(undoableRewind(thread({ turns: [] }))).toBeUndefined();
    const toTheStart = { ...rewound, after: null };
    expect(undoableRewind(thread({ turns: [], rewound: toTheStart }))).toBe(toTheStart);
    expect(undoableRewind(thread({ rewound: undefined }))).toBeUndefined();
    expect(undoableRewind(thread({ turns: [], rewound: undefined }))).toBeUndefined();
  });

  it('leaves its turns to be counted', () => {
    expect(allTurns(thread({})).map(({ id }) => id)).toEqual(['a', 'b']);
    expect(allTurns(thread({ removedTurns: undefined }))).toHaveLength(1);
  });

  it('stays with its thread: a fork starts without one', async () => {
    const store = new MemoryThreadStore();
    await store.save(thread({}));
    const fork = await new ProtocolRuntime({ store }).forkThread('t');
    expect(fork.turns).toHaveLength(1);
    expect(fork).not.toHaveProperty('rewound');
    expect(fork).not.toHaveProperty('removedTurns');
  });

  it('is advertised only if it is served', () => {
    const store = new MemoryThreadStore();
    const offered = (rewind?: boolean) =>
      new ProtocolRuntime({ store, rewind }).initialize().capabilities.rewind;
    expect([offered(), offered(false), offered(true)]).toEqual([undefined, undefined, true]);
  });
});
