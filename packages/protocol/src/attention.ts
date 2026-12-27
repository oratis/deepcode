// The needs-me queue: one list of everything waiting on, or worth telling, a
// human, across every thread this server owns.
// Plan: docs/ORCA_MIRA_ADOPTION_PLAN.md · Decision: docs/adr/0004-parallel-workspaces.md

export type AttentionKind = 'approval' | 'question' | 'failed' | 'finished' | 'running';

interface AttentionBase {
  /** Stable while the underlying situation is unchanged. */
  id: string;
  threadId: string;
  turnId: string;
  cwd: string;
  /** Thread title, when it has one. */
  title?: string;
  /** ISO 8601; when it started waiting, failed, finished or running. */
  since: string;
}

export type AttentionItem =
  | (AttentionBase & {
      kind: 'approval';
      /** Pass to `approval/respond`. */
      requestId: string;
      toolName: string;
      reason: string;
      /** As in the `approval.requested` event. */
      rule?: string;
      mode?: string;
    })
  | (AttentionBase & {
      kind: 'question';
      /** Pass to `user-input/respond`. */
      requestId: string;
      question: string;
      options: Array<{ label: string; description: string }>;
      multiSelect?: boolean;
    })
  | (AttentionBase & { kind: 'failed' | 'finished' | 'running' });

export interface AttentionListResult {
  revision: number;
  items: AttentionItem[];
}

const PRIORITY: Record<AttentionKind, number> = {
  approval: 0,
  question: 0,
  failed: 1,
  finished: 2,
  running: 3,
};

/** Whether the agent is stopped until a human answers. */
export function isBlocking(item: AttentionItem): boolean {
  return item.kind === 'approval' || item.kind === 'question';
}

/**
 * Needs you, then failed, finished, running. Blocked and running items list the
 * longest wait first; failed and finished ones list the newest first, because
 * that is the news.
 */
export function compareAttention(a: AttentionItem, b: AttentionItem): number {
  const byKind = PRIORITY[a.kind] - PRIORITY[b.kind];
  if (byKind !== 0) return byKind;
  const newestFirst = a.kind === 'failed' || a.kind === 'finished';
  const byTime = newestFirst ? b.since.localeCompare(a.since) : a.since.localeCompare(b.since);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}
