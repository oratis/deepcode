// Several clients of one host, such as two browser windows. Each running turn
// answers to one of them. Hosts with a single client leave all of this out.
// Decision: docs/adr/0016-web-host.md

/** `client` runs the turn of this thread now; null when nobody does. */
export interface ThreadOwnerEvent {
  type: 'thread.owner';
  traceId?: string;
  threadId: string;
  client: string | null;
}

/** `thread/claim`: from now on the turn that is running answers to this client. */
export interface ThreadClaimResult {
  /** False when no turn is running. Then nobody has to claim anything. */
  claimed: boolean;
}

/** Part of what `initialize` returns when `capabilities.owners` is set. */
export interface HostInfo {
  /**
   * A paired device, which can answer what a session waits for and stop turns,
   * and nothing else. `cwd` is empty for it. Absent for one that can do everything.
   */
  role?: 'approver';
  /** The client that asked. */
  client: string;
  /** Where new sessions start. */
  cwd: string;
  /** Thread → client, for threads with a running turn. */
  owners: Record<string, string | null>;
}
