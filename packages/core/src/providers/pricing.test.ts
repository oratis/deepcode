import { describe, expect, it } from 'vitest';
import { estimateCost, isPeakTime } from './pricing.js';
import type { ProviderUsage } from './types.js';

function usage(p: Partial<ProviderUsage>): ProviderUsage {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, ...p };
}
const M = 1_000_000;

describe('estimateCost', () => {
  it('prices input, cached input and output', () => {
    // 1M input of which 800k are cache hits: 200k at ¥1 and 800k at ¥0.02.
    const c = estimateCost(
      usage({ inputTokens: M, cacheReadTokens: 800_000, outputTokens: M }),
      'deepseek-flash',
      'off-peak',
    );
    expect(c.available).toBe(true);
    expect(c.cacheMissYuan).toBeCloseTo(0.2, 6);
    expect(c.cacheHitYuan).toBeCloseTo(0.016, 6);
    expect(c.outputYuan).toBeCloseTo(4, 6);
    expect(c.totalYuan).toBeCloseTo(4.216, 6);
    expect(c.cacheHitRate).toBeCloseTo(0.8, 6);
    expect(c.cacheSavingsYuan).toBeCloseTo(0.784, 6);
  });

  it('does not charge for thinking twice', () => {
    const c = estimateCost(
      usage({ outputTokens: M, reasoningTokens: 900_000 }),
      'deepseek-v4-pro',
      'off-peak',
    );
    expect(c.totalYuan).toBeCloseTo(13.5, 6);
  });

  it('doubles everything at peak times', () => {
    const all = usage({ inputTokens: M, cacheReadTokens: 1000, outputTokens: M });
    const off = estimateCost(all, 'deepseek-v4-pro', new Date('2026-12-25T00:59:59Z'));
    const peak = estimateCost(all, 'deepseek-v4-pro', new Date('2026-12-25T01:00:00Z'));
    expect(peak.totalYuan).toBeCloseTo(off.totalYuan * 2, 9);
    expect(peak.cacheSavingsYuan).toBeCloseTo(off.cacheSavingsYuan * 2, 9);
    expect(off).toEqual(estimateCost(all, 'deepseek-v4-pro', 'off-peak'));
  });

  it.each(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash'])(
    'prices %s as what it is sent as',
    (name) => {
      const some = usage({ inputTokens: 5000, cacheReadTokens: 100, outputTokens: 700 });
      expect(estimateCost(some, name, 'peak')).toEqual(
        estimateCost(some, 'deepseek-flash', 'peak'),
      );
    },
  );

  it.each(['mystery-model', 'constructor'])('has no price for %s', (model) => {
    const c = estimateCost(usage({ inputTokens: 100, cacheReadTokens: 999 }), model);
    expect(c).toMatchObject({ available: false, totalYuan: 0 });
    expect(c.cacheHitRate).toBe(1); // hits clamped to ≤ input
  });

  it('is zero for an empty session', () => {
    expect(estimateCost(usage({}), 'deepseek-chat')).toMatchObject({
      totalYuan: 0,
      cacheHitRate: 0,
    });
  });
});

describe('isPeakTime', () => {
  it.each([
    ['2026-12-25T01:00:00Z', true], // Friday, 9:00 in Beijing
    ['2026-12-25T03:59:59Z', true],
    ['2026-12-25T04:00:00Z', false], // 12:00
    ['2026-12-25T06:00:00Z', true], // 14:00
    ['2026-12-25T10:00:00Z', false], // 18:00
    ['2026-12-26T02:00:00Z', false], // Saturday
    ['2026-12-27T07:00:00Z', false], // Sunday
  ])('%s: %s', (at, peak) => expect(isPeakTime(new Date(at))).toBe(peak));
});
