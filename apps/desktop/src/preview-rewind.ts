// DEV-ONLY. `rewind/*` in preview-app.tsx: which turn changed which file is
// written down here, and "their content" is just which turn wrote them last.

import { undoableRewind, type RewindFile, type ThreadSnapshot } from '@deepcode/protocol';

type Kept = Pick<ThreadSnapshot, 'turns' | 'removedTurns' | 'rewound'>;

export class PreviewRewind {
  /** Files that somebody else changed since. */
  readonly edited = new Set<string>();
  /** The turns as they were, by the rewind that took them out. */
  private readonly taken = new Map<string, ThreadSnapshot['turns']>();
  /** Files that are as they were before these turns. */
  private readonly back = new Set<string>();

  answer(
    method: string,
    params: Record<string, unknown>,
    thread: Kept,
  ): Record<string, unknown> | Error {
    if (method === 'rewind/undo') return this.undo(params, thread);
    const at = thread.turns.findIndex(({ id }) => id === params.turnId);
    if (at < 0) return new Error('This message is no longer in the conversation.');
    const turns = thread.turns.slice(at);
    const files = this.files();
    if (method === 'rewind/plan')
      return {
        turns: turns.map(({ id }) => id),
        ...{ conversation: true, files, gaps: ['looking at this folder took too long'] },
        ...{ moved: true, inherited: 0 },
      };

    const ready = files.filter(({ conflict }) => !conflict).map(({ path }) => path);
    const asked = params.files as string[];
    if (asked.length && String(asked) !== String(ready))
      return new Error('The files have changed since. Nothing was done.');
    asked.forEach((path) => this.back.add(path));
    const now = new Date().toISOString();
    const gone = (params.turns as string[]).length ? turns : [];
    this.taken.set(now, gone);
    thread.turns = thread.turns.slice(0, thread.turns.length - gone.length);
    thread.removedTurns = gone.map((turn) => ({ ...turn, items: [] }));
    thread.rewound = {
      ...{ at: now, after: thread.turns.at(-1)?.id ?? null },
      ...{ turns: gone.map(({ id }) => id), files: asked.length },
    };
    return { files: asked };
  }

  private undo(params: Record<string, unknown>, thread: Kept): Record<string, unknown> | Error {
    const rewound = undoableRewind(thread as ThreadSnapshot);
    if (rewound?.at !== params.at)
      return new Error("The session has gone on since, so this can't be undone.");
    const conflicts = [...this.back]
      .filter((path) => this.edited.has(path))
      .map((path) => ({ path, action: 'restore', conflict: 'it has changed since' }));
    if (conflicts.length && !params.skipConflicts) return { conflicts };
    thread.turns = [...thread.turns, ...this.taken.get(rewound!.at)!];
    delete thread.removedTurns;
    delete thread.rewound;
    this.back.clear();
    return { files: [] };
  }

  private files(): RewindFile[] {
    const all: RewindFile[] = [
      { path: 'src/boss.ts', action: 'restore' },
      { path: 'src/levels/boss-arena.ts', action: 'delete' },
      { path: 'src/score.ts', action: 'recreate', conflict: 'DeepCode changed it again later' },
    ];
    return all
      .filter(({ path }) => !this.back.has(path))
      .map((file) =>
        this.edited.has(file.path) ? { ...file, conflict: 'it has changed since' } : file,
      );
  }
}
