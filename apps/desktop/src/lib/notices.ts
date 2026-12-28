// When to tell a user who is looking elsewhere. The words are in the Rust
// backend (notices.rs); this side only names the kind.

import type { Goal } from '@deepcode/protocol';
import type { AgentEvt } from './conversation.js';
import type { Preferences } from './preferences.js';

export type Notice = 'approval' | 'question' | 'finished' | 'failed';

function noticeOf(event: AgentEvt): Notice | null {
  if (event.kind === 'turn_done') {
    if (event.stopReason === 'aborted') return null; // Someone stopped it; that is not news.
    return event.stopReason === 'error' ? 'failed' : 'finished';
  }
  if (event.type === 'permission_request') return 'approval';
  return event.type === 'ask_user' ? 'question' : null;
}

/** That a goal is no longer worked at. */
export interface GoalEnd {
  kind: 'goal';
  goal: Goal;
}

function endOf({ stopped }: Goal): Notice | null {
  // Whoever stopped it, or closed the app, knows.
  if (stopped?.by === 'user' || stopped?.by === 'closed') return null;
  return stopped?.by === 'failed' ? 'failed' : 'finished';
}

/** The notice an event deserves, or null. */
export function noticeFor(
  event: AgentEvt | GoalEnd,
  preferences: Preferences,
  {
    watching,
    continues,
  }: {
    /** Its conversation is on screen, in the window that has the focus. */
    watching: boolean;
    /** Another turn follows by itself: the next queued message, or the same goal. */
    continues: boolean;
  },
): Notice | null {
  const notice = event.kind === 'goal' ? endOf(event.goal) : noticeOf(event);
  if (!notice || watching) return null;
  if (notice === 'approval' || notice === 'question')
    return preferences.notifyNeedsMe ? notice : null;
  return preferences.notifyFinished && !continues ? notice : null;
}
