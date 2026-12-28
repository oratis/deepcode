// Messages the user writes for a turn while it runs.
//
// The loop reads them between two steps, never into the middle of one: a tool
// call and its result belong together, and a request that is out can't change.

export interface InboxMessage {
  id: string;
  text: string;
  /** What the model gets, if that is not the text as it was written. */
  prompt?: string;
}

/** What the agent loop needs of it. */
export interface TurnInbox {
  /**
   * What has arrived, oldest first, each only once. A message counts as read
   * when the loop says so with a `user_message` event, not when it is taken:
   * a run that is stopped in between leaves it to whoever wrote it.
   */
  take(): InboxMessage[] | Promise<InboxMessage[]>;
  /** Settles when there is something to take, or once `signal` fires. */
  arrival(signal?: AbortSignal): Promise<void>;
  /** What runs the turn will not read it, as an engine with a loop of its own. */
  close(): void;
}

export class MessageInbox implements TurnInbox {
  #messages: InboxMessage[] = [];
  readonly #waiting = new Set<() => void>();
  #closed = false;

  get size(): number {
    return this.#messages.length;
  }

  /** False if nobody will read it. */
  put(message: InboxMessage): boolean {
    if (this.#closed) return false;
    this.#messages.push(message);
    for (const wake of [...this.#waiting]) wake();
    return true;
  }

  close(): void {
    this.#closed = true;
  }

  take(): InboxMessage[] {
    return this.#messages.splice(0);
  }

  arrival(signal?: AbortSignal): Promise<void> {
    if (this.#messages.length > 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        this.#waiting.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      this.#waiting.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }
}
