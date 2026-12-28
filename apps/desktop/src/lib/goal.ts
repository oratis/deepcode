// What the goal panel shows and sends. The rules are the server's.

import { estimateCost } from '@deepcode/core/dist/providers/pricing.js';
import { GOAL_LIMITS, type Goal, type GoalSpec } from '@deepcode/protocol';

import type { Phrase } from './i18n.js';

/** Some turns of an ordinary task. */
export const DEFAULT_TOKENS = 2_000_000;

/** The spec while somebody writes it. */
export interface GoalDraft {
  objective: string;
  /** At least one line, which may be empty. */
  criteria: string[];
  bounds: string;
}

export function draftOf(spec?: GoalSpec): GoalDraft {
  return {
    objective: spec?.objective ?? '',
    criteria: spec?.criteria.length ? [...spec.criteria] : [''],
    bounds: spec?.bounds ?? '',
  };
}

/** Null while something is missing. */
export function specFrom({ objective, criteria, bounds }: GoalDraft): GoalSpec | null {
  const points = criteria.map((of) => of.trim()).filter(Boolean);
  if (!objective.trim() || points.length === 0) return null;
  return {
    objective: objective.trim(),
    criteria: points,
    ...(bounds.trim() && { bounds: bounds.trim() }),
  };
}

export function sameSpec(a: GoalSpec | undefined, b: GoalSpec | undefined): boolean {
  return JSON.stringify(draftOf(a)) === JSON.stringify(draftOf(b));
}

export const canAdd = ({ criteria }: GoalDraft): boolean => criteria.length < GOAL_LIMITS.criteria;

/** Null unless it is a whole number above 0. */
export function tokensFrom(text: string): number | null {
  const tokens = /^\d{1,15}$/.test(text.trim()) ? Number(text) : 0;
  return tokens > 0 ? tokens : null;
}

/** What so many tokens can cost at most: all of them written, at peak time. */
export function mostYuan(tokens: number, model: string): number | null {
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: tokens, reasoningTokens: 0 };
  const cost = estimateCost(usage, model, 'peak');
  return cost.available ? cost.totalYuan : null;
}

/** How it stands, in a few words. */
export function headline({ state, stopped }: Goal): Phrase {
  switch (state) {
    case 'draft':
      return 'Not started';
    case 'running':
      return 'The agent works towards it';
    case 'blocked':
      return 'The agent needs you';
    case 'reported':
      return 'The agent says it is reached';
    case 'reached':
      return 'Reached';
    case 'stopped':
      switch (stopped?.by) {
        case 'budget':
          return 'Stopped: the budget is used up';
        case 'failed':
          return 'Stopped: a turn failed';
        case 'idle':
          return 'Stopped: the agent no longer did anything';
        case 'closed':
          return 'Stopped: DeepCode was closed';
        default:
          return 'You stopped it';
      }
  }
}

/** Whether the user has something to decide. */
export function wantsUser({ state, stopped }: Goal): boolean {
  if (state === 'stopped') return stopped?.by !== 'user';
  return state === 'blocked' || state === 'reported';
}
