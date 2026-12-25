// The client side of the needs-me queue.
//
// `attention.changed` carries a revision and nothing else. The list is always
// re-read, so a lost or late event can delay the panel but never leave a
// request on it that the server has already closed.

import { compareAttention, type AttentionItem, type AttentionListResult } from '@deepcode/protocol';

export interface AttentionState {
  readonly items: AttentionItem[];
  /** Revision of the list shown; -1 before the first reading. */
  readonly revision: number;
  readonly error: string | null;
}

const initial: AttentionState = { items: [], revision: -1, error: null };

export class AttentionQueue {
  private state = initial;
  private readonly listeners = new Set<() => void>();
  /** Newest revision the server has announced. */
  private announced = -1;
  /** Grows when readings from before must no longer count. */
  private epoch = 0;
  private reading: Promise<void> | null = null;
  private again = false;

  constructor(private readonly read: () => Promise<AttentionListResult>) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): AttentionState => this.state;

  /** `attention.changed` arrived. A revision already seen or passed is ignored. */
  changed(revision: number): void {
    if (revision <= Math.max(this.announced, this.state.revision)) return;
    this.announced = revision;
    void this.refresh();
  }

  /** Another server is answering; it counts revisions from its own start. */
  reset(): void {
    this.epoch++;
    this.announced = -1;
    this.set(initial);
    void this.refresh();
  }

  /** Read the list. Calls made during a reading share one more after it. */
  refresh(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.readUntilCurrent().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async readUntilCurrent(): Promise<void> {
    do {
      this.again = false;
      const epoch = this.epoch;
      try {
        const { revision, items } = await this.read();
        if (epoch !== this.epoch || revision < this.state.revision) continue;
        this.set({ revision, items: [...items].sort(compareAttention), error: null });
      } catch (cause) {
        if (epoch !== this.epoch) continue;
        // Keep the last list: it is likelier right than an empty one.
        this.set({ ...this.state, error: cause instanceof Error ? cause.message : String(cause) });
      }
    } while (this.again);
  }

  private set(state: AttentionState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
