import {
  isReviewFindingPayload,
  MemoryThreadStore,
  ProtocolInvariantError,
  ProtocolRuntime,
  reviewApplyManyPrompt,
  reviewRevertPrompt,
  threadTitle,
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
  type WorkspaceArchiveResult,
  type WorkspaceCreateParams,
  type WorkspaceDiffResult,
  type WorkspaceRecord,
  type WorkspaceStatusResult,
} from '@deepcode/protocol';

import type { AttentionQueue } from './attention.js';
import { DEFAULT_PARALLEL_TURNS, TurnSlots } from './turn-slots.js';

export interface TurnExecutionItem {
  type: CompletedItemType;
  payload: Record<string, unknown>;
}

export interface TurnExecutionResult {
  items?: TurnExecutionItem[];
  status?: 'completed' | 'failed';
}

export interface TurnExecutionArgs {
  thread: ThreadSnapshot;
  turn: TurnSnapshot;
  input: Record<string, unknown>;
  signal: AbortSignal;
  publishDelta: (itemId: string, delta: string) => void;
  publishReasoning: (itemId: string, delta: string) => void;
  publishToolStarted: (itemId: string, name: string, input: Record<string, unknown>) => void;
  publishToolCompleted: (itemId: string, result: { content: string; isError?: boolean }) => void;
  publishUsage: (usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
  }) => void;
  requestApproval: (toolName: string, reason: string) => Promise<'allow' | 'deny' | 'always'>;
  requestUserInput: (request: {
    question: string;
    options: Array<{ label: string; description: string }>;
    multiSelect?: boolean;
  }) => Promise<string>;
}

export interface TurnExecutor {
  execute(args: TurnExecutionArgs): Promise<TurnExecutionResult>;
}

/** Parallel workspaces, as the server needs them. Core's manager implements it. */
export interface WorkspaceService {
  list(): Promise<WorkspaceRecord[]>;
  create(params: WorkspaceCreateParams): Promise<WorkspaceRecord>;
  status(workspaceId: string): Promise<WorkspaceStatusResult>;
  archive(workspaceId: string): Promise<WorkspaceArchiveResult>;
  close(): Promise<void>;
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
  workspaceDiff?: (cwd: string) => Promise<WorkspaceDiffResult>;
  /** Without it `workspaces/*` is neither served nor advertised. */
  workspaces?: WorkspaceService;
  /** Without it `attention/*` is neither served nor advertised, and sends no events. */
  attention?: typeof AttentionQueue;
  /** Keep the workspace containing `cwd`, if any, from being archived. */
  enterWorkspace?: (cwd: string) => Promise<(() => Promise<void>) | undefined>;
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
  controller: AbortController;
  task: Promise<void>;
}

type PendingInteraction =
  | {
      kind: 'approval';
      threadId: string;
      turnId: string;
      resolve: (decision: 'allow' | 'deny' | 'always') => void;
    }
  | {
      kind: 'user-input';
      threadId: string;
      turnId: string;
      resolve: (answer: string) => void;
    };

class RequestValidationError extends Error {}

export class AppServer {
  private readonly lifecycle: ProtocolRuntime;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly terminalTransitions = new Map<string, Promise<TurnSnapshot>>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly slots = new TurnSlots();
  private readonly attention?: AttentionQueue;
  private interactionSequence = 0;
  private readonly newTraceId: () => string;

