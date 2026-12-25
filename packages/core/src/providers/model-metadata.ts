import { modelInfo } from './catalog.js';
import type { DeepSeekModel } from '../types.js';

// Keep model metadata in a dependency-free module. Renderer surfaces may use
// these values without pulling the provider implementation or OpenAI SDK into
// their production bundle.
export const DEEPSEEK_MODELS: Record<DeepSeekModel, { ctx: number; maxOutput: number }> = {
  'deepseek-chat': { ctx: 128_000, maxOutput: 8_192 },
  'deepseek-flash': { ctx: 128_000, maxOutput: 393_216 },
  'deepseek-v4-pro': { ctx: 128_000, maxOutput: 393_216 },
  'deepseek-reasoner': { ctx: 128_000, maxOutput: 65_536 },
  'deepseek-v4-flash': { ctx: 128_000, maxOutput: 393_216 },
};

/** Fallback context window for an unrecognized model id. */
export const DEFAULT_CONTEXT_WINDOW = 32_000;

/** Context-window size for a model, with a safe fallback for custom ids. */
export function contextWindowFor(model: string): number {
  return modelInfo(model)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}
