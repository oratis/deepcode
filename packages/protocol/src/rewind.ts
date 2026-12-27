// Going back to before a message: `rewind/*`.
//
// As with `changes/*`, a request names what the user saw and confirmed. The
// server refuses if that is no longer so.

import type { ThreadSnapshot, TurnSnapshot } from './types.js';

export interface RewindFile {
  /** From the folder of the thread; absolute if it is outside. */
  path: string;
  action: 'restore' | 'delete' | 'recreate';
  /** Why this file is left as it is. */
  conflict?: string;
}

export interface RewindPlanResult {
  /** The turns since then, the one of the message first. */
  turns: string[];
  /** Whether they can leave the conversation. Not if another engine keeps its history. */
  conversation: boolean;
  /** Files that this thread changed and that are not as they were. */
  files: RewindFile[];
  /** Commands of which it isn't known what they changed, and why. */
  gaps: string[];
  /** A command also made a commit or changed the branch. That stays. */
  moved: boolean;
  /** How many of the turns ran in the thread this one was forked from. Their files stay. */
  inherited: number;
}

export interface RewindApplyParams {
  threadId: string;
  /** The turn of the message to go back to. */
  turnId: string;
  /** All turns of the plan, or none to leave the conversation as it is. */
  turns: string[];
  /** All files of the plan without a conflict, or none to leave the files as they are. */
  files: string[];
}

export interface RewindUndoParams {
  threadId: string;
  /** `rewound.at` of the thread. */
  at: string;
  /** Leave out files that changed since. Otherwise one of them stops it all. */
  skipConflicts: boolean;
}

export interface RewindResult {
  thread: ThreadSnapshot;
  /** The files that were put back. */
  files: string[];
}

/** Nothing was done, because of these files. */
export interface RewindConflicts {
  conflicts: RewindFile[];
}

/** The last rewind of a thread. It can be undone until the thread goes on. */
export interface Rewound {
  /** When, which also names it. */
  at: string;
  /** The last turn it left in the conversation, or null. */
  after: string | null;
  /** The turns it took out. */
  turns: string[];
  /** How many files it put back, and as which change. */
  files: number;
  change?: string;
}

/** The rewind that can be undone, if there is one. */
export function undoableRewind(thread: ThreadSnapshot): Rewound | undefined {
  const last = thread.turns.at(-1)?.id ?? null;
  return thread.rewound?.after === last ? thread.rewound : undefined;
}

/** Every turn that was run, also those that a rewind took out. To count, not to show. */
export function allTurns(thread: ThreadSnapshot): TurnSnapshot[] {
  return [...thread.turns, ...(thread.removedTurns ?? [])];
}
