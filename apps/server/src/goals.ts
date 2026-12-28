// Goals: what a session is to reach, confirmed by the user before work begins,
// and the turns that go on until it is, or until something stops them.
// Decision: docs/adr/0023-goals.md

import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  replaceFile,
  stillRuns,
  thisProcess,
  type Mode,
  type ProcessId,
  type ToolHandler,
  type ToolResult,
} from '@deepcode/core';
import {
  GOAL_LIMITS,
  goalTurn,
  reachedLimit,
  ProtocolInvariantError,
  type Goal,
  type GoalReport,
  type GoalResult,
  type GoalSpec,
  type GoalStop,
  type GoalTurn,
  type ProtocolRequest,
  type TurnInput,
  type TurnSnapshot,
} from '@deepcode/protocol';

import { requiredId, RequestValidationError } from './request-params.js';
import { unless, USERS_FIRST_MS, whenFree } from './when-free.js';

/** Turns without any work, one after the other, before it stops. */
const IDLE_TURNS = 2;
/** A turn that ended at one of its own limits has not failed. */
const MODES: ReadonlySet<unknown> = new Set<Mode>([
  ...(['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as const),
]);
/** Of what the agent says about it. */
const MAX_TEXT = 2_000;

/** What this needs from the server. */
export interface GoalsPort {
  /** Resolves when the turn that runs there is over. Undefined if none does. */
  running(threadId: string): Promise<void> | undefined;
  begin(
    threadId: string,
    input: Record<string, unknown>,
  ): Promise<{ turn: TurnSnapshot; over: Promise<void> }>;
  outcome(threadId: string, turnId: string): Promise<TurnSnapshot | undefined>;
  /** Stops the turn that runs there, and resolves when it is over. */
  stop(threadId: string): Promise<void>;
  /** Every change goes through here. */
  changed(threadId: string, goal: Goal | undefined): void;
}

/** What a turn gets because of the goal of its session. */
export interface TurnGoal {
  tools: ToolHandler[];
  /** Ends the system prompt. */
  prompt?: string;
  /** For this turn. Nothing it starts can use more. */
  tokens?: number;
}

/** The goal as it is on disk. */
type Kept = Goal & {
  /** The process whose turns these are, while it runs. */
  owner?: ProcessId;
};

interface Drive {
  controller: AbortController;
  over: Promise<void>;
  /** Whether the goal on disk says that it runs. */
  going: boolean;
  /** What the agent said in the turn that runs now. */
  report?: { turnId: string; blocked: boolean; report: GoalReport };
}

/** Something the model did wrong, in words for the model. */
class Refusal extends Error {}

/** Answers `goals/*`. Like the others, passed in by the host that serves it. */
export class Goals {
  private host?: GoalsPort;
  /** Those that this process works towards. */
  private readonly drives = new Map<string, Drive>();
  /** One change after another. */
  private readonly saving = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(
    /** The data directory of DeepCode. */
    private readonly home: string,
    private readonly usersFirstMs = USERS_FIRST_MS,
  ) {}

  connect(host: GoalsPort): void {
    this.host = host;
  }

  async handle({ method, params }: ProtocolRequest): Promise<GoalResult> {
    const threadId = requiredId(params, 'threadId');
    if (method === 'goals/start') return this.start(threadId, params);
    if (method === 'goals/draft') return this.draft(threadId);
    if (method === 'goals/close') return this.finish(threadId, params.reached === true);
    if (method === 'goals/stop') await this.halt(threadId);
    const goal = await this.now(threadId);
    return goal ? { goal: shown(goal) } : {};
  }

  /** The turn asks, before it runs. Nothing if it has to do with no goal. */
  async turn(
    threadId: string,
    turnId: string,
    input: Record<string, unknown>,
  ): Promise<TurnGoal | undefined> {
    const kept = await this.now(threadId);
    if (!kept) return undefined;
    if (goalTurn(input)) {
      if (kept.state !== 'running' || !kept.spec) throw new Error('The goal does not run any more');
      return {
        tools: [this.reportTool(threadId, turnId, kept.spec)],
        // Never 0: that would be no limit that anybody understands.
        tokens: Math.max(1, kept.budget - kept.used),
      };
    }
    if (kept.state !== 'draft') return undefined;
    return { tools: [this.proposeTool(threadId)], prompt: DRAFT_PROMPT };
  }

  /** One request to the model is over. */
  spent(threadId: string, input: Record<string, unknown>, tokens: number): void {
    if (goalTurn(input))
      void this.change(threadId, (goal) => goal && { ...goal, used: goal.used + tokens }).catch(
        // Nobody would know what it costs.
        () => this.halt(threadId, 'failed').catch(() => undefined),
      );
  }

  /** Whether the end of a turn there is only the end of a step. */
  runs(threadId: string): boolean {
    return this.drives.get(threadId)?.going ?? false;
  }

  /** The user goes on without it, for instance by going back to an earlier message. */
  async halt(threadId: string, by: GoalStop = 'user'): Promise<void> {
    const drive = this.drives.get(threadId);
    if (!drive) return;
    drive.controller.abort(new Error('stopped'));
    // First, so that its reason stands whatever comes of the rest.
    await this.stopped(threadId, by).finally(() => this.port.stop(threadId));
    await drive.over;
  }

  /** The session is gone, and its goal with it. */
  async forget(threadId: string): Promise<void> {
    await this.halt(threadId);
    await this.change(threadId, () => undefined);
  }

  /** Begins nothing more, and says so in the goals. The turns are for the server to stop. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(
      [...this.drives].map(async ([threadId, { controller }]) => {
        controller.abort(new Error('closed'));
        await this.stopped(threadId, 'closed');
      }),
    );
  }

  /** Resolves when all that was used is on disk. For when the turns are over. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.drives.values()].map(({ over }) => over));
    await Promise.allSettled(this.saving.values());
  }

  private get port(): GoalsPort {
    if (!this.host) throw new Error('Goals have no server');
    return this.host;
  }

  /** From now on, the agent of the session can propose a spec. */
  private async draft(threadId: string): Promise<GoalResult> {
    this.refuseRunning(threadId, 'Stop the goal before you change it');
    const goal = await this.change(threadId, (before) => ({
      ...withoutEnd(this.mine(before)),
      state: 'draft',
    }));
    return { goal };
  }

  private async start(threadId: string, params: Record<string, unknown>): Promise<GoalResult> {
    const spec = specOf(params.spec, (message) => new RequestValidationError(message));
    const input = turnOptions(params.input);
    if (!MODES.has(input.mode))
      throw new RequestValidationError(
        input.mode === 'plan' ? 'Nothing can be done in plan mode' : 'input.mode is required',
      );
    const { tokens, note } = params;
    if (!Number.isSafeInteger(tokens) || (tokens as number) < 1)
      throw new RequestValidationError('tokens must be a whole number above 0');
    if (note !== undefined && (typeof note !== 'string' || note.length > GOAL_LIMITS.note))
      throw new RequestValidationError(`note must have up to ${GOAL_LIMITS.note} characters`);
    this.refuseRunning(threadId, 'The goal runs already');
    if (this.closed) throw new ProtocolInvariantError('DeepCode is closing');
    const controller = new AbortController();
    let begin!: () => void;
    const saved = new Promise<void>((resolve) => (begin = resolve));
    const drive: Drive = {
      controller,
      going: false,
      over: saved
        .then(() => this.run(threadId, controller.signal, (note as string)?.trim() || undefined))
        // Until it says why it stopped, it is not over.
        .then(async () => void (await this.saving.get(threadId)))
        .finally(() => this.drives.delete(threadId)),
    };
    // From here on another request finds it running.
    this.drives.set(threadId, drive);
    try {
      const goal = await this.change(threadId, (before) => {
        const mine = withoutEnd(this.mine(before));
        const budget = mine.used + (tokens as number);
        return { ...mine, state: 'running', spec, input, budget, owner: thisProcess() };
      });
      begin();
      return { goal };
    } catch (error) {
      controller.abort(error);
      begin();
      await drive.over;
      throw error;
    }
  }

  private async finish(threadId: string, reached: boolean): Promise<GoalResult> {
    this.refuseRunning(threadId, 'Stop the goal first');
    const goal = await this.change(threadId, (before) => {
      if (before?.state === 'running') this.mine(before);
      if (!before || !reached) return undefined;
      if (before.state === 'draft')
        throw new ProtocolInvariantError('The goal has not been started');
      return { ...before, state: 'reached' };
    });
    return goal ? { goal } : {};
  }

  private refuseRunning(threadId: string, message: string): void {
    if (this.drives.has(threadId)) throw new ProtocolInvariantError(message);
  }

  /** What there is to go on with, or a new one. */
  private mine(before: Kept | undefined): Kept {
    if (before?.state === 'running')
      throw new ProtocolInvariantError('Another DeepCode on this computer works towards this goal');
    // A goal that was reached is history. The next one starts at 0.
    if (before && before.state !== 'reached') return before;
    return { threadId: '', revision: 0, state: 'draft', turns: 0, used: 0, budget: 0 };
  }

  /** One turn after another. Never rejects: whatever happens is in the goal. */
  private async run(threadId: string, signal: AbortSignal, note?: string): Promise<void> {
    let idle = 0;
    try {
      for (let first = true; ; first = false) {
        signal.throwIfAborted();
        if (!first) await unless(signal, sleep(this.usersFirstMs));
        const goal = await this.now(threadId);
        if (goal?.state !== 'running' || !goal.spec) return;
        if (goal.used >= goal.budget) return await this.stopped(threadId, 'budget');
        const objective = goal.spec.objective.split('\n')[0]!;
        const marker: GoalTurn = { turn: goal.turns + 1, objective, ...(note && { note }) };
        const text = turnText(goal, goal.spec, marker, first, idle > 0);
        const { turn, over } = await whenFree(
          () => this.port.running(threadId),
          () => this.port.begin(threadId, { ...goal.input, text, goal: marker }),
          signal,
          this.usersFirstMs,
        );
        note = undefined;
        try {
          // Whoever stopped it did not see this turn yet.
          signal.throwIfAborted();
          await this.change(threadId, (now) => now && { ...now, turns: marker.turn });
        } catch (error) {
          await this.port.stop(threadId);
          throw error;
        }
        await over;
        if (signal.aborted) return;
        const ended = await this.port.outcome(threadId, turn.id);
        const said = this.drives.get(threadId)?.report;
        const report = said?.turnId === turn.id ? said : undefined;
        if (!ended || ended.status === 'interrupted') return await this.stopped(threadId, 'user');
        const more = reachedLimit(ended);
        if (ended.status === 'failed' && !more)
          return await this.stopped(threadId, 'failed', failureOf(ended));
        if (report) {
          const state = report.blocked ? 'blocked' : 'reported';
          await this.change(threadId, (now) => halted(now, { state, report: report.report }));
          return;
        }
        // One that reached a limit had enough to do.
        idle = more || worked(ended) ? 0 : idle + 1;
        if (idle >= IDLE_TURNS) return await this.stopped(threadId, 'idle');
      }
    } catch (error) {
      if (signal.aborted) return;
      await this.stopped(threadId, 'failed', (error as Error).message).catch(() => undefined);
    }
  }

  private async stopped(threadId: string, by: GoalStop, message?: string): Promise<void> {
    await this.change(threadId, (now) =>
      now?.state === 'running'
        ? halted(now, { state: 'stopped', stopped: { by, ...(message && { message }) } })
        : now,
    );
  }

  private proposeTool(threadId: string): ToolHandler {
    return tool(
      {
        name: 'GoalPropose',
        description:
          'Show the user a proposal for the goal of this session. They can change it, and start the work with a budget they set. Call it again with all fields to replace the proposal.',
        inputSchema: {
          type: 'object',
          properties: {
            objective: {
              type: 'string',
              description: `What is to be reached and why, in plain words. Up to ${GOAL_LIMITS.objective} characters.`,
            },
            criteria: {
              type: 'array',
              items: { type: 'string' },
              description: `What has to be true in the end: 1 to ${GOAL_LIMITS.criteria} statements that somebody else can check, with the command or the place to look at if there is one. Up to ${GOAL_LIMITS.criterion} characters each.`,
            },
            bounds: {
              type: 'string',
              description: 'What is not part of it, and what has to stay as it is.',
            },
          },
          required: ['objective', 'criteria'],
        },
      },
      async (input) => {
        const spec = specOf(input, (message) => new Refusal(message));
        await this.change(threadId, (now) => {
          if (now?.state !== 'draft') throw new Refusal('The user decides about the goal already.');
          return { ...now, spec };
        });
        return 'The user sees the proposal next to the conversation. End your turn now, without starting the work. Tell them in a sentence or two what you were not sure about.';
      },
    );
  }

  private reportTool(threadId: string, turnId: string, { criteria }: GoalSpec): ToolHandler {
    return tool(
      {
        name: 'GoalReport',
        description:
          'Say how the goal of this session stands, and stop working towards it. Use "done" only when you have checked every criterion in this session and it holds. Use "blocked" when you can not go on without the user: a decision, access, or something that contradicts the goal. Do not call it to report progress.',
        inputSchema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['done', 'blocked'] },
            summary: {
              type: 'string',
              description: 'What was done. If blocked: exactly what you need from the user.',
            },
            checks: {
              type: 'array',
              description: 'One for each criterion. Required for "done".',
              items: {
                type: 'object',
                properties: {
                  criterion: { type: 'integer', description: 'Its number. The first is 1.' },
                  met: { type: 'boolean' },
                  evidence: {
                    type: 'string',
                    description: 'What shows it, such as the command you ran and its result.',
                  },
                },
                required: ['criterion', 'met', 'evidence'],
              },
            },
          },
          required: ['status', 'summary'],
        },
      },
      async (input) => {
        const drive = this.drives.get(threadId);
        if (!drive) throw new Refusal('The goal does not run any more.');
        const blocked = input.status === 'blocked';
        if (!blocked && input.status !== 'done')
          throw new Refusal('status must be "done" or "blocked".');
        const summary = short(input.summary);
        if (!summary) throw new Refusal('summary is required.');
        const checks = checksOf(input.checks, criteria.length);
        const open = checks.flatMap(({ met, evidence }, at) => (met && evidence ? [] : [at + 1]));
        if (!blocked && open.length)
          throw new Refusal(
            `"done" needs met: true and evidence for every criterion. Missing: ${open.join(', ')}. Go on with the work, or report "blocked".`,
          );
        drive.report = { turnId, blocked, report: { summary, checks } };
        return 'Noted. End your turn now with a short message for the user. They check it and decide.';
      },
    );
  }

  /** After the changes that are on their way. */
  private async now(threadId: string): Promise<Kept | undefined> {
    await this.saving.get(threadId);
    return this.load(threadId);
  }

  private async load(threadId: string): Promise<Kept | undefined> {
    let text: string;
    try {
      text = await readFile(this.path(threadId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const { version, goal } = JSON.parse(text) as { version?: unknown; goal?: Kept };
    if (version !== 1 || !goal) throw new Error(`Unreadable goal: ${this.path(threadId)}`);
    if (goal.state !== 'running' || this.runs(threadId)) return goal;
    // Whoever worked towards it may be gone. Nobody goes on in their place.
    const elsewhere = goal.owner && goal.owner.pid !== process.pid && stillRuns(goal.owner);
    return elsewhere ? goal : halted(goal, { state: 'stopped', stopped: { by: 'closed' } });
  }

  /** Read, change, save and tell. Undefined takes it away. Resolves to what clients see. */
  private change(
    threadId: string,
    change: (goal: Kept | undefined) => Kept | undefined,
  ): Promise<Goal | undefined> {
    const work = async (): Promise<Goal | undefined> => {
      const before = await this.load(threadId);
      const after = change(before);
      if (after === before) return before && shown(before);
      const path = this.path(threadId);
      if (!after) {
        await rm(path, { force: true });
        this.port.changed(threadId, undefined);
        return undefined;
      }
      const goal: Kept = { ...after, threadId, revision: (before?.revision ?? 0) + 1 };
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await replaceFile(path, `${JSON.stringify({ version: 1, goal }, null, 2)}\n`);
      const drive = this.drives.get(threadId);
      if (drive) drive.going = goal.state === 'running';
      this.port.changed(threadId, shown(goal));
      return shown(goal);
    };
    const done = (this.saving.get(threadId) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => undefined);
    this.saving.set(threadId, settled);
    void settled.then(() => {
      if (this.saving.get(threadId) === settled) this.saving.delete(threadId);
    });
    return done;
  }

  private path(threadId: string): string {
    return join(this.home, 'goals', `${threadId}.json`);
  }
}

const DRAFT_PROMPT = `The user wants to agree on a goal for this session before any work begins. Find out what they want: read what you need in the project, and use AskUserQuestion for what only they can decide. Then call GoalPropose with a goal whose criteria somebody else could check. Prefer a few that matter over many, and name the command that shows it where there is one. Do not start the work. If the user turns to something else instead, do that.`;

function turnText(
  { used, budget }: Goal,
  { objective, criteria, bounds }: GoalSpec,
  { turn, note }: GoalTurn,
  first: boolean,
  idle: boolean,
): string {
  return [
    turn === 1
      ? 'Work towards this goal. The user has confirmed it.'
      : `Go on with the goal.${first ? ' The user has confirmed it as it is now.' : ''}`,
    idle && 'Your last turn did no work and did not call GoalReport. Do one of the two now.',
    `Goal:\n${objective}`,
    `It is reached when all of this is true:\n${criteria.map((of, at) => `${at + 1}. ${of}`).join('\n')}`,
    bounds && `Not part of it, or to be left as it is:\n${bounds}`,
    note && `The user adds:\n${note}`,
    `You work in several turns, and the next one comes by itself: do not ask whether to go on. All of them together can use about ${budget - used} more tokens. When you have checked every criterion and it holds, or when you can not go on without the user, call GoalReport.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** What clients see. */
function shown({ owner: _owner, ...goal }: Kept): Goal {
  return goal;
}

function withoutEnd({ report: _report, stopped: _stopped, ...goal }: Kept): Kept {
  return goal;
}

/** It runs no more. */
function halted<T extends Kept | undefined>(goal: T, end: Partial<Kept>): T {
  if (!goal) return goal;
  const { owner: _owner, ...rest } = goal;
  return { ...rest, ...end } as T;
}

/** What `turn/start` takes besides the text. */
function turnOptions(value: unknown): Omit<TurnInput, 'text'> {
  const { mode, model, effort } = (value ?? {}) as Record<string, unknown>;
  const given = Object.entries({ mode, model, effort }).filter(([, of]) => of !== undefined);
  if (given.some(([, of]) => typeof of !== 'string'))
    throw new RequestValidationError('mode, model and effort must be text');
  return Object.fromEntries(given);
}

function specOf(value: unknown, refuse: (message: string) => Error): GoalSpec {
  const { objective, criteria, bounds } = (value ?? {}) as Record<string, unknown>;
  const text = (of: unknown, name: string, limit: number): string => {
    if (typeof of !== 'string' || !of.trim()) throw refuse(`${name} is required`);
    if (of.length > limit) throw refuse(`${name} must have up to ${limit} characters`);
    return of.trim();
  };
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > GOAL_LIMITS.criteria)
    throw refuse(`criteria must be a list of 1 to ${GOAL_LIMITS.criteria}`);
  return {
    objective: text(objective, 'objective', GOAL_LIMITS.objective),
    criteria: criteria.map((of) => text(of, 'Each criterion', GOAL_LIMITS.criterion)),
    ...(typeof bounds === 'string' &&
      bounds.trim() && { bounds: text(bounds, 'bounds', GOAL_LIMITS.bounds) }),
  };
}

/** In the order of the criteria, whatever the model left out or said twice. */
function checksOf(value: unknown, count: number): GoalReport['checks'] {
  const given = (Array.isArray(value) ? value : []) as Array<Record<string, unknown>>;
  const last = [...given].reverse();
  return Array.from({ length: count }, (_, at) => {
    const check = last.find((of) => of?.criterion === at + 1);
    return { met: check?.met === true, evidence: short(check?.evidence) };
  });
}

function short(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

/** Whether the agent did anything but talk. */
function worked({ items }: TurnSnapshot): boolean {
  return items.some(({ type }) => type === 'tool_result');
}

/** What the user is told. Errors with a severity are remarks about the turn, not its end. */
function failureOf({ items }: TurnSnapshot): string | undefined {
  const message = items
    .filter(({ type, payload }) => type === 'error' && payload.severity === undefined)
    .at(-1)?.payload.message;
  return typeof message === 'string' ? message : undefined;
}

function tool(
  definition: ToolHandler['definition'],
  work: (input: Record<string, unknown>) => Promise<string>,
): ToolHandler {
  return {
    name: definition.name,
    definition,
    execute: async (input): Promise<ToolResult> => {
      try {
        return { content: await work(input) };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return { content: `Error: ${error.message}`, isError: true };
      }
    },
  };
}
