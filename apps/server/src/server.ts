import { sep } from 'node:path';

import { MessageInbox, type TurnInbox } from '@deepcode/core';
import {
  isReviewFindingPayload,
  MAX_STEER_CHARS,
  MAX_STEER_WAITING,
  MemoryThreadStore,
  ProtocolInvariantError,
  ProtocolRuntime,
  reviewApplyManyPrompt,
  reviewRevertPrompt,
  type CompletedItemType,
  type ConfigDiagnosticsResult,
  type RuntimeCapabilitiesResult,
  type DiagnosticExportResult,
  type ProtocolEvent,
  type ProtocolRequest,
  type ProtocolResponse,
  type ReviewActionPayload,
  type ReviewActionRequest,
  type ReviewFindingPayload,
  type ThreadSnapshot,
  type ThreadStore,
  type TurnSnapshot,
  type TurnSteerResult,
  type TurnUsage,
  type UsageSummaryResult,
  type UsageUpdatedEvent,
  type WorkspaceDiffParams,
  type WorkspaceDiffResult,
  turnIdOf,
} from '@deepcode/protocol';

import type { Attempts, AttemptsPort } from './attempts.js';
import type { AskedApproval, AttentionQueue } from './attention.js';
import type { ChangeRequests } from './change-requests.js';
import type { Goals, GoalsPort } from './goals.js';
import type { PluginRequests } from './plugin-requests.js';
import type { RewindRequests } from './rewind-requests.js';
import type { SessionMcp } from './session-mcp.js';
import type { SessionMessages, SessionsPort } from './session-messages.js';
import type { SessionJobs } from './session-jobs.js';
import type { WorkspaceRequests } from './workspace-requests.js';
import { RequestValidationError, requiredId, requiredString } from './request-params.js';
import { DEFAULT_PARALLEL_TURNS, TurnSlots } from './turn-slots.js';
import { lastWords } from './turn-text.js';

export interface TurnExecutionItem {
  type: CompletedItemType;
  payload: Record<string, unknown>;
}

export interface TurnExecutionResult {
  items?: TurnExecutionItem[];
  status?: 'completed' | 'failed';
}

export type ReportedUsage = UsageUpdatedEvent['usage'] & { model: string };

export interface TurnExecutionArgs {
  thread: ThreadSnapshot;
  turn: TurnSnapshot;
  input: Record<string, unknown>;
  signal: AbortSignal;
  publishDelta: (itemId: string, delta: string) => void;
  publishReasoning: (itemId: string, delta: string) => void;
  publishToolStarted: (itemId: string, name: string, input: Record<string, unknown>) => void;
  publishToolCompleted: (itemId: string, result: { content: string; isError?: boolean }) => void;
  /** After each request to the model. */
  publishUsage: (usage: ReportedUsage) => void;
  /** What the user writes for this turn while it runs. */
  inbox?: TurnInbox;
  /** The model gets this message with its next request. */
  publishSteered?: (messageId: string, text: string) => void;
  /** Resolves to `always` only when `rule` was offered and the client confirmed it. */
  requestApproval: (
    toolName: string,
    reason: string,
    rule?: string,
    /** Of the tool call it is about. */
    itemId?: string,
    /** The permission mode at this moment. */
    mode?: string,
  ) => Promise<'allow' | 'deny' | 'always'>;
  requestUserInput: (request: {
    question: string;
    options: Array<{ label: string; description: string }>;
    multiSelect?: boolean;
  }) => Promise<string>;
}

export interface TurnExecutor {
  /** It reads the inbox. Without it `turn/steer` is neither served nor advertised. */
  readonly steerable?: boolean;
  execute(args: TurnExecutionArgs): Promise<TurnExecutionResult>;
}

export interface AppServerOptions {
  executor: TurnExecutor;
  store?: ThreadStore;
  now?: () => string;
  newId?: (prefix: 'thread' | 'turn' | 'item') => string;
  newTraceId?: () => string;
  onEvent?: (event: ProtocolEvent) => void;
  onTrace?: (record: AppServerTraceRecord) => void;
  configDiagnostics?: (cwd: string) => Promise<ConfigDiagnosticsResult>;
  runtimeCapabilities?: (cwd: string) => Promise<RuntimeCapabilitiesResult>;
  diagnosticExport?: (cwd: string) => Promise<DiagnosticExportResult>;
  workspaceDiff?: (
    cwd: string,
    scope: Pick<WorkspaceDiffParams, 'base' | 'paths'>,
  ) => Promise<WorkspaceDiffResult>;
  /** Without it `changes/*` is neither served nor advertised. */
  changes?: ChangeRequests;
  /** Without it `rewind/*` is neither served nor advertised. */
  rewind?: RewindRequests;
  /** Without it `jobs/*` is neither served nor advertised, and shells end with their turn. */
  jobs?: SessionJobs;
  /** Without it `mcp/*` is neither served nor advertised, and connections end with their turn. */
  mcp?: SessionMcp;
  /** Without it `plugins/*` is neither served nor advertised. */
  plugins?: PluginRequests;
  /** Without it `workspaces/*` is neither served nor advertised. */
  workspaces?: WorkspaceRequests;
  /** Without it `attempts/*` is neither served nor advertised. */
  attempts?: Attempts;
  /** Without it `goals/*` is neither served nor advertised. */
  goals?: Goals;
  /** Without it `attention/*` is neither served nor advertised, and sends no events. */
  attention?: typeof AttentionQueue;
  /** Without it `usage/summary` is neither served nor advertised. */
  usage?: () => Promise<UsageSummaryResult>;
  /** Keep the workspace containing `cwd`, if any, from being archived. */
  enterWorkspace?: (cwd: string) => Promise<(() => Promise<void>) | undefined>;
  /** Without it no agent can send a message to another session. */
  messages?: SessionMessages;
  /** Read before each turn, so a changed setting needs no restart. Default 4. */
  maxParallelTurns?: () => Promise<unknown>;
}

