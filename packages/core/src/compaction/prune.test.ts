import { describe, expect, it } from 'vitest';

import type { StoredMessage } from '../types.js';
import { applyPruning, prune } from './prune.js';

const LONG = `start ${'x'.repeat(5_000)} end`;

/** A call and its result, as two messages. */
const call = (id: string, name: string, content: string, is_error?: boolean): StoredMessage[] => [
  { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { path: id } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
];
const say = (text: string): StoredMessage => ({ role: 'user', content: [{ type: 'text', text }] });
const result = (history: StoredMessage[], id: string): string => {
  for (const { content } of history)
    for (const block of content)
      if (block.type === 'tool_result' && block.tool_use_id === id) return block.content;
  throw new Error(`no result ${id}`);
};

const history = [
  say(LONG),
  ...call('old', 'Read', LONG),
  ...call('short', 'Read', 'short'),
  ...call('failed', 'Bash', LONG, true),
  ...call('answer', 'AskUserQuestion', LONG),
  ...call('page', 'mcp__browser__snapshot', LONG),
  ...Array.from({ length: 5 }, (_, i) => call(`new${i}`, 'Read', LONG)).flat(),
];

describe('pruning', () => {
  const pruned = prune(history, 1)!;

  it('cuts old output, and says so', () => {
    for (const id of ['old', 'page']) {
      const left = result(pruned.history, id);
      expect(left.length).toBeLessThan(700);
      expect(left).toMatch(/^start x+\n… \[.* characters .* removed .*\] …\nx+ end$/s);
    }
    expect(pruned.saved).toBeGreaterThan(2_000);
  });

  it('leaves alone what was said, answered or went wrong, and what is recent', () => {
    for (const id of ['short', 'failed', 'answer', 'new0', 'new4'])
      expect(result(pruned.history, id)).toBe(result(history, id));
    expect(pruned.history[0]).toBe(history[0]);
    expect(pruned.history).toHaveLength(history.length);
  });

  it('does not change the conversation it is given', () => {
    expect(result(history, 'old')).toBe(LONG);
  });

  it('means the same when it is repeated later, or on its own result', () => {
    expect(applyPruning(history, pruned.pruning)).toEqual(pruned.history);
    expect(applyPruning(pruned.history, pruned.pruning)).toEqual(pruned.history);
  });

  it('is not done if it would not help enough', () => {
    expect(prune(history, pruned.saved)).toBeDefined();
    expect(prune(history, pruned.saved + 1)).toBeUndefined();
    expect(prune(pruned.history, 0)).toBeUndefined();
  });
});
