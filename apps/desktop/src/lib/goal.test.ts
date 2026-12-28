import { describe, expect, it } from 'vitest';

import { canAdd, draftOf, mostYuan, sameSpec, specFrom, tokensFrom, wantsUser } from './goal.js';

const spec = { objective: 'A login', criteria: ['Tests pass', 'No new package'] };

describe('the spec while it is written', () => {
  it('comes out as it went in, and without what is empty', () => {
    expect(specFrom(draftOf(spec))).toEqual(spec);
    const bounds = 'The page keeps its look';
    expect(specFrom(draftOf({ ...spec, bounds }))).toEqual({ ...spec, bounds });
    expect(
      specFrom({ objective: ' A login ', criteria: [' ', 'Tests pass ', ''], bounds: ' ' }),
    ).toEqual({ objective: 'A login', criteria: ['Tests pass'] });
  });

  it('is none before it has an objective and a point', () => {
    expect(draftOf()).toEqual({ objective: '', criteria: [''], bounds: '' });
    expect(specFrom(draftOf())).toBeNull();
    expect(specFrom({ ...draftOf(spec), criteria: [' '] })).toBeNull();
    expect(specFrom({ ...draftOf(spec), objective: ' ' })).toBeNull();
  });

  it('has room for twelve points', () => {
    const criteria = Array.from({ length: 12 }, (_, at) => String(at));
    expect(canAdd({ ...draftOf(spec), criteria })).toBe(false);
    expect(canAdd({ ...draftOf(spec), criteria: criteria.slice(1) })).toBe(true);
  });

  it('is compared by what it says', () => {
    expect(sameSpec(spec, { ...spec, bounds: undefined })).toBe(true);
    expect(sameSpec(spec, { ...spec, criteria: [...spec.criteria].reverse() })).toBe(false);
    expect(sameSpec(undefined, spec)).toBe(false);
  });
});

describe('the budget', () => {
  it('is a whole number above 0', () => {
    expect(['2000000', ' 5 '].map(tokensFrom)).toEqual([2_000_000, 5]);
    for (const text of ['', '0', '-1', '1.5', '1e6', '2,000', 'much', '9'.repeat(16)])
      expect(tokensFrom(text), text).toBeNull();
  });

  it('is priced as if all of it were written at peak time', () => {
    expect(mostYuan(1_000_000, 'deepseek-flash')).toBe(8);
    expect(mostYuan(1_000_000, 'a-local-model')).toBeNull();
  });
});

describe('whether the user has something to decide', () => {
  const goal = { threadId: 'A', revision: 1, turns: 1, used: 1, budget: 1 };
  it('is so when it ended without them', () => {
    expect(wantsUser({ ...goal, state: 'blocked' })).toBe(true);
    expect(wantsUser({ ...goal, state: 'reported' })).toBe(true);
    expect(wantsUser({ ...goal, state: 'stopped', stopped: { by: 'budget' } })).toBe(true);
    expect(wantsUser({ ...goal, state: 'stopped', stopped: { by: 'user' } })).toBe(false);
    for (const state of ['draft', 'running', 'reached'] as const)
      expect(wantsUser({ ...goal, state })).toBe(false);
  });
});
