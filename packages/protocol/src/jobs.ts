// What goes on next to the conversation: shells the agent keeps open, commands
// it left running, and sub-agents. A client shows them, so that nothing runs on
// unseen, and the user can end each of them alone.

export type JobKind = 'shell' | 'command' | 'agent';

/**
 * `idle` is a shell that is open, with no command the agent waits for. What an
 * earlier command left running in it doesn't show here.
 */
export type JobState = 'running' | 'idle' | 'done' | 'failed' | 'stopped';

export interface Job {
  threadId: string;
  /** Unique in its thread. */
  id: string;
  kind: JobKind;
  state: JobState;
  /** The first line of the command, or the task of the sub-agent in a few words. */
  title?: string;
  /** Where a shell was opened or a command runs. */
  cwd?: string;
  /** For a shell this is about its last command. */
  startedAt: string;
  endedAt?: string;
  /** Of a command that has ended by itself. */
  exitCode?: number;
  /**
   * Of a running command: an address on this computer that it wrote, mostly where
   * a development server can be reached. It is what the program says, no more.
   */
  url?: string;
  /** The agent does nothing else until this sub-agent is done. */
  awaited?: true;
}

export interface JobsListParams {
  /** Without it, those of all threads. */
  threadId?: string;
}

export interface JobsListResult {
  /** Oldest first. Of those that have ended only the last ones. */
  jobs: Job[];
}

export interface JobParams {
  threadId: string;
  jobId: string;
}

export interface JobsOutputResult {
  /** What it wrote, as it is, or the end of that. Absent if there is no such job any more. */
  output?: { text: string; cut: boolean };
}

export interface JobsStopResult {
  /** False if it had ended before. */
  stopped: boolean;
}

/**
 * A job of this thread began, ended or was used. A signal like
 * `attention.changed`: clients read `jobs/list` again. More output is no change.
 */
export interface JobsChangedEvent {
  type: 'jobs.changed';
  traceId?: string;
  threadId: string;
}
