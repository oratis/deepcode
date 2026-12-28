import { describe, expect, it } from 'vitest';
import { limitErrors, TokenBudget } from './budget.js';
import { validateSettingsShallow } from './config/validation.js';
import type { Provider } from './providers/types.js';
import { RuntimeHost } from './runtime/host.js';
import { ToolRegistry } from './tools/registry.js';

describe('TokenBudget', () => {
  it('counts what is sent and received, and is used up at the limit', () => {
    const budget = new TokenBudget(100);
    budget.spend({ inputTokens: 60, outputTokens: 39 });
    expect(budget.exhausted).toBe(false);
    budget.spend({ inputTokens: 0, outputTokens: 1 });
    expect(budget.exhausted).toBe(true);
  });

  it('never ends without a limit', () => {
    const budget = new TokenBudget();
    budget.spend({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 });
    expect(budget.exhausted).toBe(false);
  });
});

describe('limits that make no sense', () => {
  it.each([0, -1, 1.5, '1000000', '1M', null, Number.NaN])(
    'are refused rather than taken for none: %j',
    (tokenBudget) => {
      const limits = { tokenBudget } as never;
      expect(limitErrors(limits)).toEqual(['limits.tokenBudget must be a whole number above 0']);
      expect(validateSettingsShallow({ limits })).toHaveLength(1);
      expect(
        () => new RuntimeHost({ provider: {} as Provider, tools: new ToolRegistry(), limits }),
      ).toThrow('Settings: limits.tokenBudget must be');
    },
  );

  it('do not include the ones that do', () => {
    expect(limitErrors(undefined)).toEqual([]);
    expect(limitErrors({ tokenBudget: 1, backgroundTasks: 8 })).toEqual([]);
    expect(limitErrors([])).toEqual(['limits must be an object']);
    expect(limitErrors({ backgroundTasks: 0 })).toHaveLength(1);
  });
});
