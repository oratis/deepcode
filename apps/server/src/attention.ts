import {
  compareAttention,
  isBlocking,
  reachedLimit,
  threadTitle,
  type AttentionItem,
  type AttentionListResult,
  type ProtocolEvent,
  type ProtocolRequest,
  type ThreadSnapshot,
  type TurnSnapshot,
} from '@deepcode/protocol';

import { RequestValidationError, requiredId } from './request-params.js';

/** What an approval is about. */
export type AskedApproval = Pick<
  Extract<AttentionItem, { kind: 'approval' }>,
  'toolName' | 'reason' | 'rule' | 'mode'
>;
type TurnInfo = Pick<AttentionItem, 'threadId' | 'turnId' | 'cwd' | 'title' | 'since'>;

/**
 * The needs-me queue for the turns this server runs.
 *
 * Held in memory: approvals and questions die with the process anyway, and a
 * list of everything that ever finished would not be a list of what is new.
 */
export class AttentionQueue {
  private readonly items = new Map<string, AttentionItem>();
  private revision = 0;

  constructor(
    private readonly changed: (revision: number) => void,
    /** Whether another turn follows by itself there, so that the end of one is no news. */
    private readonly goesOn: (threadId: string) => boolean = () => false,
  ) {}

  /** Answers `attention/*`. */
  handle({ method, params }: ProtocolRequest): unknown {
    if (method === 'attention/list') return this.list();
    if (!this.acknowledge(requiredId(params, 'id')))
      throw new RequestValidationError('Only failed and finished items can be acknowledged');
    return { acknowledged: true };
  }

  /** Every event of the server comes through here; only the end of a turn matters. */
  observe(event: ProtocolEvent, now: () => string): void {
    if (event.type === 'turn.completed' || event.type === 'turn.failed')
      this.ended(
        event.turn.id,
        event.type === 'turn.completed' || reachedLimit(event.turn) ? 'finished' : 'failed',
        event.turn.completedAt ?? now(),
      );
    else if (event.type === 'turn.interrupted') this.ended(event.turn.id, undefined, now());
  }

  list(): AttentionListResult {
    const items = [...this.items.values()];
    // A turn waiting for an answer is not also "running".
    const blocked = new Set(items.filter(isBlocking).map(({ turnId }) => turnId));
    return {
      revision: this.revision,
      items: items
        .filter((item) => item.kind !== 'running' || !blocked.has(item.turnId))
        .filter((item) => !isOutcome(item) || !this.goesOn(item.threadId))
        .sort(compareAttention),
    };
  }

  /** Continuing a thread means its last outcome has been seen. */
  started(thread: ThreadSnapshot, turn: TurnSnapshot): void {
    this.drop((item) => item.threadId === thread.id && isOutcome(item));
    this.put({
      threadId: thread.id,
      turnId: turn.id,
      cwd: thread.cwd,
      title: thread.title ?? threadTitle({ ...thread, turns: [...thread.turns, turn] }),
      since: turn.startedAt,
      id: `running-${turn.id}`,
      kind: 'running',
    });
  }

  /** An interrupted turn leaves nothing behind: the user stopped it. */
  ended(turnId: string, kind: 'finished' | 'failed' | undefined, since: string): void {
    const running = this.items.get(`running-${turnId}`);
    if (!running) return;
    this.drop((item) => item.turnId === turnId);
    if (kind) this.put({ ...base(running), since, id: `${kind}-${turnId}`, kind });
    else this.bump();
  }

  approval(requestId: string, turnId: string, since: string, asked: AskedApproval) {
    this.wait(turnId, (turn) => ({
      ...turn,
      ...asked,
      since,
      id: requestId,
      kind: 'approval',
      requestId,
    }));
  }

  question(
    requestId: string,
    turnId: string,
    since: string,
    request: Pick<
      Extract<AttentionItem, { kind: 'question' }>,
      'question' | 'options' | 'multiSelect'
    >,
  ) {
    this.wait(turnId, (turn) => ({
      ...turn,
      ...request,
      since,
      id: requestId,
      kind: 'question',
      requestId,
    }));
  }

  answered(requestId: string): void {
    if (this.items.delete(requestId)) this.bump();
  }

  /** False when the item is waiting or running: those cannot be dismissed. */
  acknowledge(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return true;
    if (!isOutcome(item)) return false;
    this.items.delete(id);
    this.bump();
    return true;
  }

  forget(threadId: string): void {
    if (this.drop((item) => item.threadId === threadId && isOutcome(item))) this.bump();
  }

  rename(threadId: string, title: string | undefined): void {
    const items = [...this.items.values()].filter((item) => item.threadId === threadId);
    for (const item of items) item.title = title;
    if (items.length) this.bump();
  }

  /** What `goesOn` says has changed. */
  refresh(): void {
    this.bump();
  }

  private wait(turnId: string, build: (turn: TurnInfo) => AttentionItem): void {
    const running = this.items.get(`running-${turnId}`);
    if (running) this.put(build(base(running)));
  }

  private put(item: AttentionItem): void {
    this.items.set(item.id, item);
    this.bump();
  }

  private drop(match: (item: AttentionItem) => boolean): boolean {
    const gone = [...this.items.values()].filter(match);
    for (const { id } of gone) this.items.delete(id);
    return gone.length > 0;
  }

  private bump(): void {
    this.changed(++this.revision);
  }
}

function isOutcome(item: AttentionItem): boolean {
  return item.kind === 'failed' || item.kind === 'finished';
}

function base({ threadId, turnId, cwd, title, since }: AttentionItem): TurnInfo {
  return { threadId, turnId, cwd, title, since };
}
