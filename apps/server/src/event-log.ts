import { turnIdOf, type ProtocolEvent } from '@deepcode/protocol';

interface Entry {
  seq: number;
  type: ProtocolEvent['type'];
  line: string;
  turnId?: string;
}

/**
 * The latest events of a host, numbered, for clients that come and go.
 *
 * Each client reads at its own pace from this one log, so a slow one costs no
 * memory of its own. One that falls behind the log is told so and reads the
 * state of its sessions again.
 */
export class EventLog {
  private entries: Entry[] = [];
  private size = 0;
  private readonly readers = new Set<() => void>();
  last = 0;

  constructor(private readonly limits = { events: 20_000, bytes: 16 * 1024 * 1024 }) {}

  /** The oldest one there is. One past `last` if there is none. */
  get first(): number {
    return this.last - this.entries.length + 1;
  }

  append(event: ProtocolEvent): void {
    const line = JSON.stringify({ seq: ++this.last, event });
    this.entries.push({ seq: this.last, type: event.type, line, turnId: turnIdOf(event) });
    this.size += line.length;
    let drop = 0;
    while (
      this.entries.length - drop > this.limits.events ||
      (this.size > this.limits.bytes && drop < this.entries.length - 1)
    )
      this.size -= this.entries[drop++]!.line.length;
    if (drop) this.entries = this.entries.slice(drop);
    for (const wake of [...this.readers]) wake();
  }

  at(seq: number): Entry | undefined {
    return this.entries[seq - this.first];
  }

  /** Where the first of these turns begins; `last + 1` if none is in the log. */
  startOf(turns: ReadonlySet<string>): number {
    const entry = this.entries.find(({ turnId }) => turnId !== undefined && turns.has(turnId));
    return entry?.seq ?? this.last + 1;
  }

  /** `wake` is called after each event. */
  follow(wake: () => void): () => void {
    this.readers.add(wake);
    return () => void this.readers.delete(wake);
  }
}
