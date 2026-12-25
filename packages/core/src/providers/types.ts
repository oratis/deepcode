// Provider interface — DeepSeek today, extensible to other OpenAI-compatible providers.
// Spec: docs/DEVELOPMENT_PLAN.md §3.1

import type { ModelPayments } from '../payments/port.js';
import type { ContentBlock, StoredMessage, ToolDefinition } from '../types.js';

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
}

export interface ProviderResult {
  content: ContentBlock[];
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'error';
  usage: ProviderUsage;
}

export interface ProviderStreamHandlers {
  onTextDelta?: (text: string) => void;
  onThinkingDelta?: (text: string) => void;
}

/** How long a model thinks before it answers. */
export type Reasoning = 'none' | 'low' | 'high' | 'max';

export interface ProviderRunOpts {
  model: string;
  systemPrompt: string;
  tools: ToolDefinition[];
  messages: StoredMessage[];
  maxTokens?: number;
  temperature?: number;
  /** For a model that thinks. Absent: as long as it does by itself. */
  reasoning?: Reasoning;
  handlers?: ProviderStreamHandlers;
  signal?: AbortSignal;
  /** Present when a gateway that answers HTTP 402 may be paid for this request. */
  payments?: ModelPayments;
}

export interface Provider {
  readonly name: string;
  readonly defaultModel?: string;
  runTurn(opts: ProviderRunOpts): Promise<ProviderResult>;
}
