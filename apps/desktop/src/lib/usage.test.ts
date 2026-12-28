import type { ModelUsage, TurnSnapshot, UsageRow } from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';
import { addUsage, cachedShare, costText, NO_SPEND, spentBy } from './spend.js';
import { lastDays, totalOf, totalsBy } from './usage.js';

const usage = (over: Partial<ModelUsage> = {}): ModelUsage => ({
  model: 'deepseek-chat',
  inputTokens: 1_000_000,
  cacheReadTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  ...over,
});
const turn = (id: string, over: Partial<TurnSnapshot>): TurnSnapshot =>
  ({
    id,
    threadId: 'A',
    status: 'completed',
    startedAt: '2026-12-25T15:00:00.000Z',
    ...over,
  }) as TurnSnapshot;

describe('what a conversation spent', () => {
  it('adds up its turns, each at the price of when it ran', () => {
    const models = [usage(), usage({ inputTokens: 0, outputTokens: 500, reasoningTokens: 200 })];
    const at = '2026-12-25T15:00:00.000Z';
    const spent = spentBy('A', [
      turn('1', { usage: { models, contextTokens: 1 } }),
      turn('2', { usage: { models: [usage()], contextTokens: 1 } }),
    ]);
    const byHand = [...models, usage()].reduce(
      (sum, one) => addUsage(sum, one, new Date(at)),
      NO_SPEND,
    );
    expect(spent).toEqual(byHand);
    expect(spent).toMatchObject({ inputTokens: 2_000_000, outputTokens: 500 });
    expect(spent.costYuan).toBeGreaterThan(0);
  });

  it('leaves out what the original of a fork spent, and the turn that runs', () => {
    const paid = { usage: { models: [usage()], contextTokens: 1 } };
    expect(
      spentBy('A', [
        turn('1', { ...paid, threadId: 'original' }),
        turn('2', { ...paid, status: 'in_progress' }),
      ]),
    ).toEqual(NO_SPEND);
  });

  it('says when the cost is not all of it', () => {
    const known = { usage: { models: [usage()], contextTokens: 1 } };
    const unpriced = { usage: { models: [usage({ model: 'made-up' })], contextTokens: 1 } };
    const text = (...turns: Array<Partial<TurnSnapshot>>): string =>
      costText(
        spentBy(
          'A',
          turns.map((over, at) => turn(String(at), over)),
        ),
      );
    expect(text()).toBe('¥ 0.00');
    expect(text(known)).toMatch(/^¥ \d+\.\d\d$/);
    expect(text(known, {})).toMatch(/^≥ ¥ /);
    expect(text({})).toBe('Cost not recorded');
    expect(text(known, unpriced)).toBe('Cost unknown');
  });

  it('knows the share that came from the cache', () => {
    expect(cachedShare(usage({ cacheReadTokens: 250_000 }))).toBe(0.25);
    expect(cachedShare(NO_SPEND)).toBe(0);
  });
});

const row = (day: string, over: Partial<UsageRow> = {}): UsageRow => ({
  day,
  cwd: '/repo',
  model: 'deepseek-chat',
  turns: 1,
  inputTokens: 100,
  cacheReadTokens: 50,
  outputTokens: 10,
  reasoningTokens: 5,
  costYuan: 1,
  ...over,
});

describe('the usage page', () => {
  it('takes today as one of the days, across a new year', () => {
    const rows = ['2026-12-26', '2026-12-27', '2027-01-02'].map((day) => row(day));
    expect(lastDays(rows, 7, new Date(2027, 0, 2, 23, 59)).map(({ day }) => day)).toEqual([
      '2026-12-27',
      '2027-01-02',
    ]);
  });

  it('adds up, naming the models it has no price for once', () => {
    const free = { model: 'glm-4.7', costYuan: null };
    expect(totalOf([row('d'), row('d', free), row('e', free)])).toEqual({
      turns: 3,
      inputTokens: 300,
      cacheReadTokens: 150,
      outputTokens: 30,
      reasoningTokens: 15,
      costYuan: 1,
      unpriced: ['glm-4.7'],
    });
  });

  it('lists days newest first, and models dearest first', () => {
    const rows = [
      row('2026-12-01', { model: 'cheap' }),
      row('2026-12-03', { model: 'dear', costYuan: 5 }),
      row('2026-12-02', { model: 'cheap' }),
    ];
    expect(totalsBy(rows, 'day').map(([name]) => name)).toEqual([
      '2026-12-03',
      '2026-12-02',
      '2026-12-01',
    ]);
    expect(totalsBy(rows, 'model').map(([name, { turns }]) => [name, turns])).toEqual([
      ['dear', 1],
      ['cheap', 2],
    ]);
  });
});
