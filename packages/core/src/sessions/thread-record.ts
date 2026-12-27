// How a thread is recorded: whole, or what a running turn added to it. A tool
// call adds a few hundred bytes to a conversation of many megabytes.
// Decision: docs/adr/0027-compact-journal.md

export const THREAD_SNAPSHOT = 'thread.snapshot';
/**
 * Not a type of its own in schema 2: DeepCode before 0.7 refuses a session with
 * a type it does not know. It skips this one, and has the thread as it was when
 * the turn began, until the end of the turn records all of it again.
 */
export const THREAD_ITEMS = 'extension.thread.items';

interface Turn {
  id: string;
  status: string;
  items: unknown[];
  [field: string]: unknown;
}
export interface RecordedThread {
  turns: Turn[];
  [field: string]: unknown;
}
/** `turn` and `thread` without what they contain; `items` follow the first `keep`. */
interface ItemsPayload {
  thread: Record<string, unknown>;
  turn: Record<string, unknown>;
  keep: number;
  items: unknown[];
}

/** Whether both are the same in a journal, which has no `undefined`. */
export const sameRecord = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** The smallest event that makes `before` into `after`. */
export function threadEvent(
  before: RecordedThread | undefined,
  after: RecordedThread,
): { type: string; payload: Record<string, unknown> } {
  const last = after.turns.at(-1);
  const known = before?.turns.at(-1);
  if (
    last?.status === 'in_progress' &&
    known?.id === last.id &&
    known.items.length <= last.items.length &&
    sameRecord(before!.turns.slice(0, -1), after.turns.slice(0, -1)) &&
    sameRecord(known.items, last.items.slice(0, known.items.length))
  ) {
    const { turns: _turns, ...thread } = after;
    const { items, ...turn } = last;
    const keep = known.items.length;
    return { type: THREAD_ITEMS, payload: { thread, turn, keep, items: items.slice(keep) } };
  }
  return { type: THREAD_SNAPSHOT, payload: { thread: after } };
}

/** The thread after a `THREAD_ITEMS` event. `thread` stays as it is. */
export function withItems(
  thread: RecordedThread | undefined,
  payload: Record<string, unknown>,
): RecordedThread {
  const { thread: fields, turn, keep, items } = payload as unknown as ItemsPayload;
  const last = thread?.turns.at(-1);
  if (!last || last.id !== turn.id || keep !== last.items.length)
    throw new Error('Journal has items of a turn that it does not have');
  const next = { ...turn, items: [...last.items, ...items] } as Turn;
  return { ...fields, turns: [...thread!.turns.slice(0, -1), next] };
}

export function isItemsPayload(payload: Record<string, unknown>): boolean {
  const { thread, turn, keep, items } = payload as unknown as Partial<ItemsPayload>;
  return (
    !!thread &&
    typeof thread === 'object' &&
    typeof turn?.id === 'string' &&
    Number.isSafeInteger(keep) &&
    Array.isArray(items)
  );
}
