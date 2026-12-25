// What a request to DeepSeek costs, estimated in CNY.
// Prices per 1M tokens, from https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// (read 2026-12-25). They double at peak times:
//
//   model              cached input   other input   output
//   Flash              ¥0.02          ¥1            ¥4
//   V4 Pro             ¥0.15          ¥4.5          ¥13.5
//
// Thinking is part of the output, and `prompt_tokens` (→ inputTokens) includes
// the cached ones (→ cacheReadTokens).

import type { ProviderUsage } from './types.js';

interface ModelPricing {
  cacheHitPerM: number;
  inputMissPerM: number;
  outputPerM: number;
}

const FLASH: ModelPricing = { cacheHitPerM: 0.02, inputMissPerM: 1, outputPerM: 4 };
const PRICING: Record<string, ModelPricing> = {
  'deepseek-flash': FLASH,
  'deepseek-v4-pro': { cacheHitPerM: 0.15, inputMissPerM: 4.5, outputPerM: 13.5 },
  // Names for Flash: see `deepseekModel`.
  'deepseek-chat': FLASH,
  'deepseek-reasoner': FLASH,
  'deepseek-v4-flash': FLASH,
};

export interface CostBreakdown {
  available: boolean;
  /** Cache-miss input cost (¥). */
  cacheMissYuan: number;
  /** Cache-hit input cost (¥) — the discounted prompt-cache reads. */
  cacheHitYuan: number;
  /** Thinking included. */
  outputYuan: number;
  totalYuan: number;
  /** cacheReadTokens / inputTokens, 0..1 (0 when no input). */
  cacheHitRate: number;
  /** ¥ saved vs paying the full miss price for every input token. */
  cacheSavingsYuan: number;
}

/**
 * Monday to Friday, 9–12 and 14–18 in Beijing, which are 1–4 and 6–10 UTC.
 * Public holidays in China are off-peak all day; they are not known here, so an
 * estimate for one of them is too high.
 */
export function isPeakTime(at: Date): boolean {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/**
 * Estimate the cost of `usage`, all of it at one time or at one of the two rates.
 * For a model without a known price `available` is false and the zeros must not be
 * shown as a price. Pure.
 */
export function estimateCost(
  usage: ProviderUsage,
  model: string,
  at: Date | 'peak' | 'off-peak' = new Date(),
): CostBreakdown {
  const price = Object.hasOwn(PRICING, model) ? PRICING[model]! : undefined;
  const { cacheHitPerM, inputMissPerM, outputPerM } = price ?? {
    cacheHitPerM: 0,
    inputMissPerM: 0,
    outputPerM: 0,
  };
  const peak = at === 'peak' || (at !== 'off-peak' && isPeakTime(at));
  const cost = (tokens: number, perM: number): number =>
    (tokens / 1_000_000) * perM * (peak ? 2 : 1);
  const hitTokens = Math.max(0, Math.min(usage.cacheReadTokens, usage.inputTokens));
  const missTokens = Math.max(0, usage.inputTokens - hitTokens);

  const cacheMissYuan = cost(missTokens, inputMissPerM);
  const cacheHitYuan = cost(hitTokens, cacheHitPerM);
  const outputYuan = cost(usage.outputTokens, outputPerM);

  return {
    available: price !== undefined,
    cacheMissYuan,
    cacheHitYuan,
    outputYuan,
    totalYuan: cacheMissYuan + cacheHitYuan + outputYuan,
    cacheHitRate: usage.inputTokens > 0 ? hitTokens / usage.inputTokens : 0,
    cacheSavingsYuan: cost(hitTokens, inputMissPerM - cacheHitPerM),
  };
}
