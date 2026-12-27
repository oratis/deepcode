// A conversation from the store, as the messages the panel draws while one runs.

import type { CompletedItem, ThreadSnapshot } from '@deepcode/protocol';
import { assistantText, bounded, findingText, toolKey, toolSummary } from './chat-text.js';
import type { ChatPanelMessage } from './chat-panel.js';

/** More would only be scrolled past, and all of it stays in memory. */
export const TURNS_SHOWN = 50;

export function transcriptOf(thread: ThreadSnapshot): ChatPanelMessage[] {
  const turns = thread.turns.slice(-TURNS_SHOWN);
  const messages: ChatPanelMessage[] = [{ kind: 'thread', id: thread.id }];
  const say = (id: string, role: 'user' | 'assistant' | 'notice' | 'error', text: string): void =>
    void (text && messages.push({ kind: 'message', id, role, text }));

  const left = thread.turns.length - turns.length;
  if (left) say(`${thread.id}:earlier`, 'notice', `${left} earlier turns are not shown here.`);
  for (const { id: turnId, status, items } of turns) {
    const open = new Set<string>();
    for (const { id, type, payload } of items) {
      if (type === 'user_message') {
        // An agent wrote it, not the user.
        if (payload.from) say(`${id}:from`, 'notice', 'Written by the agent of another session:');
        say(id, 'user', String(payload.text ?? ''));
      } else if (type === 'assistant_message') {
        say(id, 'assistant', assistantText(payload));
        for (const block of blocks(payload)) {
          if (block.type !== 'tool_use') continue;
          const key = toolKey(turnId, String(block.id));
          open.add(key);
          const input = (block.input ?? {}) as Record<string, unknown>;
          messages.push({
            ...{ kind: 'tool', id: key, name: String(block.name), summary: toolSummary(input) },
            ...{ input: bounded(JSON.stringify(input, null, 2)), status: 'running' },
          });
        }
      } else if (type === 'tool_result') {
        for (const block of blocks(payload)) {
          const key = toolKey(turnId, String(block.tool_use_id));
          open.delete(key);
          messages.push({
            ...{ kind: 'tool', id: key, output: bounded(String(block.content ?? '')) },
            status: block.is_error === true ? 'failed' : 'completed',
          });
        }
      } else if (type === 'error')
        say(id, payload.severity === 'warning' ? 'notice' : 'error', String(payload.message ?? ''));
      else if (type === 'review_finding') say(id, 'notice', findingText(payload));
      else if (type === 'compaction')
        say(id, 'notice', 'The model got a summary in place of what is above.');
    }
    for (const id of open)
      messages.push({
        ...{ kind: 'tool', id, status: 'unsettled' },
        output: 'No tool result is on record. Check the workspace before retrying.',
      });
    if (status === 'interrupted') say(`${turnId}:end`, 'notice', 'Turn interrupted');
    if (status === 'in_progress')
      say(
        `${turnId}:end`,
        'notice',
        'This turn has not ended. If it runs in another client, it shows there.',
      );
  }
  return messages;
}

type Block = Record<string, unknown>;

function blocks(payload: CompletedItem['payload']): Block[] {
  const { content } = (payload.message ?? {}) as { content?: unknown };
  return Array.isArray(content) ? (content as Block[]) : [];
}
