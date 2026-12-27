// What every host needs to work inside a workspace, whether or not it can
// manage them: the workspace's variables, and a mark that it is in use. Kept
// apart from the manager so the editor bundle carries only this much.

import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import { stillRuns, thisProcess } from '../process-lock.js';
import { WorkspaceRegistry } from './registry.js';
import { WorkspaceError, type WorkspaceRow } from './types.js';

/**
 * Mark `cwd` as in use, so its worktree is not archived underneath a running
 * turn. Resolves to a release function, or nothing outside a workspace.
 */
export async function enterWorkspace(
  directory: string,
  cwd: string,
): Promise<(() => Promise<void>) | undefined> {
  const registry = new WorkspaceRegistry(directory);
  const match = await containing(registry, cwd);
  if (!match) return undefined;
  const turn = { ...thisProcess(), id: randomUUID() };
  const present = await isDirectory(match.path);
  await registry.update((rows) => {
    const row = rows.find(sameId(match.id));
    const owner = liveOwner(row);
    const problem =
      !row || row.state === 'archived'
        ? 'is archived'
        : owner === 'archive' || owner === 'create'
          ? 'is not ready'
          : present
            ? ''
            : 'has lost its folder';
    if (problem) throw new WorkspaceError(`Workspace "${match.name}" ${problem}`);
    row!.turns = [...liveTurns(row!), turn];
  });
  return () =>
    registry.update((rows) => {
      const row = rows.find(sameId(match.id));
      if (row) row.turns = liveTurns(row).filter(({ id }) => id !== turn.id);
    });
}

/** Variables for commands run in `cwd`; nothing outside a workspace. */
export async function workspaceVariables(
  directory: string,
  cwd: string,
): Promise<Record<string, string> | undefined> {
  const row = await containing(new WorkspaceRegistry(directory), cwd);
  return row && row.state !== 'archived' ? variablesOf(row) : undefined;
}

export function variablesOf(row: WorkspaceRow): Record<string, string> {
  return {
    DEEPCODE_ROOT_PATH: row.source,
    DEEPCODE_WORKSPACE_PATH: row.path,
    DEEPCODE_WORKSPACE_NAME: row.name,
    ...(row.port ? { DEEPCODE_PORT: String(row.port) } : {}),
  };
}

export async function containing(
  registry: WorkspaceRegistry,
  cwd: string,
): Promise<WorkspaceRow | undefined> {
  // Rows hold resolved paths; an editor passes the folder as the user opened it.
  const path = await realpath(cwd).catch(() => resolve(cwd));
  // Asked on every turn, workspace or not: a damaged registry must not stop
  // work elsewhere. The workspace commands still report it.
  const rows = await registry.read().catch(() => []);
  return rows.find((row) => path === row.path || path.startsWith(row.path + sep));
}

export const sameId = (id: string) => (row: WorkspaceRow) => row.id === id;

export function liveOwner(row?: WorkspaceRow) {
  return row?.owner && stillRuns(row.owner) ? row.owner.action : undefined;
}

export function liveTurns(row: WorkspaceRow) {
  return (row.turns ?? []).filter(stillRuns);
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}
