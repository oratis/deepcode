// Undo recorded changes: one tool call, some turns, or everything since a point.
// Decision: docs/adr/0008-exact-change-records.md
//
// A file is put back only if it is exactly as DeepCode left it. Anything else
// means that somebody worked on it since, and that work is not ours to discard.

import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { SessionManager } from '../sessions/manager.js';
import { newChangeId, readSnapshot, type Snapshot } from '../sessions/snapshots.js';
import { readState, replaceState, same, type FileMark, type KnownFileState } from './file-state.js';
import { canonicalPath, noteWritten } from './recorder.js';

export type RollbackSelection =
  /** One tool call. */
  | { change: string }
  /** One tool call of an older version: the first of its snapshots. */
  | { seq: number }
  | { turns: readonly string[] }
  /** Everything from this snapshot on. */
  | { since: number };

export interface RollbackFile {
  /** From the workspace folder; absolute if it is outside. */
  path: string;
  /** What undoing the change means for this file. */
  action: 'restore' | 'delete' | 'recreate';
  /** Why the file is left alone. */
  conflict?: string;
}

export interface RollbackOptions {
  manager: SessionManager;
  sessionId: string;
  cwd: string;
  select: RollbackSelection;
  /** Only this file. */
  file?: string;
}

export interface RollbackResult {
  /** The files that were put back. */
  files: string[];
  /** Names this rollback, which can be undone like any other change. */
  change: string;
  seq: number;
}

export interface ApplyRollbackOptions {
  /** Put back what can be, and leave the rest. Otherwise one conflict stops it all. */
  skipConflicts?: boolean;
  /**
   * Throws if this file must not be written. The path starts with the folder as
   * the caller named it, links included, since rules are matched against that.
   */
  authorize?: (absolutePath: string) => Promise<void>;
  /** The turn this rollback is part of, if any. */
  turnId?: string;
  /** The tool that asked for it. */
  tool?: string;
  signal?: AbortSignal;
}

export interface RollbackPlan {
  /** Files that aren't as they were. Those that already are again are left out. */
  files: RollbackFile[];
  /** Commands in the selection whose changes aren't known, and why. */
  gaps: string[];
  /** One of them also made a commit or changed the branch. That stays. */
  moved: boolean;
  apply(options?: ApplyRollbackOptions): Promise<RollbackResult>;
}

/** Nothing was changed. */
export class RollbackConflictError extends Error {}

/** One file, before and after one tool call. */
interface Step {
  before: Snapshot;
  after?: Snapshot;
}

interface Ready extends RollbackFile {
  absolute: string;
  /** What is there now: exactly what DeepCode left. */
  current: KnownFileState;
  target: Snapshot;
}

export async function planRollbackOf(options: RollbackOptions): Promise<RollbackPlan> {
  const { manager, sessionId, select } = options;
  const cwd = await realpath(options.cwd);
  const directory = await manager.snapshotsDirectory(sessionId);
  const snapshots = await manager.snapshots(sessionId);
  const steps = stepsOf(snapshots);
  const chosen = choose(select, steps);

  const only = options.file && (await canonicalPath(options.file));
  const byFile = new Map<string, { selected: Step[]; all: Step[] }>();
  for (const step of steps) {
    const path = await canonicalPath(step.before.filePath);
    if (only && path !== only) continue;
    const entry = byFile.get(path) ?? { selected: [], all: [] };
    entry.all.push(step);
    if (chosen(step.before)) entry.selected.push(step);
    byFile.set(path, entry);
  }

  const files: RollbackFile[] = [];
  const ready: Ready[] = [];
  for (const [absolute, { selected, all }] of byFile) {
    if (!selected.length) continue;
    const target = selected[0]!.before;
    const from = relative(cwd, absolute);
    const outside = !from || from.startsWith('..') || isAbsolute(from);
    const path = outside ? absolute : from;
    const add = (action: RollbackFile['action'], conflict: string) =>
      files.push({ path, action, conflict });
    const deletes = target.existed === false;
    if (outside) {
      add(deletes ? 'delete' : 'restore', 'it is outside this folder');
      continue;
    }
    const current = await readState(cwd, from);
    if (same(current, markOf(target))) continue;
    const there = current.type === 'absent' ? 'recreate' : 'restore';
    const action = deletes ? 'delete' : there;
    const conflict = conflictOf(selected, all, current);
    if (conflict !== undefined || current.type === 'unknown') {
      add(action, conflict ?? "it can't be read");
      continue;
    }
    // Damage is found before anything is written.
    const state = await readSnapshot(target, directory);
    if (state.type === 'unknown') {
      add(action, `its old content was not kept: ${state.reason}`);
      continue;
    }
    files.push({ path, action });
    ready.push({ path, action, absolute, current, target });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));

  const commands = only ? [] : snapshots.filter((row) => isCommand(row) && chosen(row));
  const gaps = commands.flatMap((row) => {
    if (row.kind === 'git') return ['an older version of DeepCode did not record the files'];
    return row.unknown === undefined ? [] : [row.unknown];
  });
  return {
    files,
    gaps,
    moved: commands.some((row) => row.moved),
    apply: (how) =>
      apply({ manager, sessionId, cwd, named: options.cwd, directory, files, ready }, how),
  };
}

