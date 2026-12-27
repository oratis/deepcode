// What a conversation used, and what that costs by DeepSeek's list prices.

import { t } from './i18n.js';
import { estimateCost } from '@deepcode/core/dist/providers/pricing.js';
import type { ModelUsage, TurnSnapshot } from '@deepcode/protocol';

export interface Spend extends Omit<ModelUsage, 'model'> {
  /** Null once a model without a known price was asked. */
  costYuan: number | null;
  /** Turns that left no record, such as those of earlier versions. */
  unrecordedTurns: number;
}

export const NO_SPEND: Spend = {
  inputTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costYuan: 0,
  unrecordedTurns: 0,
};

export function addUsage(spent: Spend, usage: ModelUsage, at: Date): Spend {
  const cost = estimateCost(usage, usage.model, at);
  return {
    ...spent,
    inputTokens: spent.inputTokens + usage.inputTokens,
    cacheReadTokens: spent.cacheReadTokens + usage.cacheReadTokens,
    outputTokens: spent.outputTokens + usage.outputTokens,
    reasoningTokens: spent.reasoningTokens + usage.reasoningTokens,
    costYuan: spent.costYuan === null || !cost.available ? null : spent.costYuan + cost.totalYuan,
  };
}

/** What a thread's own turns used. Those a fork took over were spent by its original. */
export function spentBy(
  threadId: string,
  turns: ReadonlyArray<Omit<TurnSnapshot, 'items'>>,
): Spend {
  let spent = NO_SPEND;
  for (const turn of turns) {
    if (turn.threadId !== threadId || turn.status === 'in_progress') continue;
    if (!turn.usage) spent = { ...spent, unrecordedTurns: spent.unrecordedTurns + 1 };
    for (const usage of turn.usage?.models ?? [])
      spent = addUsage(spent, usage, new Date(turn.startedAt));
  }
  return spent;
}

export function yuan(cost: number): string {
  return `¥ ${cost.toFixed(cost > 0 && cost < 0.1 ? 4 : 2)}`;
}

/** The cost in a few words, saying when it is not all of it. */
export function costText({ costYuan, unrecordedTurns }: Spend): string {
  if (costYuan === null) return t('Cost unknown');
  if (unrecordedTurns === 0) return yuan(costYuan);
  return costYuan === 0 ? t('Cost not recorded') : `≥ ${yuan(costYuan)}`;
}

export function cachedShare({ inputTokens, cacheReadTokens }: Omit<ModelUsage, 'model'>): number {
  return inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : 0;
}
