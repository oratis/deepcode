// Shells of a session that stay open between its turns. The agent opens them;
// a client shows them, so that nothing runs on unseen, and can close them.

/** A shell the agent opened. */
export interface SessionShell {
  id: string;
  /** Where it was opened. */
  cwd: string;
  openedAt: string;
  /** When a command last started or ended in it. */
  lastUsedAt: string;
  /** The first line of the last command. */
  lastCommand?: string;
  /** The agent waits for a command in it. Jobs in the background don't show here. */
  busy: boolean;
}

export interface ShellsListResult {
  shells: SessionShell[];
}

export interface ShellsCloseParams {
  threadId: string;
  shellId: string;
}

export interface ShellsCloseResult {
  /** False if there was no such shell any more. */
  closed: boolean;
}

/**
 * A shell of this thread was opened, used or closed. A signal like
 * `attention.changed`: clients read `shells/list` again.
 */
export interface ShellsChangedEvent {
  type: 'shells.changed';
  traceId?: string;
  threadId: string;
}