function isCommand({ kind }: Snapshot): boolean {
  return kind === 'command' || kind === 'git';
}

/** Pairs of snapshots around one change, in the order they were taken. */
function stepsOf(snapshots: Snapshot[]): Step[] {
  const steps: Step[] = [];
  const open = new Map<string, Step>();
  for (const row of [...snapshots].sort((a, b) => a.seq - b.seq)) {
    if (isCommand(row)) continue;
    const key = JSON.stringify([row.filePath, row.change]);
    if (!row.reason.startsWith('post-')) {
      const step: Step = { before: row };
      steps.push(step);
      open.set(key, step);
      continue;
    }
    const step = open.get(key);
    if (step) step.after = row;
    open.delete(key);
  }
  return steps;
}

function choose(select: RollbackSelection, steps: Step[]): (row: Snapshot) => boolean {
  if ('since' in select) return (row) => row.seq >= select.since;
  if ('turns' in select) {
    const turns = new Set(select.turns);
    return (row) => row.turnId !== undefined && turns.has(row.turnId);
  }
  if ('change' in select) return (row) => row.change === select.change;
  const { change } = steps.find(({ before }) => before.seq === select.seq)?.before ?? {};
  return (row) => (change === undefined ? row.seq === select.seq : row.change === change);
}

function markOf(row: Snapshot): FileMark {
  if (row.unknown !== undefined) return { type: 'unknown' };
  if (row.existed === false) return { type: 'absent' };
  return { type: row.link ? 'link' : 'file', hash: row.hash, mode: row.mode };
}

/** What stands in the way of putting this file back, if anything does. */
function conflictOf(
  selected: Step[],
  all: Step[],
  current: FileMark & { reason?: string },
): string | undefined {
  if (current.type === 'unknown') return current.reason;
  for (const [index, step] of selected.entries()) {
    const { before, after } = step;
    if (after?.unknown !== undefined) return `it isn't known what became of it: ${after.unknown}`;
    if (before.shared || after?.shared)
      return 'another command was running at the same time, and either may have changed it';
    const next = selected[index + 1];
    const reached = next ? markOf(next.before) : current;
    // Stopped halfway: fine if it hadn't written anything yet.
    if (!after) {
      if (same(markOf(before), reached)) continue;
      return 'DeepCode was stopped while changing it';
    }
    if (same(markOf(after), reached)) continue;
    const later = all.some(
      (other) =>
        !selected.includes(other) &&
        other.before.seq > after.seq &&
        (!next || other.before.seq < next.before.seq),
    );
    if (later) return 'DeepCode changed it again later';
    return next ? 'something else changed it in between' : 'it has changed since';
  }
  return undefined;
}

async function apply(
  {
    manager,
    sessionId,
    cwd,
    named,
    directory,
    files,
    ready,
  }: {
    manager: SessionManager;
    sessionId: string;
    /** The folder's real path, and what the caller calls it. */
    cwd: string;
    named: string;
    directory: string;
    files: RollbackFile[];
    ready: Ready[];
  },
  { skipConflicts, authorize, turnId, tool = 'Rollback', signal }: ApplyRollbackOptions = {},
): Promise<RollbackResult> {
  const conflicts = files.filter(({ conflict }) => conflict !== undefined);
  if (conflicts.length && !skipConflicts)
    throw new RollbackConflictError(
      conflicts.map(({ path, conflict }) => `${path}: ${conflict}`).join('\n'),
    );
  if (!ready.length) throw new RollbackConflictError('There is nothing to put back.');
  const work: Array<Ready & { from: string; state: KnownFileState }> = [];
  for (const entry of ready) {
    signal?.throwIfAborted();
    await authorize?.(resolve(named, entry.path));
    const state = await readSnapshot(entry.target, directory);
    if (state.type === 'unknown') throw new RollbackConflictError(`${entry.path}: ${state.reason}`);
    const from = relative(cwd, entry.absolute).split(sep).join('/');
    if (!same(await readState(cwd, from), entry.current))
      throw new RollbackConflictError(`${entry.path}: it has changed since`);
    work.push({ ...entry, from, state });
  }

  // The session is ours for this long, so that no turn of it runs meanwhile.
  return manager.withWriter(sessionId, async () => {
    const done: typeof work = [];
    try {
      for (const entry of work) {
        signal?.throwIfAborted();
        const { state } = entry;
        noteWritten(join(cwd, entry.from), state.type === 'absent' ? undefined : state.hash);
        await replaceState(cwd, entry.from, entry.current, state);
        done.push(entry);
      }
      const change = newChangeId();
      const { seq } = await manager.recordRollback({
        ...{ sessionId, change, turnId },
        reason: tool,
        files: work.map(({ from, current, state }) => ({
          filePath: join(cwd, from),
          before: current,
          after: state,
        })),
      });
      return { files: work.map(({ path }) => path), change, seq };
    } catch (error) {
      // All or nothing. A file that somebody got hold of meanwhile stays theirs.
      for (const { from, current, state } of done.reverse())
        await replaceState(cwd, from, state, current).catch(() => undefined);
      throw error;
    }
  });
}
