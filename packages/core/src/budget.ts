// What one turn may use. A sub-agent, a background task and a summary draw on
// the budget of the turn that started them, so none of them is a way around it.

/** Set by the user, and never by a project: see `loadSettings`. */
export interface TurnLimits {
  /**
   * Tokens one turn may use: sent and received, cached ones and sub-agents
   * included. No limit by default.
   */
  tokenBudget?: number;
  /** Background tasks that may run at once. Default 4. */
  backgroundTasks?: number;
}

/**
 * What is wrong with these limits, if anything. A limit that is not understood
 * must not count as none.
 */
export function limitErrors(limits: unknown): string[] {
  if (limits === undefined) return [];
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits))
    return ['limits must be an object'];
  return (['tokenBudget', 'backgroundTasks'] as const).flatMap((name) => {
    const value = (limits as Record<string, unknown>)[name];
    return value === undefined || (Number.isSafeInteger(value) && (value as number) > 0)
      ? []
      : [`limits.${name} must be a whole number above 0`];
  });
}

export class TokenBudget {
  #used = 0;

  /** @param limit Checked by `limitErrors`. */
  constructor(private readonly limit?: number) {}

  /**
   * What a request used is known only when it is over. So a budget is exceeded
   * by at most the requests that were on their way when it ran out.
   */
  spend(usage: { inputTokens: number; outputTokens: number }): void {
    this.#used += usage.inputTokens + usage.outputTokens;
  }

  get exhausted(): boolean {
    return this.limit !== undefined && this.#used >= this.limit;
  }
}
