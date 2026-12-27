// What a session is to reach. The user confirms the spec and a budget; then
// turns begin one after another until the goal is reached or something stops it.
// Decision: docs/adr/0023-goals.md

import type { TurnInput } from './methods.js';
import type { TurnSnapshot } from './types.js';

/** In characters, except for the number of criteria. */
export const GOAL_LIMITS = {
  objective: 2_000,
  criteria: 12,
  criterion: 500,
  bounds: 2_000,
  note: 10_000,
};

export interface GoalSpec {
  objective: string;
  /** What has to be true in the end. Each one can be checked. */
  criteria: string[];
  /** What is not part of it, and what has to stay as it is. */
  bounds?: string;
}

export type GoalState =
  /** The spec is being worked out. Nothing runs towards it. */
  | 'draft'
  /** One turn after another, until the state is another one. */
  | 'running'
  /** It ended early, for the reason in `stopped`. */
  | 'stopped'
  /** The agent can't go on without the user. `report` says what it needs. */
  | 'blocked'
  /** The agent says that every criterion holds. Nobody has agreed yet. */
  | 'reported'
  /** The user agreed. */
  | 'reached';

export type GoalStop =
  | 'user'
  /** DeepCode was closed. It does not go on by itself. */
  | 'closed'
  /** A turn ended with an error. It is not tried again by itself. */
  | 'failed'
  | 'budget'
  /** Turns ended without any work and without a report. */
  | 'idle';

export interface GoalReport {
  /** What was done, or what the agent needs. */
  summary: string;
  /** What the agent says about each criterion, in their order. */
  checks: Array<{ met: boolean; evidence: string }>;
}

export interface Goal {
  threadId: string;
  /** Another one with every change. */
  revision: number;
  state: GoalState;
  /** Absent until somebody wrote one. */
  spec?: GoalSpec;
  /** How its turns run. Absent before the first start. */
  input?: Omit<TurnInput, 'text'>;
  /** Turns that have begun. */
  turns: number;
  /** Tokens that its turns used, sent and received, with those of sub-agents. */
  used: number;
  /** What `used` may come to. */
  budget: number;
  stopped?: { by: GoalStop; message?: string };
  report?: GoalReport;
}

export interface GoalResult {
  /** Absent if the session has none. */
  goal?: Goal;
}

export interface GoalsParams {
  threadId: string;
}

export interface GoalsStartParams {
  threadId: string;
  /** As the user confirmed it. It replaces the one before. */
  spec: GoalSpec;
  /** How many more tokens it may use. */
  tokens: number;
  /** `mode` is required: the user has to know it. It can't be `plan`. */
  input: Omit<TurnInput, 'text'> & { mode: string };
  /** Something the user adds for the next turn. */
  note?: string;
}

export interface GoalsCloseParams {
  threadId: string;
  /** The user agrees that it is reached. Otherwise it is given up. */
  reached: boolean;
}

/** `goal` in the input of a turn that belongs to one. Only the app-server writes it. */
export interface GoalTurn {
  /** Its number. The first is 1. */
  turn: number;
  /** The first line of it. */
  objective: string;
  /** What the user added. */
  note?: string;
}

/** Undefined if it is no such turn. */
export function goalTurn(input: Record<string, unknown> | undefined): GoalTurn | undefined {
  const goal = input?.goal as Partial<GoalTurn> | undefined;
  if (!goal || typeof goal !== 'object') return undefined;
  const { turn, objective, note } = goal;
  if (!Number.isInteger(turn) || typeof objective !== 'string') return undefined;
  return { turn: turn!, objective, ...(typeof note === 'string' && { note }) };
}

/**
 * Whether a turn that belongs to a goal came to a limit for one turn. That cuts
 * long work into pieces, and is no failure: the next turn goes on.
 */
export function reachedLimit({ status, items }: Pick<TurnSnapshot, 'status' | 'items'>): boolean {
  return (
    status === 'failed' &&
    items.some(({ type, payload }) => type === 'user_message' && goalTurn(payload)) &&
    items.some(
      ({ type, payload }) =>
        type === 'error' && (payload.code === 'max_turns' || payload.code === 'budget'),
    )
  );
}

/** Sent whenever something about it changes, with all of it. `goal` is absent if there is none now. */
export interface GoalChangedEvent {
  type: 'goal.changed';
  traceId?: string;
  threadId: string;
  goal?: Goal;
}
