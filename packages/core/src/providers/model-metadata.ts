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
