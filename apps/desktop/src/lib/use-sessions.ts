// React binding for SessionStore. Selectors must return something stable for an
// unchanged state — a stored reference or a primitive — which is also what
// keeps a background stream from re-rendering the whole shell.

import type { AttentionItem } from '@deepcode/protocol';
import { useMemo, useSyncExternalStore } from 'react';
import { emptyConversation, type Conversation } from './conversation.js';
import {
  sessionStatuses,
  type SessionsState,
  type SessionStatuses,
  type SessionStore,
} from './session-store.js';

export function useSessions<T>(store: SessionStore, select: (state: SessionsState) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

const nothing = emptyConversation('', '');

export function useConversation(store: SessionStore, key: string | null): Conversation {
  return useSessions(store, (state) => (key && state.conversations[key]) || nothing);
}

export function useSessionStatuses(
  store: SessionStore,
  queue: readonly AttentionItem[],
): SessionStatuses {
  const encoded = useSessions(store, (state) => JSON.stringify(sessionStatuses(state, queue)));
  return useMemo(() => JSON.parse(encoded) as SessionStatuses, [encoded]);
}

const SUMMARY = [
  'key',
  'busy',
  'contextTokens',
  'spent',
  'model',
  'mode',
  'recentFiles',
  'todos',
  'findings',
  'reviewActions',
] as const satisfies ReadonlyArray<keyof Conversation>;
export type ConversationSummary = Pick<Conversation, (typeof SUMMARY)[number]>;

/**
 * What the shell around a conversation shows of it. The same object until one
 * of those fields changes, so streamed text does not redraw the shell.
 */
export function useConversationSummary(
  store: SessionStore,
  key: string | null,
): ConversationSummary {
  const select = useMemo(() => {
    let last: Conversation = nothing;
    return (state: SessionsState) => {
      const next = (key && state.conversations[key]) || nothing;
      if (SUMMARY.some((field) => next[field] !== last[field])) last = next;
      return last;
    };
  }, [key]);
  return useSessions(store, select);
}
