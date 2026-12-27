// Shared data shape for the right-hand inspector panel (design spec screen #3).
//
// The panel's five sections (Plan · Context · Usage · Recent files · Session info) are
// fed by the conversation on screen (lib/conversation.ts): App reads it from the
// session store, and both the collapsed rail (badges) and the expanded panel
// render from it.

import type { Spend } from '../lib/spend.js';

/**
 * The five inspector sections, in render order. The collapsed rail's middle
 * icons each map to one — clicking expands the panel and scrolls to it.
 */
export type InspectorSection = 'plan' | 'context' | 'usage' | 'files' | 'session';

/** Mirrors core's TodoWrite item shape (kept local to avoid a dist type-dep). */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export interface TodoItem {
  content: string;
  /** First-person continuous form, shown while the item is in_progress. */
  activeForm: string;
  status: TodoStatus;
}

export interface InspectorData {
  /** The latest request and its answer — drives the Context section. */
  contextTokens: number;
  /** What the conversation used so far — the Usage section. */
  spent: Spend;
  /** Active model id — Context denominator (models().contextWindow) + Session info. */
  model: string;
  /** Permission mode — Session info. */
  mode: string;
  /** Files touched by Write/Edit/MultiEdit this conversation, most-recent first. */
  recentFiles: string[];
  /** Latest TodoWrite list — drives the Plan section. */
  todos: TodoItem[];
}
