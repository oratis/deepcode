// Data plumbing for the Changes panel: fetch the working-tree diff over the
// protocol, and follow the review findings/actions of the conversation on
// screen.
//
// Findings are read from the conversation rather than from the event bus: they
// must outlive the turn that produced them, and the bus also carries the
// findings of every thread running in the background.

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { WorkspaceDiffResult } from '@deepcode/protocol';
import { reasonOf } from './errors.js';
import { applyReviewFindings, getWorkspaceDiff, revertReviewAction } from './protocol-agent.js';
import {
  changesReducer,
  initialChangesState,
  type ChangesState,
  type ChangesEvent,
  type ChangesView,
  type ReviewFinding,
} from './changes-reducer.js';

export interface UseChanges {
  state: ChangesState;
  refresh: () => Promise<void>;
  /** Shows the other comparison, once it is read. */
  setView: (view: ChangesView) => void;
  /** Read the diff of one file that was left out of the list. */
  loadFile: (path: string) => Promise<void>;
  toggleFile: (path: string) => void;
  apply: (findings: ReviewFinding[]) => Promise<boolean>;
  revert: (actionId: string) => Promise<boolean>;
}

/** The conversation the panel is about. */
export interface ReviewedConversation {
  key: string;
  findings: Record<string, unknown>[];
  reviewActions: Record<string, unknown>[];
}

/** A session switch invalidates pending reads; within a session the newest refresh wins. */
export class ChangesDiffRequests {
  private generation = 0;
  private latestRequest = 0;

  constructor(
    /** Nothing while there is no thread to ask about. */
    private readonly read: (paths?: string[]) => Promise<WorkspaceDiffResult> | null,
    private readonly dispatch: (event: ChangesEvent) => void,
  ) {}

  capture(): number {
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  invalidate(): void {
    this.generation++;
  }

  clear(): void {
    this.invalidate();
    this.dispatch({ type: 'cleared' });
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    const request = ++this.latestRequest;
    const current = () => this.isCurrent(generation) && request === this.latestRequest;
    const reading = this.read();
    if (!reading) return this.dispatch({ type: 'not-started' });
    this.dispatch({ type: 'diff-requested' });
    try {
      const result = await reading;
      if (current()) this.dispatch({ type: 'diff-loaded', result });
    } catch (err) {
      if (current()) this.dispatch({ type: 'diff-failed', message: reasonOf(err) });
    }
  }

  async loadFile(path: string): Promise<void> {
    const generation = this.generation;
    const request = this.latestRequest;
    // A refresh in between may have found another version of the file.
    const current = () => this.isCurrent(generation) && request === this.latestRequest;
    try {
      const file = (await this.read([path]))?.files.find((found) => found.path === path);
      if (!current()) return;
      // No longer changed: the list is out of date.
      if (file) this.dispatch({ type: 'file-loaded', file });
      else await this.refresh();
    } catch (err) {
      if (current()) this.dispatch({ type: 'diff-failed', message: reasonOf(err) });
    }
  }
}

/** `activeThread` is read when a request is made, `conversation` when it changes. */
export function useChanges(
  activeThread: () => string | null,
  { key, findings, reviewActions }: ReviewedConversation,
): UseChanges {
  const [state, dispatch] = useReducer(changesReducer, initialChangesState);
  const view = useRef(state.view);
  const [requests] = useState(
    () =>
      new ChangesDiffRequests((paths) => {
        const thread = activeThread();
        return thread ? getWorkspaceDiff(thread, { base: view.current, paths }) : null;
      }, dispatch),
  );

  const refresh = useCallback(() => requests.refresh(), [requests]);
  const loadFile = useCallback((path: string) => requests.loadFile(path), [requests]);
  const setView = useCallback(
    (next: ChangesView) => {
      if (next === view.current) return;
      view.current = next;
      dispatch({ type: 'view', view: next });
      void requests.refresh();
    },
    [requests],
  );

  useEffect(() => () => requests.invalidate(), [requests]);

  const apply = useCallback(
    async (findings: ReviewFinding[]) => {
      if (findings.length === 0) return false;
      const generation = requests.capture();
      const findingIds = findings.map((f) => f.findingId);
      dispatch({ type: 'apply-started', findingIds });
      try {
        // One batched turn, not one per finding: review/apply takes a list, and
        // the app-server allows a single active turn per thread.
        await applyReviewFindings(activeThread(), findings);
      } catch (err) {
        if (!requests.isCurrent(generation)) return false;
        dispatch({ type: 'diff-failed', message: reasonOf(err) });
        dispatch({ type: 'apply-settled', findingIds });
        return false;
      }
      // The apply runs as a normal turn; its review_action arrives in the conversation.
      // Refresh so the working-tree list reflects what it wrote.
      if (requests.isCurrent(generation)) void refresh();
      return true;
    },
    [refresh, requests, activeThread],
  );

  const revert = useCallback(
    async (actionId: string) => {
      const generation = requests.capture();
      try {
        await revertReviewAction(activeThread(), actionId);
      } catch (err) {
        if (!requests.isCurrent(generation)) return false;
        dispatch({ type: 'diff-failed', message: reasonOf(err) });
        return false;
      }
      if (requests.isCurrent(generation)) void refresh();
      return true;
    },
    [refresh, requests, activeThread],
  );

  // Before paint: one conversation's findings must never be shown, or applied,
  // under another.
  useLayoutEffect(() => requests.clear(), [requests, key]);
  // The reducer keeps one of each id, so handing over the whole list each time
  // it grows is safe — and covers a resumed conversation the same way.
  useLayoutEffect(() => {
    for (const finding of findings) {
      dispatch({ type: 'finding', finding: finding as unknown as ReviewFinding });
    }
    for (const action of reviewActions) {
      dispatch({
        type: 'action',
        action: {
          actionId: String(action.actionId ?? ''),
          findingIds: Array.isArray(action.findingIds) ? action.findingIds.map(String) : [],
          kind: action.kind === 'revert' ? 'revert' : 'apply',
        },
      });
    }
  }, [key, findings, reviewActions]);

  const toggleFile = useCallback((path: string) => dispatch({ type: 'toggle-file', path }), []);

  return { state, refresh, setView, loadFile, toggleFile, apply, revert };
}
