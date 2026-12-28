// DEV-ONLY. `goals/*` in preview-app.tsx: the state is kept as the server does,
// and a test says what the agent does in each turn.

import type {
  Goal,
  GoalReport,
  GoalSpec,
  GoalStop,
  GoalsStartParams,
  GoalTurn,
  ProtocolRequest,
} from '@deepcode/protocol';

export interface GoalHost {
  changed(threadId: string, goal?: Goal): Promise<void>;
  /** Begins a turn that belongs to the goal. */
  begin(threadId: string, text: string, goal: GoalTurn): Promise<void>;
  /** The turn that runs there, if any. */
  end(threadId: string, how: 'completed' | 'interrupted'): Promise<void>;
}

const PROPOSAL: GoalSpec = {
  objective: 'The login refuses unknown names, and says which one it was.',
  criteria: [
    '`npm test` passes, with a test for an unknown name',
    'The message on the page has the name in it',
    'package.json has no new dependency',
  ],
  bounds: 'The page itself keeps its look.',
};

export class PreviewGoals {
  private readonly goals = new Map<string, Goal>();
  /** The session a test means: the one a goal last changed in. */
  private latest = '';
  private note: string | undefined;

  constructor(private readonly host: GoalHost) {}

  async answer({ method, params }: ProtocolRequest): Promise<{ goal?: Goal } | Error> {
    const threadId = String(params.threadId);
    this.latest = threadId;
    const goal = this.goals.get(threadId);
    const refuse = goal?.state === 'running' && ['goals/draft', 'goals/close'].includes(method);
    if (refuse) return new Error('Stop the goal before you change it');
    if (method === 'goals/draft') await this.put({ state: 'draft' });
    else if (method === 'goals/start') {
      const { spec, tokens, input, note } = params as unknown as GoalsStartParams;
      this.note = note;
      const budget = (this.mine()?.used ?? 0) + tokens;
      await this.put({ state: 'running', spec, input, budget });
      await this.turn();
    } else if (method === 'goals/stop') {
      await this.host.end(threadId, 'interrupted');
      await this.stop({ by: 'user' });
    } else if (method === 'goals/close') {
      if (params.reached) await this.put({ ...goal, state: 'reached' });
      else {
        this.goals.delete(threadId);
        await this.host.changed(threadId);
      }
    }
    const now = this.goals.get(threadId);
    return now ? { goal: now } : {};
  }

  runs(threadId: string): boolean {
    return this.goals.get(threadId)?.state === 'running';
  }

  /** What the agent does with `GoalPropose`. */
  propose(spec: Partial<GoalSpec> = {}): Promise<void> {
    return this.put({ spec: { ...PROPOSAL, ...spec } });
  }

  /** The turn ends, and unless something stops it the next one begins. */
  async step({ used = 0, stop }: { used?: number; stop?: Goal['stopped'] } = {}): Promise<void> {
    const goal = this.mine()!;
    await this.put({ used: goal.used + used });
    await this.host.end(this.latest, 'completed');
    if (stop) return this.stop(stop);
    if (goal.used + used >= goal.budget) return this.stop({ by: 'budget' });
    await this.turn();
  }

  /** What the agent does with `GoalReport`. */
  async report({ summary, checks }: Partial<GoalReport> & { summary: string }): Promise<void> {
    const count = this.mine()!.spec!.criteria.length;
    const none = { met: false, evidence: '' };
    await this.host.end(this.latest, 'completed');
    await this.put({
      state: checks ? 'reported' : 'blocked',
      report: { summary, checks: checks ?? Array.from({ length: count }, () => none) },
    });
  }

  async stop(stopped: { by: GoalStop; message?: string }): Promise<void> {
    if (this.mine()?.state === 'running') await this.put({ state: 'stopped', stopped });
  }

  private mine(): Goal | undefined {
    const goal = this.goals.get(this.latest);
    return goal?.state === 'reached' ? undefined : goal;
  }

  private async turn(): Promise<void> {
    const { turns, spec } = this.mine()!;
    const objective = spec!.objective.split('\n')[0]!;
    const marker = { turn: turns + 1, objective, ...(this.note && { note: this.note }) };
    this.note = undefined;
    const points = spec!.criteria.map((of, at) => `${at + 1}. ${of}`).join('\n');
    const text = `Goal:\n${spec!.objective}\n\nIt is reached when all of this is true:\n${points}`;
    await this.host.begin(this.latest, text, marker);
    await this.put({ turns: marker.turn });
  }

  private async put(patch: Partial<Goal>): Promise<void> {
    const before = this.mine() ?? { turns: 0, used: 0, budget: 0, state: 'draft' as const };
    // An end is only the end until it goes on.
    const { stopped: _stopped, report: _report, ...rest } = before as Goal;
    const revision = (this.goals.get(this.latest)?.revision ?? 0) + 1;
    const goal: Goal = { ...rest, ...patch, threadId: this.latest, revision };
    this.goals.set(this.latest, goal);
    await this.host.changed(this.latest, goal);
  }
}
