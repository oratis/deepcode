// Take old tool output out of what the model gets, without asking a model.
//
// Most of a long conversation is output of tools that was read once: files,
// search results, pages. Leaving it out keeps every message and every decision
// as it was, which a summary does not, and costs nothing. So this comes first
// when the context runs full, and a summary only if it does not help enough.

import type { ContentBlock, StoredMessage, ToolResultBlock } from '../types.js';
import { estimateTokens } from './index.js';

/**
 * Old results that were cut. It says which by position, like a compaction, and
 * by the limit used, so that it means the same in a later version of DeepCode.
 */
export interface Pruning {
  /** Messages at the end that were left alone, as the conversation was then. */
  keepLast: number;
  /** Results up to this many characters stayed whole. */
  maxChars: number;
}

/** Messages at the end that the model is working with. */
const KEEP_LAST = 10;
/** What was cut is shorter than this, so it is never cut twice. */
const MAX_CHARS = 800;
/** What stays: the beginning says what it is, the end how it went. */
const HEAD_CHARS = 300;
const TAIL_CHARS = 200;

/** What is an answer or an instruction, not something to look up again. */
const KEEP_WHOLE = new Set([
  'AskUserQuestion',
  'ExitPlanMode',
  'Skill',
  'Task',
  'TaskOutput',
  'TodoWrite',
]);

/** Repeat a pruning on a conversation that still has all of its output. */
export function applyPruning(
  history: StoredMessage[],
  { keepLast, maxChars }: Pruning,
): StoredMessage[] {
  const names = new Map<string, string>();
  return history.map((message, index) => {
    for (const block of message.content)
      if (block.type === 'tool_use') names.set(block.id, block.name);
    if (index >= history.length - keepLast) return message;
    const cut = (block: ContentBlock): ContentBlock =>
      block.type === 'tool_result' && !KEEP_WHOLE.has(names.get(block.tool_use_id) ?? '')
        ? shorten(block, maxChars)
        : block;
    const content = message.content.map(cut);
    return content.some((block, i) => block !== message.content[i])
      ? { ...message, content }
      : message;
  });
}

function shorten(block: ToolResultBlock, maxChars: number): ToolResultBlock {
  const { content } = block;
  // A failure is short as a rule, and the reason for what was done next.
  if (block.is_error || content.length <= maxChars) return block;
  const removed = content.length - HEAD_CHARS - TAIL_CHARS;
  return {
    ...block,
    content:
      content.slice(0, HEAD_CHARS) +
      `\n… [${removed.toLocaleString('en-US')} characters of this old result were removed to save context. Look again if you need them.] …\n` +
      content.slice(-TAIL_CHARS),
  };
}

/** Cut old results. Undefined if that would not save `enough` tokens. */
export function prune(
  history: StoredMessage[],
  enough: number,
): { history: StoredMessage[]; pruning: Pruning; saved: number } | undefined {
  const pruning = { keepLast: KEEP_LAST, maxChars: MAX_CHARS };
  const pruned = applyPruning(history, pruning);
  const saved = estimateTokens(history) - estimateTokens(pruned);
  return saved > 0 && saved >= enough ? { history: pruned, pruning, saved } : undefined;
}
