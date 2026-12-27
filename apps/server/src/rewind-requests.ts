// Going back to before a message: the turns since then leave the conversation,
// the files they changed are put back, or both.
// Decision: docs/adr/0009-desktop-rewind.md

import { FileLedger, planRollbackOf, type LedgerSink, type RollbackPlan } from '@deepcode/core';
import type { SessionManager } from '@deepcode/core/sessions';
import {
  undoableRewind,
  type ProtocolRequest,
  type RewindApplyParams,
  type RewindConflicts,
  type RewindPlanResult,
  type RewindResult,
  type RewindUndoParams,
  type ThreadSnapshot,
  type ThreadStore,
  type TurnSnapshot,
} from '@deepcode/protocol';

import { anyOverlaps } from './change-requests.js';
import { RequestValidationError, requiredId, requiredString } from './request-params.js';

type RewindStore = Required<Pick<ThreadStore, 'load' | 'save' | 'withWriter' | 'assertForkable'>>;
type RunningTurn = { threadId: string; cwd: string };

const BUSY = 'Wait until it ends, or stop it.';

/**
 * Answers `rewind/*`. Like `ChangeRequests`: only a person gets here, and what
 * they confirmed is in the request. If it is no longer so, nothing is done.
 */
export class RewindRequests {
  constructor(
    private readonly store: RewindStore,
    private readonly sessions: SessionManager,
    private readonly ledgerOf: (cwd: string) => LedgerSink = (cwd) => new FileLedger({ cwd }),
  ) {}

  async handle(
    { method, params }: ProtocolRequest,
    running: readonly RunningTurn[],
  ): Promise<RewindPlanResult | RewindResult | RewindConflicts> {
    const threadId = requiredId(params, 'threadId');
    if (running.some((turn) => turn.threadId === threadId))
      throw new RequestValidationError(`A turn is running in this session. ${BUSY}`);
    if (method === 'rewind/plan') return this.plan(threadId, requiredId(params, 'turnId'));

    const act =
      method === 'rewind/apply'
        ? this.apply.bind(this, {
            threadId,
            turnId: requiredId(params, 'turnId'),
            turns: strings(params, 'turns'),
            files: strings(params, 'files'),
          })
        : this.undo.bind(this, {
            threadId,
            at: requiredString(params, 'at'),
            skipConflicts: params.skipConflicts === true,
          });
    const folders = running.map(({ cwd }) => cwd);
    // The second one also brings a session of an older version into the journal.
    return this.store.withWriter(threadId, () =>
      this.sessions.withWriter(threadId, () => act(folders)),
    );
  }

  private async plan(threadId: string, turnId: string): Promise<RewindPlanResult> {
    const thread = await this.thread(threadId);
    const turns = turnsSince(thread, turnId);
    const { files, gaps, moved } = await this.filesSince(thread, turns);
    return {
      turns: turns.map(({ id }) => id),
      conversation: await this.store.assertForkable(threadId).then(
        () => true,
        () => false,
      ),
      files,
      gaps,
      moved,
      inherited: turns.filter((turn) => turn.threadId !== threadId).length,
    };
  }

  private async apply(request: RewindApplyParams, busy: string[]): Promise<RewindResult> {
    const thread = await this.thread(request.threadId);
    const turns = turnsSince(thread, request.turnId);
    if (!request.turns.length && !request.files.length)
      throw new RequestValidationError('There is nothing to go back to.');
    if (request.turns.length) {
      if (!sameSet(request.turns, turns.map(idOf)))
        throw new RequestValidationError('The conversation has changed since. Nothing was done.');
      await this.store.assertForkable(thread.id);
    }

    let plan: RollbackPlan | undefined;
    if (request.files.length) {
      await this.assertIdle(thread, busy);
      plan = await this.filesSince(thread, turns);
      if (!sameSet(request.files, readyIn(plan)))
        throw new RequestValidationError('The files have changed since. Nothing was done.');
    }

    const gone = request.turns.length ? turns : [];
    // `undo` gets the turns from the journal, and those of an older version aren't there yet.
    if (gone.length && !(await this.sessions.journal(thread.id).projection())?.thread)
      await this.store.save(thread);
    const message = turns[0]!.items.find(({ type }) => type === 'user_message')?.payload.text;
    const put =
      plan && (await this.putBack(thread, plan, `rewind to before: ${String(message ?? '')}`));
    const at = new Date().toISOString();
    const kept = thread.turns.slice(0, thread.turns.length - gone.length);
    const next: ThreadSnapshot = {
      ...thread,
      updatedAt: at,
      turns: kept,
      removedTurns: [
        ...(thread.removedTurns ?? []),
        ...gone.map((turn) => ({ ...turn, items: [] })),
      ],
      rewound: {
        at,
        after: kept.at(-1)?.id ?? null,
        turns: gone.map(idOf),
        files: put?.files.length ?? 0,
        ...(put && { change: put.change }),
      },
    };
    return this.saved(next, put?.files);
  }

