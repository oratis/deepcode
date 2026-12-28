// State for the Changes panel: the working-tree diff and the review findings
// the agent has submitted, plus the apply/revert actions taken on them.
//
// Pure reducer — the hook owns the protocol calls and the subscription; this
// file owns what the panel shows. Findings arrive as protocol events during a
// turn and must survive the turn ending, so they accumulate here rather than
// living in the chat transcript.

import type { UncommittedFile, WorkspaceDiffFile, WorkspaceDiffResult } from '@deepcode/protocol';

/** Mirrors the protocol's ReviewFindingPayload — apply() sends it straight back. */
export interface ReviewFinding {
  findingId: string;
  title: string;
  body: string;
  path: string;
  startLine: number;
  endLine: number;
  priority: 0 | 1 | 2 | 3;
  replacement?: string;
}

export interface ReviewAction {
  actionId: string;
  findingIds: string[];
  /** 'apply' creates changes; 'revert' undoes an earlier apply. */
  kind: 'apply' | 'revert';
}

export type ChangedFile = WorkspaceDiffFile;

/** Everything since the work began, or only what has no commit yet. */
export type ChangesView = 'start' | 'HEAD';

export interface ChangesState {
  /** null until the first load; [] means a clean tree. */
  files: ChangedFile[] | null;
  repository: boolean;
  /** There is no thread to ask about before the first message. */
  started: boolean;
  view: ChangesView;
  /** What the files are really compared with; not every branch has a known start. */
  base: WorkspaceDiffResult['base'];
  /** The top folder of the checkout, where the paths start. */
  root: string | null;
  uncommitted: UncommittedFile[];
  diffTruncated: boolean;
  loading: boolean;
  error: string | null;
  findings: ReviewFinding[];
  actions: ReviewAction[];
  /** Findings whose apply is in flight — the row shows a spinner, not a button. */
  applying: string[];
  expanded: string[];
}

export const initialChangesState: ChangesState = {
  files: null,
  repository: true,
  started: true,
  view: 'start',
  base: null,
  root: null,
  uncommitted: [],
  diffTruncated: false,
  loading: false,
  error: null,
  findings: [],
  actions: [],
  applying: [],
  expanded: [],
};

export type ChangesEvent =
  | { type: 'diff-requested' }
  | { type: 'diff-loaded'; result: WorkspaceDiffResult }
  /** One file whose diff was too much for the whole list. */
  | { type: 'file-loaded'; file: ChangedFile }
  | { type: 'diff-failed'; message: string }
  | { type: 'not-started' }
  | { type: 'view'; view: ChangesView }
  | { type: 'finding'; finding: ReviewFinding }
  | { type: 'action'; action: ReviewAction }
  | { type: 'apply-started'; findingIds: string[] }
  | { type: 'apply-settled'; findingIds: string[] }
  | { type: 'toggle-file'; path: string }
  | { type: 'cleared' };

export function changesReducer(state: ChangesState, event: ChangesEvent): ChangesState {
  switch (event.type) {
    case 'diff-requested':
      return { ...state, loading: true, error: null };

    case 'diff-loaded': {
      const { repository, files, truncated, base, root = null, uncommitted = [] } = event.result;
      return {
        ...state,
        loading: false,
        error: null,
        started: true,
        repository,
        files,
        base,
        root,
        uncommitted,
        diffTruncated: truncated,
        // Drop expansions for files that are no longer changed, so a stale
        // path can't keep a row open against a file that reverted.
        expanded: state.expanded.filter((p) => files.some((f) => f.path === p)),
      };
    }

    case 'file-loaded':
      return {
        ...state,
        files:
          state.files?.map((file) => (file.path === event.file.path ? event.file : file)) ?? null,
      };

    case 'not-started':
      return { ...state, loading: false, error: null, started: false, files: null };

    case 'view':
      return event.view === state.view ? state : { ...state, view: event.view, files: null };

    case 'diff-failed':
      return { ...state, loading: false, error: event.message };

    case 'finding':
      // The same finding can be replayed when a thread is re-read; keep one.
      return state.findings.some((f) => f.findingId === event.finding.findingId)
        ? state
        : { ...state, findings: [...state.findings, event.finding] };

    case 'action':
      return state.actions.some((a) => a.actionId === event.action.actionId)
        ? state
        : {
            ...state,
            actions: [...state.actions, event.action],
            applying: state.applying.filter((id) => !event.action.findingIds.includes(id)),
          };

    case 'apply-started':
      return { ...state, applying: [...new Set([...state.applying, ...event.findingIds])] };

    case 'apply-settled':
      return { ...state, applying: state.applying.filter((id) => !event.findingIds.includes(id)) };

    case 'toggle-file':
      return {
        ...state,
        expanded: state.expanded.includes(event.path)
          ? state.expanded.filter((p) => p !== event.path)
          : [...state.expanded, event.path],
      };

    case 'cleared':
      return { ...initialChangesState, view: state.view };
  }
}

/** The apply action covering a finding, if one succeeded and wasn't reverted. */
export function appliedAction(state: ChangesState, findingId: string): ReviewAction | undefined {
  const apply = [...state.actions]
    .reverse()
    .find((a) => a.kind === 'apply' && a.findingIds.includes(findingId));
  if (!apply) return undefined;
  const reverted = state.actions.some(
    (a) => a.kind === 'revert' && a.findingIds.includes(findingId),
  );
  return reverted ? undefined : apply;
}

/** Findings with no surviving apply — what "Apply all" would act on. */
export function pendingFindings(state: ChangesState): ReviewFinding[] {
  return state.findings.filter((f) => !appliedAction(state, f.findingId));
}

/** Rail badge: findings still to act on, else the number of changed files. */
export function changesBadge(state: ChangesState): number {
  const pending = pendingFindings(state).length;
  return pending > 0 ? pending : (state.files?.length ?? 0);
}
