// The workspace registry: one JSON file, replaced atomically, changed only
// while holding a lock that works across processes.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { withLock } from '../process-lock.js';
import { replaceFile } from '../sessions/lease.js';
import { WorkspaceError, type WorkspaceRow } from './types.js';

export class WorkspaceRegistry {
  private readonly path: string;
  private readonly lock: string;

  /** `directory` is the DeepCode data directory. */
  constructor(directory: string) {
    this.path = join(directory, 'workspaces', 'registry.json');
    this.lock = join(directory, 'workspaces', 'lock');
  }

  async read(): Promise<WorkspaceRow[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // Never guess at a file we cannot read: the next write would replace it.
    try {
      const value = JSON.parse(text) as { version?: unknown; workspaces?: unknown };
      if (value.version === 1 && Array.isArray(value.workspaces) && value.workspaces.every(isRow))
        return value.workspaces;
    } catch {
      // Reported below, with the path.
    }
    throw new WorkspaceError(`Unreadable workspace registry: ${this.path}`);
  }

  /** Read, change and replace under the lock. A throw leaves the file as it was. */
  update<T>(change: (rows: WorkspaceRow[]) => T): Promise<T> {
    const work = async (): Promise<T> => {
      const rows = await this.read();
      const result = change(rows);
      await replaceFile(
        this.path,
        `${JSON.stringify({ version: 1, workspaces: rows }, null, 2)}\n`,
      );
      return result;
    };
    return withLock(this.lock, work, {
      busy: (holder) => new WorkspaceError(`Workspaces are locked by process ${holder}; try again`),
    });
  }
}

function isRow(value: unknown): value is WorkspaceRow {
  const row = value as Partial<Record<keyof WorkspaceRow, unknown>> | null;
  return (['id', 'name', 'source', 'path', 'branch', 'baseCommit', 'state'] as const).every(
    (key) => typeof row?.[key] === 'string',
  );
}
