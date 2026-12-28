import type { ProtocolEvent, ProtocolRequest } from '@deepcode/protocol';

/** Another client runs the turn. */
export class NotOwnerError extends Error {
  readonly code = 'not_owner';
  constructor() {
    super('Another window runs this session. Take it over to go on here.');
  }
}

const STARTS = new Set(['turn/start', 'review/apply', 'review/revert']);
/** `turn/interrupt` is not among them: whoever sees a turn may stop it. */
const WRITES = new Set([
  ...STARTS,
  'turn/steer',
  'approval/respond',
  'user-input/respond',
  'rewind/apply',
  'rewind/undo',
  'changes/commit',
  'changes/push',
  'changes/pull-request',
  'thread/archive',
  'thread/delete',
  'shells/close',
  'mcp/reconnect',
]);

interface Running {
  /** Absent until the turn has started. */
  turnId?: string;
  /** Absent once that client is gone: the next one to answer takes the turn over. */
  client?: string;
}

/**
 * Who answers for a running turn, where several clients watch the same host.
 *
 * It is the one that started it, until it hands over: another client claims the
 * session, or this one stays away. Between turns a session belongs to nobody.
 */
export class TurnOwners {
  private readonly running = new Map<string, Running>();

  constructor(private readonly changed: (threadId: string, client: string | null) => void) {}

  /** The running sessions. */
  list(): Record<string, string | null> {
    return Object.fromEntries(
      [...this.running]
        .filter(([, { turnId }]) => turnId)
        .map(([threadId, { client }]) => [threadId, client ?? null]),
    );
  }

  turns(): Set<string> {
    return new Set([...this.running.values()].flatMap(({ turnId }) => turnId ?? []));
  }

  /** Throws if the turn is another client's. Call `settled` with how it went. */
  admit(client: string, { method, params }: ProtocolRequest): (accepted: boolean) => void {
    const { threadId } = params;
    if (typeof threadId !== 'string' || !WRITES.has(method)) return () => undefined;
    const running = this.running.get(threadId);
    if (running?.client && running.client !== client) throw new NotOwnerError();
    if (running) {
      if (!running.client) this.claim(client, threadId);
      return () => undefined;
    }
    if (!STARTS.has(method)) return () => undefined;
    const starting: Running = { client };
    this.running.set(threadId, starting);
    return (accepted) => {
      if (!accepted && !starting.turnId && this.running.get(threadId) === starting)
        this.running.delete(threadId);
    };
  }

  /** False if no turn is running. */
  claim(client: string, threadId: string): boolean {
    const running = this.running.get(threadId);
    if (!running?.turnId) return false;
    if (running.client !== client) {
      running.client = client;
      this.changed(threadId, client);
    }
    return true;
  }

  /** The client is gone. Its turns go on, and wait for whoever answers. */
  release(client: string): void {
    for (const [threadId, running] of this.running) {
      if (running.client !== client) continue;
      delete running.client;
      if (running.turnId) this.changed(threadId, null);
    }
  }

  /** Every event of the server comes through here, before any client gets it. */
  observe(event: ProtocolEvent): void {
    if (event.type === 'turn.started') {
      const running = this.running.get(event.threadId) ?? {};
      running.turnId = event.turn.id;
      this.running.set(event.threadId, running);
      this.changed(event.threadId, running.client ?? null);
    } else if (
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.interrupted'
    ) {
      if (this.running.get(event.threadId)?.turnId === event.turn.id)
        this.running.delete(event.threadId);
    }
  }
}
