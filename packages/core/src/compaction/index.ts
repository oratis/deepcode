// Context compaction — fold middle of conversation into a summary when token
// usage approaches the model's context limit.
// Spec: docs/DEVELOPMENT_PLAN.md §3.7
// Milestone: M3c

import type { Provider, ProviderRunOpts } from '../providers/types.js';
import type { ContentBlock, StoredMessage, TextBlock } from '../types.js';

export interface CompactionOpts {
  /** Provider to use for the summarization call. */
  provider: Provider;
  signal?: AbortSignal;
  payments?: ProviderRunOpts['payments'];
  /** Model to use for summarization (defaults to the active provider model). */
  summarizerModel?: string;
  /** Keep the first N user/assistant pairs verbatim (system context anchor). */
  keepFirstPairs?: number;
  /** Keep the last N messages verbatim (active conversation tail). */
  keepLastMessages?: number;
  /** Optional limit on summary token budget. */
  summaryMaxTokens?: number;
}

export interface CompactionResult {
  /** New history: keep-first + summary message + keep-last. */
  history: StoredMessage[];
  /** Number of messages removed from the middle. */
  messagesRemoved: number;
  /** Token usage from the summarizer call. */
  usage: { inputTokens: number; outputTokens: number };
  /** Synthetic summary text (also embedded in the new history). */
  summaryText: string;
  /** What to apply to the same messages elsewhere. Absent when nothing was removed. */
  compaction?: Compaction;
}

/** The middle of a conversation, replaced by a summary of it. */
export interface Compaction {
  summary: StoredMessage;
  /** Messages kept before and after it, as the conversation was at that point. */
  keepFirst: number;
  keepLast: number;
}

/** Repeat a compaction on a conversation that still has all its messages. */
export function applyCompaction(history: StoredMessage[], compaction: Compaction): StoredMessage[] {
  const { summary, keepFirst, keepLast } = compaction;
  if (keepFirst + keepLast >= history.length) return history;
  return [...history.slice(0, keepFirst), summary, ...history.slice(history.length - keepLast)];
}

const DEFAULT_KEEP_FIRST = 1; // first user message
const DEFAULT_KEEP_LAST = 6; // last 3 turns
const DEFAULT_SUMMARY_TOKENS = 1500;
const SUMMARY_MARK = '[Conversation compacted — ';

/**
 * Compact a long history. Strategy:
 *   keep first N messages (anchor: the original task)
 *   + 1 synthetic "Conversation summary" assistant message
 *   + keep last M messages (active state)
 *
 * Returns the new history. Caller is responsible for replacing the session's
 * in-memory history with this result.
 */
export async function compact(
  history: StoredMessage[],
  opts: CompactionOpts,
): Promise<CompactionResult> {
  opts.signal?.throwIfAborted();
  const keepFirst = opts.keepFirstPairs ?? DEFAULT_KEEP_FIRST;
  let keepLast = opts.keepLastMessages ?? DEFAULT_KEEP_LAST;
  // A tool result without the call it answers is refused by the provider.
  while (
    keepFirst + keepLast < history.length &&
    history[history.length - keepLast]?.content.some((block) => block.type === 'tool_result')
  )
    keepLast++;
  if (history.length <= keepFirst + keepLast + 1) {
    return {
      history: [...history],
      messagesRemoved: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      summaryText: '',
    };
  }

  const middle = history.slice(keepFirst, history.length - keepLast);

  const summaryPrompt = buildSummaryPrompt(middle);

  opts.signal?.throwIfAborted();
  const result = await opts.provider.runTurn({
    signal: opts.signal,
    payments: opts.payments,
    model: opts.summarizerModel ?? opts.provider.defaultModel ?? 'deepseek-chat',
    systemPrompt:
      'You compress long agent conversations. Output a TERSE summary preserving: ' +
      '(1) what files were read/modified and key contents; ' +
      '(2) what bugs/insights were discovered; ' +
      '(3) what was decided. Drop verbose tool output. Use bullet points. No preamble.',
    tools: [],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: summaryPrompt }],
      },
    ],
    maxTokens: opts.summaryMaxTokens ?? DEFAULT_SUMMARY_TOKENS,
    temperature: 0.2,
    reasoning: 'none',
  });

  opts.signal?.throwIfAborted();
  if (result.stopReason !== 'end_turn' && result.stopReason !== 'stop_sequence') {
    throw new Error(`Compaction did not finish: ${result.stopReason}`);
  }
  const summaryText = result.content
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (!summaryText) throw new Error('Compaction did not return a summary');

  const summaryMsg: StoredMessage = {
    role: 'assistant',
    content: [
      {
        type: 'text',
        text: `${SUMMARY_MARK}${middle.length} messages summarized below]\n\n${summaryText}`,
      },
    ],
    timestamp: new Date().toISOString(),
  };

  const compaction = { summary: summaryMsg, keepFirst, keepLast };
  return {
    history: applyCompaction(history, compaction),
    compaction,
    messagesRemoved: middle.length,
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    },
    summaryText,
  };
}

function buildSummaryPrompt(middle: StoredMessage[]): string {
  const lines: string[] = ['Summarize this conversation segment:'];
  lines.push('');
  for (const msg of middle) {
    const role = msg.role === 'user' ? 'USER' : 'ASSISTANT';
    for (const block of msg.content) {
      const flat = renderBlockBrief(block);
      if (flat) lines.push(`${role}: ${flat}`);
    }
  }
  return lines.join('\n');
}

function renderBlockBrief(block: ContentBlock): string {
  // An earlier summary is all that is left of what it covers, so it stays whole.
  if (block.type === 'text')
    return block.text.startsWith(SUMMARY_MARK) ? block.text : block.text.slice(0, 500);
  if (block.type === 'thinking') return ''; // skip thinking — internal
  if (block.type === 'tool_use')
    return `[tool: ${block.name} ${truncate(JSON.stringify(block.input), 200)}]`;
  if (block.type === 'tool_result')
    return `[tool result${block.is_error ? ' (error)' : ''}: ${truncate(block.content, 300)}]`;
  return '';
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * Roughly how many tokens these messages take, for when no request has been made
 * with them yet. DeepSeek counts about 0.3 per English and 0.6 per Chinese character.
 */
export function estimateTokens(messages: StoredMessage[]): number {
  let tokens = 0;
  for (const { content } of messages) {
    const text = JSON.stringify(content);
    const wide = text.match(/[\u2e80-\uffff]/g)?.length ?? 0;
    tokens += wide * 0.6 + (text.length - wide) * 0.3;
  }
  return Math.ceil(tokens);
}

/**
 * Decide whether compaction is needed based on token usage.
 * Trigger at 80% of context window by default; configurable via threshold.
 */
export function shouldCompact(usage: {
  inputTokens: number;
  outputTokens: number;
  contextWindow: number;
  threshold?: number;
}): boolean {
  const used = usage.inputTokens + usage.outputTokens;
  const ratio = used / usage.contextWindow;
  return ratio >= (usage.threshold ?? 0.8);
}
