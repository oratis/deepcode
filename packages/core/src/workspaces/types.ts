// Parallel workspaces — one task, one Git worktree, one branch.
// Decision: docs/adr/0004-parallel-workspaces.md
//
// The record types mirror `@deepcode/protocol` structurally. Core does not
// depend on the protocol package; the app-server boundary type-checks that the
// two still match.

export type WorkspaceState = 'creating' | 'ready' | 'setup-failed' | 'archived' | 'missing';
export type WorkspaceSetupStatus = 'none' | 'awaiting-trust' | 'running' | 'succeeded' | 'failed';

export interface WorkspaceRecord {
  id: string;
  name: string;
  source: string;
  path: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  state: WorkspaceState;
  setup: WorkspaceSetupStatus;
  port?: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

/** A process, and when it started: a pid alone is given out again. */
export interface ProcessId {
  pid: number;
  start?: string;
}

/** What the registry stores: the public record plus who is working on it. */
export interface WorkspaceRow extends WorkspaceRecord {
  /** A long operation in progress. Ignored once that process is gone. */
  owner?: ProcessId & { action: 'create' | 'setup' | 'archive' };
  /** Turns (or CLI sessions) running inside the worktree. */
  turns?: Array<ProcessId & { id: string }>;
}

/** A refusal the user can act on. The message is safe to show. */
export class WorkspaceError extends Error {
  override name = 'WorkspaceError';
}

/** Ports per workspace: a dev server, its HMR socket, an API, a debugger… */
export const PORT_BLOCK = 10;