  constructor(private readonly options: AppServerOptions) {
    this.newTraceId =
      options.newTraceId ??
      (() => `trace-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    this.attention =
      options.attention &&
      new options.attention((revision) =>
        options.onEvent?.({ type: 'attention.changed', revision }),
      );
    this.lifecycle = new ProtocolRuntime({
      store: options.store ?? new MemoryThreadStore(),
      now: options.now,
      newId: options.newId,
      newTraceId: this.newTraceId,
      onEvent: (event) => {
        options.onEvent?.(event);
        this.trackOutcome(event);
      },
      configDiagnostics: options.configDiagnostics !== undefined,
      runtimeCapabilities: options.runtimeCapabilities !== undefined,
      diagnosticExport: options.diagnosticExport !== undefined,
      workspaceDiff: options.workspaceDiff !== undefined,
      reviewActions: true,
      reasoningDeltas: true,
      workspaces: options.workspaces !== undefined,
      attention: options.attention !== undefined,
    });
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

  async waitForIdle(): Promise<void> {
    await Promise.all([...this.activeTurns.values()].map(({ task }) => task));
  }

  async shutdown(): Promise<void> {
    const active = [...this.activeTurns.entries()];
    await Promise.all(
      active.map(async ([turnId, turn]) => {
        turn.controller.abort();
        this.cancelInteractions(turnId);
        await turn.task;
      }),
    );
    await Promise.allSettled(active.map(([, { task }]) => task));
    await this.options.workspaces?.close();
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
        return this.options.workspaceDiff(thread.cwd);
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
        return result;
      }
      case 'turn/start':
        return this.startTurn(request.params, traceId);
      case 'turn/interrupt':
        return this.interruptTurn(request.params);
      case 'approval/respond':
        return this.respondToApproval(request.params);
      case 'user-input/respond':
        return this.respondToUserInput(request.params);
      case 'workspaces/list':
      case 'workspaces/create':
      case 'workspaces/status':
      case 'workspaces/archive':
        return this.dispatchWorkspaces(request);
      case 'attention/list':
      case 'attention/ack':
        return this.dispatchAttention(request);
    }
  }

  private async dispatchWorkspaces({ method, params }: ProtocolRequest): Promise<unknown> {
    const { workspaces } = this.options;
    if (!workspaces) throw new RequestValidationError('Workspaces are not available');
    if (method === 'workspaces/list') return { workspaces: await workspaces.list() };
    if (method === 'workspaces/create')
      return workspaces.create({
        source: requiredString(params, 'source'),
        name: optionalString(params, 'name'),
        branch: optionalString(params, 'branch'),
        baseRef: optionalString(params, 'baseRef'),
      });
    const workspaceId = requiredId(params, 'workspaceId');
    return method === 'workspaces/status'
      ? workspaces.status(workspaceId)
      : workspaces.archive(workspaceId);
  }

  private dispatchAttention({ method, params }: ProtocolRequest): unknown {
    const { attention } = this;
    if (!attention) throw new RequestValidationError('The attention queue is not available');
    if (method === 'attention/list') return attention.list();
    if (!attention.acknowledge(requiredId(params, 'id')))
      throw new RequestValidationError('Only failed and finished items can be acknowledged');
    return { acknowledged: true };
  }

  private trackOutcome(event: ProtocolEvent): void {
    if (event.type === 'turn.completed' || event.type === 'turn.failed')
      this.attention?.ended(
        event.turn.id,
        event.type === 'turn.completed' ? 'finished' : 'failed',
        event.turn.completedAt ?? this.now(),
      );
    else if (event.type === 'turn.interrupted')
      this.attention?.ended(event.turn.id, undefined, this.now());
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
    // Admission and all subsequent turn writes share one cross-process lease.
    // Resolve the public acknowledgement only after startTurn has flushed.
    return new Promise<TurnSnapshot>((resolve, reject) => {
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
      void done.promise.catch(() => undefined);
      const run = async () => {
        const thread = await this.lifecycle.resumeThread(threadId);
        const leave = await this.options.enterWorkspace?.(thread.cwd);
        try {
          const turn = await this.lifecycle.startTurn(threadId, input, traceId);
          if (reviewAction)
            await this.lifecycle.appendCompletedItem(threadId, turn.id, 'review_action', {
              actionId: turn.id,
              ...reviewAction,
            });
          const controller = new AbortController();
          const task = Promise.resolve().then(() =>
            this.executeTurn(thread, turn, input, controller),
          );
          ownedTurnId = turn.id;
          this.activeTurns.set(turn.id, { threadId, controller, task: done.promise });
          this.attention?.started({
            threadId,
            turnId: turn.id,
            cwd: thread.cwd,
            title: thread.title ?? threadTitle({ ...thread, turns: [...thread.turns, turn] }),
            since: turn.startedAt,
          });
          resolve(turn);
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
          // Only still listed when the terminal state could not be saved.
          this.attention?.ended(ownedTurnId, 'failed', this.now());
        });
    });
  }

  private async interruptTurn(params: Record<string, unknown>): Promise<{ interrupted: boolean }> {
    const threadId = requiredId(params, 'threadId');
    const turnId = requiredId(params, 'turnId');
    const active = this.activeTurns.get(turnId);
    if (!active) return { interrupted: false };
    if (active.threadId !== threadId)
      throw new RequestValidationError(`Turn ${turnId} does not belong to ${threadId}`);
    active.controller.abort();
    this.cancelInteractions(turnId);
    await active.task;
    const thread = await this.lifecycle.resumeThread(threadId);
    return {
      interrupted: thread.turns.find((turn) => turn.id === turnId)?.status === 'interrupted',
    };
  }

  private async executeTurn(
    thread: ThreadSnapshot,
    turn: TurnSnapshot,
    input: Record<string, unknown>,
    controller: AbortController,
  ): Promise<void> {
    const traceId = turn.traceId ?? this.newTraceId();
    const startedAt = Date.now();
    this.trace({
      event: 'turn.execution.started',
      traceId,
      threadId: thread.id,
      turnId: turn.id,
      status: 'in_progress',
    });
    let release: (() => void) | undefined;
    try {
      const limit = await this.options.maxParallelTurns?.().catch(() => undefined);
      this.slots.setLimit(
        Number.isInteger(limit) && Number(limit) > 0 ? Number(limit) : DEFAULT_PARALLEL_TURNS,
      );
      // The turn is already on disk, so waiting here cannot lose it.
      release = await this.slots.acquire(controller.signal);
      const result = await this.options.executor.execute({
        thread,
        turn,
        input,
        signal: controller.signal,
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
          this.options.onEvent?.({
            type: 'usage.updated',
            traceId,
            threadId: thread.id,
            turnId: turn.id,
            usage,
          });
        },
        requestApproval: (toolName, reason) =>
          this.requestApproval(traceId, thread.id, turn.id, toolName, reason),
        requestUserInput: (request) => this.requestUserInput(traceId, thread.id, turn.id, request),
      });
      if (controller.signal.aborted) {
        await this.finishOnce(turn.id, () => this.lifecycle.interruptTurn(thread.id, turn.id));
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
        await this.finishOnce(turn.id, () => this.lifecycle.failTurn(thread.id, turn.id));
        this.trace({
          event: 'turn.execution.completed',
          traceId,
          threadId: thread.id,
          turnId: turn.id,
          status: 'failed',
          durationMs: Date.now() - startedAt,
        });
      } else {
        await this.finishOnce(turn.id, () => this.lifecycle.completeTurn(thread.id, turn.id));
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
        await this.finishOnce(turn.id, () => this.lifecycle.interruptTurn(thread.id, turn.id));
      } else {
        await this.lifecycle.appendCompletedItem(thread.id, turn.id, 'error', {
          message: (error as Error).message ?? String(error),
        });
        await this.finishOnce(turn.id, () => this.lifecycle.failTurn(thread.id, turn.id));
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
      release?.();
      this.cancelInteractions(turn.id);
    }
  }

  private requestApproval(
    traceId: string,
    threadId: string,
    turnId: string,
    toolName: string,
    reason: string,
  ): Promise<'allow' | 'deny' | 'always'> {
    const requestId = this.nextInteractionId();
    const response = new Promise<'allow' | 'deny' | 'always'>((resolve) => {
      this.pendingInteractions.set(requestId, {
        kind: 'approval',
        threadId,
        turnId,
        resolve,
      });
    });
    this.options.onEvent?.({
      type: 'approval.requested',
      traceId,
      threadId,
      turnId,
      requestId,
      toolName,
      reason,
    });
    this.attention?.approval(requestId, turnId, this.now(), toolName, reason);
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
    interaction.resolve(decision);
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

function errorCode(error: unknown): string {
  if (error instanceof ProtocolInvariantError) return 'invalid_state';
  if (error instanceof RequestValidationError) return 'invalid_request';
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  return 'internal_error';
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new RequestValidationError(`${key} is required`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  return params[key] === undefined ? undefined : requiredString(params, key);
}

function requiredId(params: Record<string, unknown>, key: string): string {
  const value = requiredString(params, key);
  if (value.length > 200 || !/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new RequestValidationError(`${key} is invalid`);
  }
  return value;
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
