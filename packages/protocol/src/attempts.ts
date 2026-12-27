// One task done several times over, each time in a workspace of its own, for the
// user to compare and choose.
// Decision: docs/adr/0022-attempts.md

import type { TurnInput } from './methods.js';
import type { TurnSnapshot, WorkspaceFileStatus } from './types.js';
import type { WorkspaceRecord } from './workspaces.js';

export const MIN_ATTEMPTS = 2;
export const MAX_ATTEMPTS = 4;

export interface AttemptsStartParams {
  /** Any directory inside the repository. */
  source: string;
  /** Where all of them start. Default: the commit that is checked out. */
  baseRef?: string;
  /** The task. Its `model` holds for attempts that name none. */
  input: TurnInput;
  /** One entry for each. */
  attempts: Array<{ model?: string }>;
}

export interface AttemptsStartResult {
  /** `attempt.set` of its workspaces. */
  set: string;
}

export type AttemptState =
  /** The setup script of its workspace runs. The turn begins after that. */
  | 'preparing'
  /** It never began, for instance because DeepCode was closed before. */
  | 'idle'
  | 'working'
  | 'waiting-for-user'
  /** How its last turn ended. */
  | 'completed'
  | 'failed'
  | 'interrupted'
  /** Its folder is no longer there. Its branch is. */
  | 'put-away';

export interface Attempt {
  number: number;
  workspace: WorkspaceRecord;
  state: AttemptState;
  /** Absent until its session exists. */
  threadId?: string;
  /** What was asked for. Absent if the settings decided. */
  model?: string;
  turns: Array<Omit<TurnSnapshot, 'items'>>;
  /** The last message of the agent, shortened. */
  answer: string;
  /** What is different from where it started, committed or not. */
  files: Array<{
    path: string;
    status: WorkspaceFileStatus;
    additions: number;
    deletions: number;
  }>;
  /** There are more files than that. */
  moreFiles: boolean;
  /** Why it did not begin, why its last turn failed, or why its changes can't be read. */
  error?: string;
}

export interface AttemptsReadParams {
  set: string;
}
export interface AttemptsReadResult {
  set: string;
  /** Empty if none of them began. */
  task: string;
  attempts: Attempt[];
}

export interface AttemptsKeepParams {
  set: string;
  /** The workspace that stays. */
  workspaceId: string;
  /** The others that are still there, as the user saw them. */
  others: string[];
}
export interface AttemptsKeepResult {
  others: Array<{
    workspaceId: string;
    number: number;
    /** Has everything the attempt did. */
    branch: string;
    /** It was not put away, and why. */
    error?: string;
  }>;
}
