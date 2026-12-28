import { describe, expect, it } from 'vitest';

import { goalTurn, reachedLimit } from './goals.js';
import type { CompletedItem, CompletedItemType, TurnSnapshot } from './types.js';

const item = (type: CompletedItemType, payload: Record<string, unknown>): CompletedItem => ({
  ...{ id: type, type, completedAt: '', payload },
});
const goal = { turn: 2, objective: 'A login' };

describe('a turn of a goal', () => {
  it('says so in its input', () => {
    expect(goalTurn({ text: 'Go on', goal: { ...goal, note: 'Use SQLite', other: 1 } })).toEqual({
      ...goal,
      note: 'Use SQLite',
    });
    expect(goalTurn({ goal: { ...goal, note: 5 } })).toEqual(goal);
    for (const other of [undefined, {}, { goal: null }, { goal: 'x' }, { goal: { turn: 1 } }])
      expect(goalTurn(other)).toBeUndefined();
    expect(goalTurn({ goal: { ...goal, turn: 1.5 } })).toBeUndefined();
  });

  it('is cut by the limits of one turn, and by nothing else', () => {
    const turn = (status: TurnSnapshot['status'], code: unknown, input = { goal } as object) => ({
      status,
      items: [item('user_message', { ...input }), item('error', { code })],
    });
    expect(reachedLimit(turn('failed', 'max_turns'))).toBe(true);
    expect(reachedLimit(turn('failed', 'budget'))).toBe(true);
    expect(reachedLimit(turn('failed', 'no_key'))).toBe(false);
    expect(reachedLimit(turn('failed', undefined))).toBe(false);
    expect(reachedLimit(turn('interrupted', 'max_turns'))).toBe(false);
    // What the user began themself has failed.
    expect(reachedLimit(turn('failed', 'max_turns', { text: 'x' }))).toBe(false);
  });
});
