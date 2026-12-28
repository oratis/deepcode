// The input of a turn that the agent of another session wrote.
// Decision: docs/adr/0021-messages-between-sessions.md

/** `from` in the input of such a turn. Only the app-server writes it. */
export interface MessageOrigin {
  threadId: string;
  turnId: string;
  /** Of that session, when it wrote. */
  title: string;
  /** The turn of the user that it all goes back to. */
  root: string;
  /** How many messages lie between that turn and this one. The first is 1. */
  hop: number;
  /** The other session waits for this turn, and gets its last message. */
  waits?: boolean;
}

/** Undefined if the user wrote it. */
export function messageOrigin(
  input: Record<string, unknown> | undefined,
): MessageOrigin | undefined {
  const from = input?.from as Partial<MessageOrigin> | undefined;
  if (!from || typeof from !== 'object') return undefined;
  const { threadId, turnId, title, root, hop } = from;
  if ([threadId, turnId, title, root].some((value) => typeof value !== 'string')) return undefined;
  if (!Number.isInteger(hop) || hop! < 1) return undefined;
  return {
    ...({ threadId, turnId, title, root, hop } as MessageOrigin),
    ...(from.waits === true && { waits: true }),
  };
}
