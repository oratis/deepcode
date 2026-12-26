// The comments of the thread on screen. They outlive the panel, the window and
// a crash: writing them is work. Sent or discarded, they are gone.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readComments,
  REVIEW_KEY,
  type CommentTarget,
  type ReviewComment,
} from './review-comments.js';

/** A comment being written; `id` if it is there already. */
export interface CommentDraft extends CommentTarget {
  id?: string;
  body: string;
}

export interface UseReview {
  comments: ReviewComment[];
  draft: CommentDraft | null;
  setDraft: (draft: CommentDraft | null) => void;
  /** Keep what `draft` says, or drop the comment if that is nothing. */
  saveDraft: () => void;
  remove: (id: string) => void;
  clear: () => void;
}

export function useReview(threadId: string | null): UseReview {
  const [held, setHeld] = useState(() => ({ threadId, ...load(threadId) }));
  // Another thread's comments must not be drawn, or saved, under this one.
  const state = held.threadId === threadId ? held : { threadId, ...load(threadId) };
  if (state !== held) setHeld(state);
  const latest = useRef(state);
  latest.current = state;

  const change = useCallback((patch: Partial<Omit<typeof state, 'threadId'>>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setHeld(next);
    if (!patch.comments || !next.threadId) return;
    const key = REVIEW_KEY + next.threadId;
    try {
      if (next.comments.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next.comments));
    } catch {
      // Full. They stay for as long as the window does.
    }
  }, []);

  // A half-written one is not worth keeping for next time, but survives a look
  // at another thread.
  useEffect(() => {
    if (threadId) DRAFTS.set(threadId, state.draft);
  }, [threadId, state.draft]);

  const setDraft = useCallback((draft: CommentDraft | null) => change({ draft }), [change]);
  const saveDraft = useCallback(() => {
    const { draft, comments } = latest.current;
    if (!draft) return;
    const body = draft.body.trim();
    const { id = crypto.randomUUID() } = draft;
    const others = comments.filter((comment) => comment.id !== id);
    const known = comments.findIndex((comment) => comment.id === id);
    if (body) others.splice(known < 0 ? others.length : known, 0, { ...draft, id, body });
    change({ comments: others, draft: null });
  }, [change]);
  const remove = useCallback(
    (id: string) =>
      change({ comments: latest.current.comments.filter((comment) => comment.id !== id) }),
    [change],
  );
  const clear = useCallback(() => change({ comments: [], draft: null }), [change]);

  const { comments, draft } = state;
  return { comments, draft, setDraft, saveDraft, remove, clear };
}

const DRAFTS = new Map<string, CommentDraft | null>();

function load(threadId: string | null): { comments: ReviewComment[]; draft: CommentDraft | null } {
  if (!threadId) return { comments: [], draft: null };
  return {
    comments: readComments(localStorage.getItem(REVIEW_KEY + threadId)),
    draft: DRAFTS.get(threadId) ?? null,
  };
}
