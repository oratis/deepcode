// When to tell a user who is looking elsewhere. The words are in the Rust
// backend (notices.rs); this side only names the kind.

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

/** The notice an event deserves, or null. */
export function noticeFor(
  event: AgentEvt,
  preferences: Preferences,
  {
    watching,
    continues,
  }: {
    /** Its conversation is on screen, in the window that has the focus. */
    watching: boolean;
    /** The next queued message has already started another turn. */
    continues: boolean;
  },
): Notice | null {
  const notice = noticeOf(event);
  if (!notice || watching) return null;
  if (notice === 'approval' || notice === 'question')
    return preferences.notifyNeedsMe ? notice : null;
  return preferences.notifyFinished && !continues ? notice : null;
}