/** Strictly metadata-only records; no prompt, tool payload, command, or error message. */
export interface AppServerTraceRecord {
  event: string;
  traceId: string;
  protocolRequestId?: string | number;
  method?: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  status?: string;
  code?: string;
  durationMs?: number;
}

interface ActiveTurn {
  threadId: string;
  cwd: string;
  controller: AbortController;
  inbox: MessageInbox;
  task: Promise<void>;
  /** Gives back the place among those that run. Absent without one. */
  release?: () => void;
  /** Clients know that it is over. What is left is to give the session back. */
  ended?: true;
}

type PendingInteraction =
  | {
      kind: 'approval';
      threadId: string;
      turnId: string;
      /** The rule offered with it, if any. */
      rule: string | undefined;
      resolve: (decision: 'allow' | 'deny' | 'always') => void;
    }
  | {
      kind: 'user-input';
      threadId: string;
      turnId: string;
      resolve: (answer: string) => void;
    };

export class AppServer {
  private readonly lifecycle: ProtocolRuntime;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly terminalTransitions = new Map<string, Promise<TurnSnapshot>>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly slots = new TurnSlots();
  private readonly attention?: AttentionQueue;
  private interactionSequence = 0;
  private closing = false;
  private readonly newTraceId: () => string;

  constructor(private readonly options: AppServerOptions) {
    this.newTraceId =
      options.newTraceId ??
      (() => `trace-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    this.attention =
      options.attention &&
      new options.attention(
        (revision) => options.onEvent?.({ type: 'attention.changed', revision }),
        (threadId) => options.goals?.runs(threadId) ?? false,
      );
    this.lifecycle = new ProtocolRuntime({
      store: options.store ?? new MemoryThreadStore(),
      now: options.now,
      newId: options.newId,
      newTraceId: this.newTraceId,
      onEvent: (event) => {
        if (/^turn\.(?:completed|failed|interrupted)$/.test(event.type)) {
          const turn = this.activeTurns.get(turnIdOf(event)!);
          if (turn) turn.ended = true;
        }
        options.onEvent?.(event);
        this.attention?.observe(event, () => this.now());
      },
      configDiagnostics: options.configDiagnostics !== undefined,
      runtimeCapabilities: options.runtimeCapabilities !== undefined,
      diagnosticExport: options.diagnosticExport !== undefined,
      workspaceDiff: options.workspaceDiff !== undefined,
      reviewActions: true,
      reasoningDeltas: true,
      workspaces: options.workspaces !== undefined,
      attempts: options.attempts !== undefined,
      goals: options.goals !== undefined,
      attention: options.attention !== undefined,
      usage: options.usage !== undefined,
      changes: options.changes !== undefined,
      rewind: options.rewind !== undefined,
      jobs: options.jobs !== undefined,
      mcp: options.mcp !== undefined,
      plugins: options.plugins !== undefined,
      steering: options.executor.steerable === true,
    });
    options.messages?.connect(this.sessionsPort());
    options.attempts?.connect(this.attemptsPort());
    options.goals?.connect(this.goalsPort());
  }

  async handle(request: ProtocolRequest): Promise<ProtocolResponse> {
    const traceId = this.newTraceId();
    const startedAt = Date.now();
    this.trace({
      event: 'protocol.request.started',
      traceId,
      protocolRequestId: request.id,
      method: request.method,
    });
    try {
      await this.givenBack(request.params?.threadId);
      const result = await this.dispatch(request, traceId);
      this.trace({
        event: 'protocol.request.completed',
        traceId,
        protocolRequestId: request.id,
        method: request.method,
        status: 'ok',
        durationMs: Date.now() - startedAt,
      });
      return { id: request.id, result };
    } catch (error) {
      const code =
        error instanceof ProtocolInvariantError || (error as Error).name === 'WorkspaceError'
          ? 'invalid_state'
          : error instanceof RequestValidationError
            ? 'invalid_request'
            : 'internal_error';
      this.trace({
        event: 'protocol.request.failed',
        traceId,
        protocolRequestId: request.id,
        method: request.method,
        status: 'error',
        code,
        durationMs: Date.now() - startedAt,
      });
      return {
        id: request.id,
        error: {
          code,
          message: (error as Error).message ?? String(error),
        },
      };
    }
  }

  /** A client that heard of the end of a turn may go on with the session at once. */
  private async givenBack(threadId: unknown): Promise<void> {
    const ended = [...this.activeTurns.values()].filter(
      (turn) => turn.ended && turn.threadId === threadId,
    );
    await Promise.allSettled(ended.map(({ task }) => task));
  }

  async waitForIdle(): Promise<void> {
    await Promise.all([...this.activeTurns.values()].map(({ task }) => task));
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    // Before the turns: what goes on here may still begin or stop one.
    await Promise.all([
      this.options.workspaces?.close(),
      this.options.changes?.close(),
      this.options.attempts?.close(),
      this.options.goals?.close(),
    ]);
    // More than once: one that was just stopped may have begun a turn elsewhere.
    while (this.activeTurns.size)
      await Promise.allSettled([...this.activeTurns.keys()].map((id) => this.stopTurn(id)));
    await Promise.all([
      this.options.goals?.settled(),
      this.options.jobs?.close(),
      this.options.mcp?.close(),
      this.options.plugins?.close(),
    ]);
  }

  private async dispatch(request: ProtocolRequest, traceId: string): Promise<unknown> {
    switch (request.method) {
      case 'thread/rename': {
        if (!this.options.store?.rename)
          throw new RequestValidationError('Journal management is unavailable');
        const title = request.params?.title;
        if (typeof title !== 'string' || title.length > 240)
          throw new RequestValidationError('Invalid session title');
        const threadId = requiredId(request.params, 'threadId');
        await this.options.store.rename(threadId, title);
        this.attention?.rename(threadId, title || undefined);
        return { renamed: true };
      }
      case 'session/snapshots': {
        if (!this.options.store?.fileSnapshots)
          throw new RequestValidationError('Journal snapshots are unavailable');
        return this.options.store.fileSnapshots(
          requiredId(request.params, 'threadId'),
          requiredString(request.params, 'path'),
        );
      }
      case 'initialize':
        return this.lifecycle.initialize();
      case 'runtime/capabilities':
        if (!this.options.runtimeCapabilities) {
          throw new RequestValidationError('Runtime capabilities are not available');
        }
        return this.options.runtimeCapabilities(requiredString(request.params, 'cwd'));
      case 'config/diagnostics':
        if (!this.options.configDiagnostics) {
          throw new RequestValidationError('Configuration diagnostics are not available');
        }
        return this.options.configDiagnostics(requiredString(request.params, 'cwd'));
      case 'diagnostics/export':
        if (!this.options.diagnosticExport) {
          throw new RequestValidationError('Diagnostic export is not available');
        }
        return this.options.diagnosticExport(requiredString(request.params, 'cwd'));
      case 'workspace/diff': {
        if (!this.options.workspaceDiff) {
          throw new RequestValidationError('Workspace diff is not available');
        }
        const thread = await this.lifecycle.resumeThread(requiredId(request.params, 'threadId'));
        return this.options.workspaceDiff(thread.cwd, diffScope(request.params));
      }
      case 'review/apply':
        return this.applyReviewFindings(request.params, traceId);
      case 'review/revert':
        return this.revertReviewAction(request.params, traceId);
      case 'thread/start':
        return this.lifecycle.startThread(requiredString(request.params, 'cwd'), traceId);
      case 'thread/read':
        return this.lifecycle.readThread(requiredId(request.params, 'threadId'));
      case 'thread/resume':
        return this.resumeThread(requiredId(request.params, 'threadId'));
      case 'thread/list':
        return this.lifecycle.listThreads();
      case 'thread/fork':
        return this.lifecycle.forkThread(requiredId(request.params, 'threadId'), traceId);
      case 'thread/archive':
      case 'thread/delete': {
        const threadId = requiredId(request.params, 'threadId');
        const result = await (request.method === 'thread/archive'
          ? this.lifecycle.archiveThread(threadId)
          : this.lifecycle.deleteThread(threadId));
        this.attention?.forget(threadId);
        await Promise.all([
          this.options.jobs?.forget(threadId),
          this.options.mcp?.forget(threadId),
          request.method === 'thread/delete'
            ? this.options.goals?.forget(threadId)
            : this.options.goals?.halt(threadId),
        ]);
        return result;
      }
      case 'thread/claim':
        // Hosts with several clients answer this before it gets here.
        throw new RequestValidationError('This host has a single client');
      case 'turn/start':
        return this.startTurn(request.params, traceId);
      case 'turn/interrupt':
        return this.interruptTurn(request.params);
      case 'turn/steer':
        return this.steerTurn(request.params);
      case 'approval/respond':
        return this.respondToApproval(request.params);
      case 'user-input/respond':
        return this.respondToUserInput(request.params);
      case 'workspaces/list':
      case 'workspaces/create':
      case 'workspaces/status':
      case 'workspaces/archive':
        return handledBy(this.options.workspaces, 'Workspaces are').handle(request, (folder) =>
          this.leaveFolder(folder),
        );
      case 'attempts/start':
      case 'attempts/read':
      case 'attempts/keep':
        return handledBy(this.options.attempts, 'Attempts are').handle(request);
      case 'goals/read':
      case 'goals/draft':
      case 'goals/start':
      case 'goals/stop':
      case 'goals/close':
        return handledBy(this.options.goals, 'Goals are').handle(request);
      case 'mcp/list':
      case 'mcp/reconnect':
        return handledBy(this.options.mcp, 'MCP servers are').handle(
          request,
          async (threadId) => (await this.lifecycle.resumeThread(threadId)).cwd,
        );
      case 'plugins/list':
      case 'plugins/inspect':
      case 'plugins/install':
      case 'plugins/discard':
      case 'plugins/rollback':
      case 'plugins/uninstall':
        return handledBy(this.options.plugins, 'Installing plugins is').handle(request);
      case 'jobs/list':
      case 'jobs/output':
      case 'jobs/stop':
        return handledBy(this.options.jobs, 'Background jobs are').handle(request);
      case 'attention/list':
      case 'attention/ack':
        return handledBy(this.attention, 'The attention queue is').handle(request);
      case 'usage/summary':
        return handledBy(this.options.usage, 'A usage summary is')();
      case 'changes/status':
      case 'changes/commit':
      case 'changes/push':
      case 'changes/github':
      case 'changes/pull-request':
      case 'changes/check-log': {
        const changes = handledBy(this.options.changes, 'Commits and pull requests are');
        const { cwd } = await this.lifecycle.resumeThread(requiredId(request.params, 'threadId'));
        const busy = [...this.activeTurns.values()].map((turn) => turn.cwd);
        return changes.handle(request, cwd, busy);
      }
      case 'rewind/plan':
      case 'rewind/apply':
      case 'rewind/undo': {
        const rewind = handledBy(this.options.rewind, 'Rewinding is');
        const threadId = requiredId(request.params, 'threadId');
        const before = this.options.jobs && (await this.lifecycle.readThread(threadId));
        const result = await rewind.handle(request, [...this.activeTurns.values()]);
        if (request.method !== 'rewind/apply') return result;
        // Whoever goes back wants to go on in another way.
        await this.options.goals?.halt(threadId);
        // How the last turn ended is no news to somebody who goes back to before it.
        this.attention?.forget(threadId);
        if ('thread' in result) {
          const left = new Set(result.thread.turns.map(({ id }) => id));
          const first = before?.turns.find(({ id }) => !left.has(id));
          if (first) await this.options.jobs?.takeBack(threadId, first.startedAt);
        }
        return result;
      }
    }
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  private async resumeThread(threadId: string): Promise<ThreadSnapshot> {
    let thread = await this.lifecycle.resumeThread(threadId);
    const orphaned = thread.turns.find(
      (turn) => turn.status === 'in_progress' && !this.activeTurns.has(turn.id),
    );
    if (orphaned) {
      await this.lifecycle.interruptTurn(threadId, orphaned.id);
      thread = await this.lifecycle.resumeThread(threadId);
    }
    return thread;
  }

  private async applyReviewFindings(
    params: Record<string, unknown>,
    traceId: string,
  ): Promise<TurnSnapshot> {
    const threadId = requiredId(params, 'threadId');
    const findingIds = requiredIds(params, 'findingIds', 20);
    const thread = await this.lifecycle.resumeThread(threadId);
    const findings = new Map<string, ReviewFindingPayload>();
    for (const turn of thread.turns) {
      for (const item of turn.items) {
        if (item.type === 'review_finding' && isReviewFindingPayload(item.payload)) {
          findings.set(item.payload.findingId, item.payload);
        }
      }
    }
    const selected = findingIds.map((findingId) => {
      const finding = findings.get(findingId);
      if (!finding) throw new RequestValidationError(`Review finding not found: ${findingId}`);
      return finding;
    });
    const action: ReviewActionRequest = { kind: 'apply', findingIds };
    return this.startTurn(
      {
        threadId,
        input: { text: reviewApplyManyPrompt(selected), reviewAction: action },
      },
      traceId,
      action,
    );
  }

  private async revertReviewAction(
    params: Record<string, unknown>,
    traceId: string,
  ): Promise<TurnSnapshot> {
    const threadId = requiredId(params, 'threadId');
    const sourceActionId = requiredId(params, 'actionId');
    const thread = await this.lifecycle.resumeThread(threadId);
    const sourceTurn = thread.turns.find((turn) => turn.id === sourceActionId);
    if (!sourceTurn || sourceTurn.status !== 'completed') {
      throw new RequestValidationError(`Completed review action not found: ${sourceActionId}`);
    }
    const sourceAction = sourceTurn.items
      .filter((item) => item.type === 'review_action')
      .map((item) => item.payload)
      .find(isApplyReviewAction);
    if (!sourceAction || sourceAction.actionId !== sourceActionId) {
      throw new RequestValidationError(`Applied review action not found: ${sourceActionId}`);
    }
    const action: ReviewActionRequest = {
      kind: 'revert',
      sourceActionId,
      findingIds: sourceAction.findingIds,
    };
    return this.startTurn(
      {
        threadId,
        input: {
          text: reviewRevertPrompt(sourceActionId, sourceAction.findingIds),
          reviewAction: action,
        },
      },
      traceId,
      action,
    );
  }

  private async startTurn(
    params: Record<string, unknown>,
    traceId: string,
    reviewAction?: ReviewActionRequest,
  ): Promise<TurnSnapshot> {
    const threadId = requiredId(params, 'threadId');
    const input = requiredRecord(params, 'input');
    if (!reviewAction && Object.hasOwn(input, 'reviewAction')) {
      throw new RequestValidationError('reviewAction is reserved for app-server review methods');
    }
    // A client speaks for the user, never for another session or a goal.
    for (const name of ['from', 'goal'])
      if (Object.hasOwn(input, name)) throw new RequestValidationError(`${name} is reserved`);
    return (await this.beginTurn(threadId, input, traceId, reviewAction)).turn;
  }

  /** Resolves once the turn is saved. `over` does when it has ended, and never rejects. */
  private beginTurn(
    threadId: string,
    input: Record<string, unknown>,
    traceId: string,
    reviewAction?: ReviewActionRequest,
  ): Promise<{ turn: TurnSnapshot; over: Promise<void> }> {
    // Admission and all subsequent turn writes share one cross-process lease.
    // Resolve the public acknowledgement only after startTurn has flushed.
    return new Promise((resolve, reject) => {
      let ownedTurnId: string | undefined;
      let finish!: () => void;
      let fail!: (error: unknown) => void;
      const done = {
        promise: new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
        resolve: () => finish(),
        reject: (error: unknown) => fail(error),
      };
      const over = done.promise.catch(() => undefined);
      const run = async () => {
        const thread = await this.lifecycle.resumeThread(threadId);
        const leave = await this.options.enterWorkspace?.(thread.cwd);
        try {
          if (this.closing) throw new ProtocolInvariantError('DeepCode is closing');
          const turn = await this.lifecycle.startTurn(threadId, input, traceId);
          if (reviewAction)
            await this.lifecycle.appendCompletedItem(threadId, turn.id, 'review_action', {
              actionId: turn.id,
              ...reviewAction,
            });
          const controller = new AbortController();
          const active: ActiveTurn = {
            ...{ threadId, cwd: thread.cwd, controller },
            inbox: new MessageInbox(),
            task: done.promise,
          };
          const task = Promise.resolve().then(() => this.executeTurn(thread, turn, input, active));
          ownedTurnId = turn.id;
          this.activeTurns.set(turn.id, active);
          this.attention?.started(thread, turn);
          resolve({ turn, over });
          await task;
        } finally {
          // A stale mark only delays archiving; it must not fail the turn.
          await leave?.().catch(() => undefined);
        }
      };
      void (this.options.store?.withWriter ? this.options.store.withWriter(threadId, run) : run())
        .then(
          () => {
            done.resolve();
          },
          (error) => {
            done.reject(error);
            reject(error);
          },
        )
        .finally(() => {
          if (!ownedTurnId) return;
          this.activeTurns.delete(ownedTurnId);
          this.options.messages?.ended(ownedTurnId);
          // Only still listed when the terminal state could not be saved.
          this.attention?.ended(ownedTurnId, 'failed', this.now());
        });
    });
  }

  private sessionsPort(): SessionsPort {
    const active = (threadId: string) =>
      [...this.activeTurns].find(([, turn]) => turn.threadId === threadId);
    return {
      list: async () => (await this.lifecycle.listThreads()).threads,
      state: (threadId) => {
        const [turnId] = active(threadId) ?? [];
        if (!turnId) return 'idle';
        const asked = [...this.pendingInteractions.values()].some((of) => of.turnId === turnId);
        return asked ? 'waiting for the user' : 'working';
      },
      running: (threadId) => active(threadId)?.[1].task.catch(() => undefined),
      start: async (threadId, input) => {
        const thread = await this.resumeThread(threadId);
        // As the user last had it there. Without, the settings decide.
        const last = [...thread.turns]
          .reverse()
          .map(({ items }) => items.find(({ type }) => type === 'user_message')?.payload)
          .find((payload) => payload?.model || payload?.effort);
        const { turn, over } = await this.beginTurn(
          threadId,
          {
            ...(typeof last?.model === 'string' && { model: last.model }),
            ...(typeof last?.effort === 'string' && { effort: last.effort }),
            ...input,
          },
          this.newTraceId(),
        );
        return { turnId: turn.id, over };
      },
      outcome: async (threadId, turnId) => {
        const thread = await this.lifecycle.resumeThread(threadId);
        const turn = thread.turns.find(({ id }) => id === turnId);
        return { status: turn?.status ?? 'interrupted', answer: turn ? lastWords(turn) : '' };
      },
      stepAside: (turnId) => {
        const turn = this.activeTurns.get(turnId);
        const release = turn?.release;
        if (!release) return async () => undefined;
        delete turn.release;
        release();
        return async (signal) => {
          turn.release = await this.slots.acquire(signal);
        };
      },
    };
  }

  private attemptsPort(): AttemptsPort {
    const { list, state } = this.sessionsPort();
    return {
      threads: list,
      read: (threadId) => this.lifecycle.resumeThread(threadId),
      state,
      open: async (cwd, title) => {
        const { id } = await this.lifecycle.startThread(cwd, this.newTraceId());
        await this.options.store?.rename?.(id, title);
        return id;
      },
      begin: async (threadId, input) => {
        await this.beginTurn(threadId, { ...input }, this.newTraceId());
      },
      stop: async (folder) => {
        const there = [...this.activeTurns].filter(([, { cwd }]) =>
          `${cwd}${sep}`.startsWith(`${folder}${sep}`),
        );
        await Promise.all(there.map(([turnId]) => this.stopTurn(turnId)));
      },
      leave: (folder) => this.leaveFolder(folder),
    };
  }

  private goalsPort(): GoalsPort {
    const active = (threadId: string) =>
      [...this.activeTurns].find(([, turn]) => turn.threadId === threadId);
    return {
      running: (threadId) => active(threadId)?.[1].task.catch(() => undefined),
      begin: async (threadId, input) => {
        await this.resumeThread(threadId);
        return this.beginTurn(threadId, input, this.newTraceId());
      },
      outcome: async (threadId, turnId) =>
        (await this.lifecycle.resumeThread(threadId)).turns.find(({ id }) => id === turnId),
      stop: async (threadId) => {
        const [turnId] = active(threadId) ?? [];
        if (turnId) await this.stopTurn(turnId);
      },
      changed: (threadId, goal) => {
        this.options.onEvent?.({ type: 'goal.changed', threadId, goal });
        // How its last turn ended may be news now.
        if (goal?.state !== 'running') this.attention?.refresh();
      },
    };
  }

  /** Close what sessions keep open there between turns. */
  private async leaveFolder(folder: string): Promise<void> {
    await Promise.all([this.options.jobs?.leave(folder), this.options.mcp?.leave(folder)]);
  }

  /** Resolves when it is over, or rejects if its end could not be saved. */
  private async stopTurn(turnId: string): Promise<void> {
    const active = this.activeTurns.get(turnId);
    active?.controller.abort();
    this.cancelInteractions(turnId);
    await active?.task;
  }

  private steerTurn(params: Record<string, unknown>): TurnSteerResult {
    if (!this.options.executor.steerable)
      throw new RequestValidationError('Messages into a running turn are not available here');
    const threadId = requiredId(params, 'threadId');
    const turnId = requiredId(params, 'turnId');
    const id = requiredId(params, 'messageId');
    const { text } = params;
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_STEER_CHARS)
      throw new RequestValidationError(`text must have 1 to ${MAX_STEER_CHARS} characters`);
    const active = this.activeTurns.get(turnId);
    if (!active || active.controller.signal.aborted) return { accepted: false };
    if (active.threadId !== threadId)
      throw new RequestValidationError(`Turn ${turnId} does not belong to ${threadId}`);
    if (active.inbox.size >= MAX_STEER_WAITING)
      throw new RequestValidationError('Too many messages wait to be read already');
    return { accepted: active.inbox.put({ id, text }) };
  }

  private async interruptTurn(params: Record<string, unknown>): Promise<{ interrupted: boolean }> {
    const threadId = requiredId(params, 'threadId');
    const turnId = requiredId(params, 'turnId');
    const active = this.activeTurns.get(turnId);
    if (!active) return { interrupted: false };
    if (active.threadId !== threadId)
      throw new RequestValidationError(`Turn ${turnId} does not belong to ${threadId}`);
    await this.stopTurn(turnId);
    const thread = await this.lifecycle.resumeThread(threadId);
    return {
      interrupted: thread.turns.find((turn) => turn.id === turnId)?.status === 'interrupted',
    };
  }

  private async executeTurn(
    thread: ThreadSnapshot,
    turn: TurnSnapshot,
    input: Record<string, unknown>,
    active: ActiveTurn,
  ): Promise<void> {
    const { controller, inbox } = active;
    const traceId = turn.traceId ?? this.newTraceId();
    const startedAt = Date.now();
    this.trace({
      event: 'turn.execution.started',
      traceId,
      threadId: thread.id,
      turnId: turn.id,
      status: 'in_progress',
    });
    let used: TurnUsage | undefined;
    try {
      const limit = await this.options.maxParallelTurns?.().catch(() => undefined);
      this.slots.setLimit(
        Number.isInteger(limit) && Number(limit) > 0 ? Number(limit) : DEFAULT_PARALLEL_TURNS,
      );
      // The turn is already on disk, so waiting here cannot lose it.
      active.release = await this.slots.acquire(controller.signal);
      const execution = this.options.executor.execute({
        thread,
        turn,
        input,
        signal: controller.signal,
        inbox,
        publishSteered: (messageId, text) => {
          this.options.onEvent?.({
            type: 'turn.steered',
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            messageId,
            text,
          });
        },
        publishDelta: (itemId, delta) => {
          this.lifecycle.publishDelta({
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            itemId,
            delta,
          });
        },
        publishReasoning: (itemId, delta) => {
          this.lifecycle.publishReasoning({
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            itemId,
            delta,
          });
        },
        publishToolStarted: (itemId, name, input) => {
          this.options.onEvent?.({
            type: 'tool.started',
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            itemId,
            name,
            input,
          });
        },
        publishToolCompleted: (itemId, result) => {
          this.options.onEvent?.({
            type: 'tool.completed',
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            itemId,
            result,
          });
        },
        publishUsage: (usage) => {
          used = addUsage(used, usage);
          this.options.goals?.spent(thread.id, input, usage.inputTokens + usage.outputTokens);
          this.options.onEvent?.({
            type: 'usage.updated',
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            usage,
          });
        },
        requestApproval: (toolName, reason, rule, itemId, mode) =>
          this.requestApproval(traceId, thread.id, turn.id, {
            ...{ toolName, reason, rule, itemId, mode },
          }),
        requestUserInput: (request) => this.requestUserInput(traceId, thread.id, turn.id, request),
      });
      // However it ended, nobody reads what comes now.
      const result = await execution.finally(() => inbox.close());
      if (controller.signal.aborted) {
        await this.finishOnce(turn.id, () =>
          this.lifecycle.interruptTurn(thread.id, turn.id, used),
        );
        this.trace({
          event: 'turn.execution.completed',
          traceId,
          threadId: thread.id,
          turnId: turn.id,
          status: 'interrupted',
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      for (const item of result.items ?? []) {
        await this.lifecycle.appendCompletedItem(thread.id, turn.id, item.type, item.payload);
      }
      if (result.status === 'failed') {
        await this.finishOnce(turn.id, () => this.lifecycle.failTurn(thread.id, turn.id, used));
        this.trace({
          event: 'turn.execution.completed',
          traceId,
          threadId: thread.id,
          turnId: turn.id,
          status: 'failed',
          durationMs: Date.now() - startedAt,
        });
      } else {
        await this.finishOnce(turn.id, () => this.lifecycle.completeTurn(thread.id, turn.id, used));
        this.trace({
          event: 'turn.execution.completed',
          traceId,
          threadId: thread.id,
          turnId: turn.id,
          status: 'completed',
          durationMs: Date.now() - startedAt,
        });
      }
    } catch (error) {
      if (controller.signal.aborted || (error as Error).name === 'AbortError') {
        await this.finishOnce(turn.id, () =>
          this.lifecycle.interruptTurn(thread.id, turn.id, used),
        );
      } else {
        await this.lifecycle.appendCompletedItem(thread.id, turn.id, 'error', {
          message: (error as Error).message ?? String(error),
        });
        await this.finishOnce(turn.id, () => this.lifecycle.failTurn(thread.id, turn.id, used));
      }
      const interrupted = controller.signal.aborted || (error as Error).name === 'AbortError';
      this.trace({
        event: interrupted ? 'turn.execution.completed' : 'turn.execution.failed',
        traceId,
        threadId: thread.id,
        turnId: turn.id,
        status: interrupted ? 'interrupted' : 'failed',
        code: errorCode(error),
        durationMs: Date.now() - startedAt,
      });
    } finally {
      active.release?.();
      this.cancelInteractions(turn.id);
    }
  }

  private requestApproval(
    traceId: string,
    threadId: string,
    turnId: string,
    { itemId, ...asked }: AskedApproval & { itemId?: string },
  ): Promise<'allow' | 'deny' | 'always'> {
    const requestId = this.nextInteractionId();
    const response = new Promise<'allow' | 'deny' | 'always'>((resolve) => {
      this.pendingInteractions.set(requestId, {
        kind: 'approval',
        threadId,
        turnId,
        rule: asked.rule,
        resolve,
      });
    });
    this.options.onEvent?.({
      type: 'approval.requested',
      traceId,
      threadId,
      turnId,
      requestId,
      ...(itemId !== undefined && { itemId }),
      ...asked,
    });
    this.attention?.approval(requestId, turnId, this.now(), asked);
    return response;
  }

  private requestUserInput(
    traceId: string,
    threadId: string,
    turnId: string,
    request: {
      question: string;
      options: Array<{ label: string; description: string }>;
      multiSelect?: boolean;
    },
  ): Promise<string> {
    const requestId = this.nextInteractionId();
    const response = new Promise<string>((resolve) => {
      this.pendingInteractions.set(requestId, {
        kind: 'user-input',
        threadId,
        turnId,
        resolve,
      });
    });
    this.options.onEvent?.({
      type: 'user-input.requested',
      traceId,
      threadId,
      turnId,
      requestId,
      ...request,
    });
    this.attention?.question(requestId, turnId, this.now(), request);
    return response;
  }

  private respondToApproval(params: Record<string, unknown>): { accepted: true } {
    const interaction = this.requireInteraction(params, 'approval');
    const decision = requiredString(params, 'decision');
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'always') {
      throw new RequestValidationError('decision is invalid');
    }
    this.settleInteraction(requiredId(params, 'requestId'));
    // Only a client that showed the rule can send it back.
    const confirmed = interaction.rule !== undefined && params.rule === interaction.rule;
    interaction.resolve(decision === 'always' && !confirmed ? 'allow' : decision);
    return { accepted: true };
  }

  private respondToUserInput(params: Record<string, unknown>): { accepted: true } {
    const interaction = this.requireInteraction(params, 'user-input');
    const answer = requiredString(params, 'answer');
    this.settleInteraction(requiredId(params, 'requestId'));
    interaction.resolve(answer);
    return { accepted: true };
  }

  private requireInteraction<K extends PendingInteraction['kind']>(
    params: Record<string, unknown>,
    kind: K,
  ): Extract<PendingInteraction, { kind: K }> {
    const requestId = requiredId(params, 'requestId');
    const threadId = requiredId(params, 'threadId');
    const turnId = requiredId(params, 'turnId');
    const interaction = this.pendingInteractions.get(requestId);
    if (!interaction || interaction.kind !== kind) {
      throw new RequestValidationError(`Pending ${kind} request not found: ${requestId}`);
    }
    if (interaction.threadId !== threadId || interaction.turnId !== turnId) {
      throw new RequestValidationError(
        `Request ${requestId} does not belong to ${threadId}/${turnId}`,
      );
    }
    return interaction as Extract<PendingInteraction, { kind: K }>;
  }

  private cancelInteractions(turnId: string): void {
    for (const [requestId, interaction] of this.pendingInteractions) {
      if (interaction.turnId !== turnId) continue;
      this.settleInteraction(requestId);
      if (interaction.kind === 'approval') interaction.resolve('deny');
      else interaction.resolve('');
    }
  }

  private settleInteraction(requestId: string): void {
    this.pendingInteractions.delete(requestId);
    this.attention?.answered(requestId);
  }

  private nextInteractionId(): string {
    return `request-${Date.now().toString(36)}-${++this.interactionSequence}`;
  }

  private trace(record: AppServerTraceRecord): void {
    try {
      this.options.onTrace?.(record);
    } catch {
      // Observability must never change protocol or execution behavior.
    }
  }

  private finishOnce(
    turnId: string,
    transition: () => Promise<TurnSnapshot>,
  ): Promise<TurnSnapshot> {
    const existing = this.terminalTransitions.get(turnId);
    if (existing) return existing;
    const pending = transition();
    this.terminalTransitions.set(turnId, pending);
    const cleanup = () => {
      if (this.terminalTransitions.get(turnId) === pending) {
        this.terminalTransitions.delete(turnId);
      }
    };
    void pending.then(cleanup, cleanup);
    return pending;
  }
}

function addUsage(sum: TurnUsage | undefined, usage: ReportedUsage): TurnUsage {
  const models = [...(sum?.models ?? [])];
  const at = models.findIndex(({ model }) => model === usage.model);
  const before = models[at];
  models.splice(at < 0 ? models.length : at, 1, {
    model: usage.model,
    inputTokens: (before?.inputTokens ?? 0) + usage.inputTokens,
    cacheReadTokens: (before?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
    outputTokens: (before?.outputTokens ?? 0) + usage.outputTokens,
    reasoningTokens: (before?.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0),
  });
  return {
    models,
    contextTokens: usage.aside ? (sum?.contextTokens ?? 0) : usage.inputTokens + usage.outputTokens,
  };
}

function diffScope({
  base,
  paths,
}: Record<string, unknown>): Pick<WorkspaceDiffParams, 'base' | 'paths'> {
  if (base !== undefined && base !== 'HEAD' && base !== 'start')
    throw new RequestValidationError('base must be HEAD or start');
  if (paths === undefined) return { base };
  if (!Array.isArray(paths) || paths.length > 100 || paths.some((path) => typeof path !== 'string'))
    throw new RequestValidationError('paths must be up to 100 paths');
  return { base, paths: paths as string[] };
}

/** For methods that only some hosts serve. The others do not advertise them. */
function handledBy<T>(handler: T | undefined, what: string): T {
  if (!handler) throw new RequestValidationError(`${what} not available`);
  return handler;
}

function errorCode(error: unknown): string {
  if (error instanceof ProtocolInvariantError) return 'invalid_state';
  if (error instanceof RequestValidationError) return 'invalid_request';
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  return 'internal_error';
}

function requiredRecord(params: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = params[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RequestValidationError(`${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredIds(params: Record<string, unknown>, key: string, maximum: number): string[] {
  const value = params[key];
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum) {
    throw new RequestValidationError(`${key} must contain between 1 and ${maximum} ids`);
  }
  const ids = value.map((entry) => {
    if (typeof entry !== 'string' || !/^[a-zA-Z0-9._-]{1,200}$/.test(entry)) {
      throw new RequestValidationError(`${key} contains an invalid id`);
    }
    return entry;
  });
  if (new Set(ids).size !== ids.length) {
    throw new RequestValidationError(`${key} must not contain duplicate ids`);
  }
  return ids;
}

function isApplyReviewAction(value: Record<string, unknown>): value is ReviewActionPayload & {
  kind: 'apply';
} {
  return (
    value.kind === 'apply' &&
    typeof value.actionId === 'string' &&
    Array.isArray(value.findingIds) &&
    value.findingIds.length > 0 &&
    value.findingIds.length <= 20 &&
    new Set(value.findingIds).size === value.findingIds.length &&
    value.findingIds.every(
      (findingId) => typeof findingId === 'string' && /^[a-zA-Z0-9._-]{1,200}$/.test(findingId),
    )
  );
}
