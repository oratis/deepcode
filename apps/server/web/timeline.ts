// What a session looks like on the page. Everything the page has no picture for
// still shows, as what it is: a newer server must not lose text here.

import { readResultCard, type ResultCard } from '@deepcode/core/dist/tools/presentation.js';
import {
  messageOrigin,
  type MessageOrigin,
  type ProtocolEvent,
  type ThreadSnapshot,
} from '@deepcode/protocol';

interface Result {
  content: string;
  isError?: boolean;
  /** What a tool has for people. */
  card?: ResultCard;
}

export type Entry =
  | { kind: 'assistant' | 'thinking' | 'error'; text: string }
  /** `from`: the session whose agent wrote it, if the user did not. */
  | { kind: 'user'; text: string; from?: MessageOrigin }
  | { kind: 'note'; note: 'summary' | 'pruned' }
  | {
      kind: 'tool';
      id: string;
      name: string;
      input: Record<string, unknown>;
      result?: Result;
    }
  | { kind: 'other'; label: string; value: unknown };

type Block = Record<string, unknown>;

export function fromThread(thread: ThreadSnapshot): Entry[] {
  let entries: Entry[] = [];
  for (const { items } of thread.turns)
    for (const { type, payload } of items) entries = add(entries, type, payload);
  return entries;
}

function add(entries: Entry[], type: string, payload: Record<string, unknown>): Entry[] {
  switch (type) {
    case 'user_message': {
      const { text } = payload;
      if (typeof text !== 'string' || !text) return entries;
      const from = messageOrigin(payload);
      return [...entries, { kind: 'user', text, ...(from && { from }) }];
    }
    case 'assistant_message':
    case 'tool_result': {
      const { content } = (payload.message ?? {}) as { content?: unknown };
      return Array.isArray(content)
        ? (content as Block[]).reduce(addBlock, entries)
        : [...entries, { kind: 'other', label: type, value: payload }];
    }
    case 'error':
      return [...entries, { kind: 'error', text: String(payload.message ?? '') }];
    case 'compaction':
      return [...entries, { kind: 'note', note: 'summary' }];
    case 'pruning':
      return [...entries, { kind: 'note', note: 'pruned' }];
    default:
      return [...entries, { kind: 'other', label: type, value: payload }];
  }
}

function addBlock(entries: Entry[], block: Block): Entry[] {
  switch (block.type) {
    case 'text':
      return block.text ? [...entries, { kind: 'assistant', text: String(block.text) }] : entries;
    case 'thinking':
      return entries;
    case 'tool_use':
      return [
        ...entries,
        {
          kind: 'tool',
          id: String(block.id),
          name: String(block.name),
          input: (block.input ?? {}) as Record<string, unknown>,
        },
      ];
    case 'tool_result':
      return finish(entries, String(block.tool_use_id), {
        content: text(block.content),
        isError: block.is_error === true,
        ...cardOf(block.card),
      });
    default:
      return [...entries, { kind: 'other', label: String(block.type), value: block }];
  }
}

/** What a running turn does. Its end is for the caller, who reads the thread again. */
export function apply(entries: Entry[], event: ProtocolEvent): Entry[] {
  switch (event.type) {
    case 'turn.started':
      return event.turn.items.reduce(
        (before, { type, payload }) => add(before, type, payload),
        entries,
      );
    case 'turn.steered':
      return [...entries, { kind: 'user', text: event.text }];
    case 'item.delta':
      return write(entries, 'assistant', event.delta);
    case 'reasoning.delta':
      return write(entries, 'thinking', event.delta);
    case 'tool.started':
      return [...entries, { kind: 'tool', id: event.itemId, name: event.name, input: event.input }];
    case 'tool.completed':
      return finish(entries, event.itemId, {
        ...{ content: event.result.content, isError: event.result.isError },
        ...cardOf(event.result.data?.card),
      });
    // Their text has been streamed, or shows elsewhere on the page.
    case 'item.completed':
    case 'thread.started':
    case 'turn.completed':
    case 'turn.interrupted':
    case 'turn.failed':
    case 'approval.requested':
    case 'user-input.requested':
    case 'attention.changed':
    case 'shells.changed':
    case 'mcp.changed':
    case 'thread.owner':
    case 'usage.updated':
      return entries;
    default: {
      const unknown = event as { type: string };
      return [...entries, { kind: 'other', label: unknown.type, value: unknown }];
    }
  }
}

function write(entries: Entry[], kind: 'assistant' | 'thinking', delta: string): Entry[] {
  const last = entries.at(-1);
  if (last?.kind !== kind) return [...entries, { kind, text: delta }];
  return [...entries.slice(0, -1), { kind, text: last.text + delta }];
}

function cardOf(value: unknown): Pick<Result, 'card'> {
  const card = readResultCard(value);
  return card ? { card } : {};
}

function finish(entries: Entry[], id: string, result: Result): Entry[] {
  const at = entries.findLastIndex((entry) => entry.kind === 'tool' && entry.id === id);
  if (at < 0) return [...entries, { kind: 'other', label: 'tool_result', value: result }];
  return entries.with(at, { ...(entries[at] as Entry & { kind: 'tool' }), result });
}

function text(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[])
    .map((block) => (block.type === 'text' ? String(block.text) : `[${String(block.type)}]`))
    .join('\n');
}

/** The one argument that says most about a call. */
export function target(input: Record<string, unknown>): string {
  for (const name of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description']) {
    const value = input[name];
    if (typeof value === 'string' && value) return value.split('\n')[0]!;
  }
  return '';
}
