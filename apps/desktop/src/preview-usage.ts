// Usage for the layout preview: a few days, two folders, a model without a price.

import type { UsageRow, UsageSummaryResult } from '@deepcode/protocol';

const daysAgo = (days: number): string => {
  const at = new Date();
  at.setDate(at.getDate() - days);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
};
const row = (days: number, cwd: string, model: string, over: Partial<UsageRow>): UsageRow => ({
  day: daysAgo(days),
  cwd,
  model,
  turns: 4,
  inputTokens: 420_000,
  cacheReadTokens: 336_000,
  outputTokens: 18_000,
  reasoningTokens: 0,
  costYuan: 0.16,
  ...over,
});

const GAME = '/Users/oratis/Projects/DeepCode/test';
const API = '/Users/oratis/Projects/billing-api';

export const PREVIEW_USAGE: UsageSummaryResult = {
  rows: [
    row(0, GAME, 'deepseek-chat', {}),
    row(0, API, 'deepseek-v4-pro', { turns: 2, reasoningTokens: 9_000, costYuan: 0.67 }),
    row(3, API, 'glm-4.7', { turns: 1, costYuan: null }),
    row(12, GAME, 'deepseek-chat', { turns: 11, inputTokens: 1_900_000, costYuan: 1.71 }),
    row(48, GAME, 'deepseek-chat', { turns: 30, inputTokens: 5_200_000, costYuan: 5.2 }),
  ],
  unrecordedTurns: 17,
};
