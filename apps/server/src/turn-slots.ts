export const DEFAULT_PARALLEL_TURNS = 4;

/** First come, first served slots for running turns. */
export class TurnSlots {
  private limit = DEFAULT_PARALLEL_TURNS;
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  /** A lower limit never stops a running turn; it only delays the next one. */
  setLimit(limit: number): void {
    this.limit = limit;
    this.fill();
  }

  /**
   * Resolves to a release function once a slot is free. Aborting while waiting
   * rejects at once and gives up the place in line, so an interrupted turn can
   * neither start later nor hold up the ones behind it.
   */
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.waiting.splice(this.waiting.indexOf(grant), 1);
        reject(signal.reason as Error);
      };
      const grant = () => {
        signal.removeEventListener('abort', cancel);
        this.running++;
        resolve();
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.push(grant);
      this.fill();
    });
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.running--;
      this.fill();
    };
  }

  private fill(): void {
    while (this.running < this.limit && this.waiting.length) this.waiting.shift()!();
  }
}
