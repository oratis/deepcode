// Parallel workspaces: one task, one Git worktree, one branch.
// Plan: docs/ORCA_MIRA_ADOPTION_PLAN.md · Decision: docs/adr/0004-parallel-workspaces.md
//
// A thread belongs to a workspace when `thread.cwd === workspace.path`. The
// binding is derived rather than stored, so the two can never disagree.

export type WorkspaceState =
  | 'creating'
  | 'ready'
  /** The worktree exists and is usable, but its setup script failed. */
  | 'setup-failed'
  /** The worktree was removed. Its branch is always kept. */
  | 'archived'
  /** Recorded, but the directory is gone (deleted outside DeepCode). */
  | 'missing';

export type WorkspaceSetupStatus =
  | 'none'
  /** A setup script is configured but this exact text has not been approved. */
  | 'awaiting-trust'
  | 'running'
  | 'succeeded'
  | 'failed';

export interface WorkspaceRecord {
  id: string;
  name: string;
  /** Absolute path of the repository the worktree was created from. */
  source: string;
  /** Absolute path of the worktree. */
  path: string;
  branch: string;
  /** What the user asked to start from, e.g. `origin/main`. */
  baseRef: string;
  /** The commit `baseRef` resolved to, so a later diff has a fixed base. */
  baseCommit: string;
  state: WorkspaceState;
  setup: WorkspaceSetupStatus;
  /** First port of the block reserved for this workspace's dev servers. */
  port?: number;
  /** One of several that do the same task, for the user to choose from. */
  attempt?: { set: string; number: number; of: number };
  createdAt: string;
  updatedAt: string;
  /** Safe to show to the user; never contains environment values. */
  error?: string;
}

export interface WorkspaceCreateParams {
  /** Any directory inside the source repository. */
  source: string;
  name?: string;
  branch?: string;
  baseRef?: string;
}

export interface WorkspaceListResult {
  workspaces: WorkspaceRecord[];
}

export interface WorkspaceStatusResult {
  workspaceId: string;
  /** Modified plus untracked files. */
  dirtyFiles: number;
  /** Commits on the branch since `baseCommit`. */
  ahead: number;
}

export interface WorkspaceArchiveResult {
  workspaceId: string;
  archived: true;
  /** Always present: archiving never deletes a branch. */
  keptBranch: string;
}
