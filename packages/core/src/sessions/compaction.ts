// What a journal can do without. A thread and the messages for the model are
// recorded whole again and again, and each such record has all of the one
// before. Without this, a conversation of 120 turns had hundreds of megabytes.
// Decision: docs/adr/0027-compact-journal.md

import type { JournalEvent } from './journal.js';
import { THREAD_ITEMS, THREAD_SNAPSHOT, type RecordedThread } from './thread-record.js';

const CHECKPOINT = 'context.checkpoint';

/**
 * The events that a later one has all of. What happened (messages, tools,
 * approvals, requests) is never among them, nor is a turn or a message that no
 * other event has, such as one that was rewound.
 */
export function superseded(events: readonly JournalEvent[]): Set<JournalEvent> {
  const found = new Set<JournalEvent>();
  /** Of the next record of the thread. */
  let turns: Set<string> | undefined;
  const messages = new Set<string>();
  for (const { type, payload } of events)
    if (type.startsWith('message.') && !payload.copied)
      messages.add(JSON.stringify(payload.message));

  let meta = false;
  let checkpoint = false;
  for (const event of [...events].reverse()) {
    const { type, payload } = event;
    if (type === 'session.meta') {
      if (meta) found.add(event);
      meta = true;
    } else if (type === THREAD_SNAPSHOT) {
      const ids = (payload.thread as unknown as RecordedThread).turns.map(({ id }) => id);
      if (turns && ids.every((id) => turns!.has(id))) found.add(event);
      turns = new Set(ids);
    } else if (type === THREAD_ITEMS) {
      if (turns?.has((payload.turn as { id: string }).id)) found.add(event);
    } else if (type === CHECKPOINT) {
      const own = (payload.messages as unknown[]).map((message) => JSON.stringify(message));
      if (checkpoint && own.every((message) => messages.has(message))) found.add(event);
      for (const message of own) messages.add(message);
      checkpoint = true;
    } else if (type.startsWith('message.') && payload.copied) {
      if (checkpoint && messages.has(JSON.stringify(payload.message))) found.add(event);
    }
  }
  return found;
}
