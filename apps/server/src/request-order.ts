import type { ProtocolRequest } from '@deepcode/protocol';

/**
 * Requests run one after another, in the order they came, except for those that
 * can take a while.
 */
export class RequestOrder {
  private tail: Promise<unknown> = Promise.resolve();
  /** The last request of each thread whose interrupted turn is still ending. */
  private readonly settling = new Map<unknown, Promise<unknown>>();

  /** Everything but workspaces, attempts, goals, jobs, changes and plugins, which nobody has to wait for. */
  async settled(): Promise<void> {
    await this.tail;
    await Promise.all(this.settling.values());
  }

  run<T>(request: ProtocolRequest, work: () => Promise<T>): Promise<T> {
    // A checkout, a push, a download and the end of an interrupted turn can take a while.
    // Other sessions must not wait behind them.
    const threadId = request.params?.threadId;
    const earlier = this.settling.get(threadId);
    const before = this.tail;
    if (/^(?:workspaces|attempts|goals|jobs|changes|plugins)\//.test(request.method))
      return before.then(work);
    if (!earlier && request.method !== 'turn/interrupt') {
      const task = before.then(work);
      this.tail = task.catch(() => undefined);
      return task;
    }
    // The same thread does wait: its next turn can only start after this one.
    const task = before.then(() => earlier).then(work);
    const over = task.catch(() => undefined);
    this.settling.set(threadId, over);
    void over.then(() => this.settling.get(threadId) === over && this.settling.delete(threadId));
    return task;
  }
}