  private async undo(
    { threadId, at, skipConflicts }: RewindUndoParams,
    busy: string[],
  ): Promise<RewindResult | RewindConflicts> {
    const thread = await this.thread(threadId);
    const rewound = undoableRewind(thread);
    if (rewound?.at !== at)
      throw new RequestValidationError("The session has gone on since, so this can't be undone.");
    const turns = await this.recorded(threadId, rewound.turns);

    let files: string[] | undefined;
    if (rewound.change) {
      await this.assertIdle(thread, busy);
      const plan = await planRollbackOf({
        manager: this.sessions,
        sessionId: threadId,
        cwd: thread.cwd,
        select: { change: rewound.change },
      });
      const conflicts = plan.files.filter(({ conflict }) => conflict !== undefined);
      if (conflicts.length && !skipConflicts) return { conflicts };
      if (readyIn(plan).length) files = (await this.putBack(thread, plan, 'undo the rewind')).files;
    }

    const { rewound: _, removedTurns = [], ...rest } = thread;
    return this.saved(
      {
        ...rest,
        updatedAt: new Date().toISOString(),
        turns: [...thread.turns, ...turns],
        removedTurns: removedTurns.filter(({ id }) => !rewound.turns.includes(id)),
      },
      files,
    );
  }

  private async saved(thread: ThreadSnapshot, files: string[] = []): Promise<RewindResult> {
    try {
      await this.store.save(thread);
    } catch (error) {
      if (!files.length) throw error;
      throw new Error(
        `The files were put back, but the conversation could not be saved: ${(error as Error).message}`,
        { cause: error },
      );
    }
    return { thread: await this.thread(thread.id), files };
  }

  private async thread(threadId: string): Promise<ThreadSnapshot> {
    const thread = await this.store.load(threadId);
    if (!thread) throw new RequestValidationError(`Thread not found: ${threadId}`);
    return thread;
  }

  /**
   * Everything recorded from the first of these turns on. That includes earlier
   * rewinds and background tasks, which belong to none of them: what counts is
   * how the files were at that moment.
   */
  private async filesSince(thread: ThreadSnapshot, turns: TurnSnapshot[]): Promise<RollbackPlan> {
    const ids = new Set(turns.map(idOf));
    const began = Date.parse(turns[0]!.startedAt);
    const rows = await this.sessions.snapshots(thread.id);
    const since = rows
      .filter(
        ({ turnId, reason, capturedAt, capturedAtMs }) =>
          !reason.startsWith('post-') &&
          ((turnId !== undefined && ids.has(turnId)) ||
            (capturedAtMs ?? Date.parse(capturedAt)) >= began),
      )
      .reduce((first, { seq }) => Math.min(first, seq), Infinity);
    return planRollbackOf({
      manager: this.sessions,
      sessionId: thread.id,
      cwd: thread.cwd,
      select: { since },
    });
  }

  private async putBack(
    thread: ThreadSnapshot,
    plan: RollbackPlan,
    intent: string,
  ): Promise<{ files: string[]; change: string }> {
    const { files, change, seq } = await plan.apply({ skipConflicts: true, tool: 'Rewind' });
    await this.ledgerOf(thread.cwd).append('governance', {
      actor: 'user',
      threadId: thread.id,
      intent,
      paths: files,
      summary: `put back ${files.length} file(s)`,
      change,
      rollbackHint: {
        kind: 'snapshot',
        ref: String(seq),
        command: 'deepcode ledger rollback <id>',
      },
    });
    return { files, change };
  }

  /** The turns as they were, from the last record of the thread that has them all. */
  private async recorded(threadId: string, ids: string[]): Promise<TurnSnapshot[]> {
    if (!ids.length) return [];
    const events = (await this.sessions.journal(threadId).read()) ?? [];
    for (const { type, payload } of events.reverse()) {
      if (type !== 'thread.snapshot') continue;
      const { turns } = payload.thread as unknown as ThreadSnapshot;
      const found = turns.filter(({ id }) => ids.includes(id));
      if (found.length === ids.length) return found;
    }
    throw new Error('These turns are no longer on record.');
  }

  /** Another session may work on the same files. */
  private async assertIdle({ cwd }: ThreadSnapshot, busy: string[]): Promise<void> {
    if (await anyOverlaps(busy, cwd))
      throw new RequestValidationError(
        `Another session is running a turn in this folder and may be changing files. ${BUSY}`,
      );
  }
}

const idOf = ({ id }: TurnSnapshot): string => id;

function turnsSince({ turns }: ThreadSnapshot, turnId: string): TurnSnapshot[] {
  const at = turns.findIndex(({ id }) => id === turnId);
  if (at < 0) throw new RequestValidationError('This message is no longer in the conversation.');
  return turns.slice(at);
}

function readyIn({ files }: RollbackPlan): string[] {
  return files.filter(({ conflict }) => conflict === undefined).map(({ path }) => path);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const known = new Set(b);
  return a.length === known.size && new Set(a).size === a.length && a.every((x) => known.has(x));
}

function strings(params: Record<string, unknown>, key: string): string[] {
  const value = params[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw new RequestValidationError(`${key} must be a list`);
  return value as string[];
}
