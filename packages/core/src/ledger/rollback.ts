// Planning a ledger rollback: find what the record changed, work out what undoing
// it means for each file, and hand that to the No Silent Apply ceremony.
// Plan: docs/FLOATBOAT_ADOPTION_PLAN.md §2.B / §2.F
// Decision: docs/adr/0008-exact-change-records.md

import {
  planRollbackOf,
  type RollbackFile,
  type RollbackPlan,
  type RollbackResult,
  type RollbackSelection,
} from '../changes/rollback.js';
import type { ApplyPlan } from '../runtime/apply-ceremony.js';
import type { SessionManager } from '../sessions/manager.js';
import type { LedgerRecord } from './index.js';

export interface RollbackContext {
  record: LedgerRecord;
  /** Holds the session the record belongs to. */
  manager: SessionManager;
  cwd: string;
  /** Also undo everything the session changed after this record. */
  andLater?: boolean;
  /** Put back the files that can be, and leave the others alone. */
  skipConflicts?: boolean;
}

export type RollbackPlanResult =
  | { status: 'ready'; plan: ApplyPlan<RollbackResult>; files: RollbackFile[] }
  | { status: 'unavailable'; reason: string; files?: RollbackFile[] };

/**
 * Build a rollback plan for a ledger record, or explain why there isn't one.
 *
 * Returns `unavailable` rather than throwing for the ordinary cases — nothing
 * recorded, no session, a file that has changed since. Those are expected states
 * of an audit log, not errors, and the user needs the reason more than a stack
 * trace.
 */
export async function planRollback(ctx: RollbackContext): Promise<RollbackPlanResult> {
  const { record, manager, cwd, andLater, skipConflicts } = ctx;
  const unavailable = (reason: string, files?: RollbackFile[]): RollbackPlanResult => ({
    status: 'unavailable',
    reason,
    ...(files && { files }),
  });
  if (record.unknown !== undefined)
    return unavailable(`it isn't known what it changed: ${record.unknown}`);
  if (record.rollbackHint?.ref === undefined)
    return unavailable('this record has no rollback point');
  if (!record.threadId) return unavailable('this record is not tied to a session');
  const seq = Number(record.rollbackHint.ref);
  if (!Number.isSafeInteger(seq))
    return unavailable(`unrecognised rollback ref "${record.rollbackHint.ref}"`);

  let undo: RollbackPlan;
  try {
    const snapshots = await manager.snapshots(record.threadId);
    // Snapshots and ledger records age out on different schedules, so this is a
    // normal outcome rather than corruption.
    if (!snapshots.some((snapshot) => snapshot.seq === seq))
      return unavailable(`snapshot ${seq} is no longer available`);
    let select: RollbackSelection = record.change ? { change: record.change } : { seq };
    if (andLater) select = { since: seq };
    undo = await planRollbackOf({ manager, sessionId: record.threadId, cwd, select });
  } catch (error) {
    return unavailable(`could not read snapshots: ${(error as Error).message}`);
  }

  const { files, gaps, moved } = undo;
  const conflicts = files.filter(({ conflict }) => conflict !== undefined);
  if (!files.length)
    return unavailable(gaps[0] ?? 'the files are already as they were before this change');
  if (conflicts.length && !skipConflicts)
    return unavailable('not every file is as DeepCode left it', files);
  if (conflicts.length === files.length)
    return unavailable('no file is as DeepCode left it', files);

  const warnings = conflicts.map(({ path, conflict }) => `${path} is left alone: ${conflict}`);
  if (gaps.length)
    warnings.push(
      `It isn't known what ${gaps.length} of the commands changed (${gaps[0]}). That is not undone.`,
    );
  if (moved)
    warnings.push('A command also made a commit or changed the branch. That is not undone.');
  return {
    status: 'ready',
    files,
    plan: {
      title: `Roll back ${record.id}${andLater ? ' and everything after it' : ''}: ${record.summary}`,
      explanation: {
        source: `ledger record ${record.id} (${record.timestamp})`,
        method: 'each file was compared with what DeepCode left there',
        application: 'the files below go back to what they were before the change',
        rollback: 'this rollback is recorded too, and can be rolled back the same way',
      },
      preview: files
        .filter(({ conflict }) => conflict === undefined)
        .map(({ path, action }) => `${action} ${path}`),
      warnings,
      apply: () => undo.apply({ skipConflicts }),
    },
  };
}
