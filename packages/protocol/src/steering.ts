// What the user writes for a turn while it runs.

/** The most of one message, and how many may wait to be read. */
export const MAX_STEER_CHARS = 100_000;
export const MAX_STEER_WAITING = 20;

export interface TurnSteerParams {
  threadId: string;
  turnId: string;
  /** Chosen by the client, and given back by `turn.steered`. */
  messageId: string;
  text: string;
}

export interface TurnSteerResult {
  /**
   * The turn runs and will read it before its next step. False if it is over, or
   * if its engine takes none. A turn can also end before it reads it: only `turn.steered` says that it did,
   * so a client keeps the message until then.
   */
  accepted: boolean;
}

/** The turn has read a message given to it with `turn/steer`, and will answer it. */
export interface TurnSteeredEvent {
  type: 'turn.steered';
  traceId?: string;
  threadId: string;
  turnId: string;
  messageId: string;
  text: string;
}
