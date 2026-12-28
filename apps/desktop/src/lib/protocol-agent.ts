import {
  type AttentionListResult,
  type ConfigDiagnosticsResult,
  type Goal,
  goalTurn,
  type InitializeResult,
  type JobParams,
  type JobsListResult,
  type JobsOutputResult,
  type JobsStopResult,
  type McpListParams,
  type McpListResult,
  type McpReconnectParams,
  messageOrigin,
  type ProtocolEvent,
  type ProtocolMethod,
  type ProtocolMethods,
  type ProtocolRequester,
  type ProtocolResult,
  reachedLimit,
  type ReviewFindingPayload,
  type ThreadListResult,
  type ThreadSnapshot,
  turnIdOf,
  type TurnSnapshot,
  type UsageSummaryResult,
  type WorkspaceArchiveResult,
  type WorkspaceCreateParams,
  type WorkspaceDiffParams,
  type WorkspaceDiffResult,
  type WorkspaceListResult,
  type WorkspaceRecord,
  type WorkspaceStatusResult,
} from '@deepcode/protocol';

import { DesktopProtocolClient } from './protocol-client.js';

export interface ProtocolTransport {
  connect(): Promise<InitializeResult>;
  request: ProtocolRequester;
  subscribe(handler: (event: ProtocolEvent) => void): () => void;
}

export interface StartProtocolTurnArgs {
  threadId: string;
  userMessage: string;
  mode?: string;
  model?: string;
  effort?: string;
}

/**
 * What the renderer's event bus carries. Every turn event names its thread:
 * several threads run at once, and the thread id is the only thing that says
 * which conversation a delta, an approval or an ending belongs to.
 */
export type DesktopAgentEvent =
  | { kind: 'event' | 'turn_done'; threadId: string; turnId: string; [key: string]: unknown }
  /** The needs-me queue moved; re-read it. */
  | { kind: 'attention'; revision: number }
  /** A shell of this thread was opened, used or closed; read them again. */
  | { kind: 'jobs'; threadId: string }
  /** What is known about the goal of this thread now, if it has one. */
  | { kind: 'goal'; threadId: string; goal?: Goal }
  /** An MCP server of this thread was connected or lost; read them again. */
  | { kind: 'mcp'; threadId: string }
  /** A server is on the line. `reconnected` means an earlier one went away. */
  | { kind: 'connected'; reconnected: boolean };

export interface OptionalCapabilities {
  workspaces: boolean;
  attempts: boolean;
  goals: boolean;
  attention: boolean;
  changes: boolean;
  rewind: boolean;
  jobs: boolean;
  mcp: boolean;
  steering: boolean;
}

type Methods<Group extends string> = Extract<ProtocolMethod, `${Group}/${string}`>;

/** `changes/*`: what each request says beside the thread, and what comes back. */
export type ChangesCalls = {
  [M in Methods<'changes'>]: [Omit<ProtocolMethods[M]['params'], 'threadId'>, ProtocolResult<M>];
};

/** `rewind/*`: going back to before a message. */
export type RewindCalls = {
  [M in Methods<'rewind'>]: [ProtocolMethods[M]['params'], ProtocolResult<M>];
};

/** `attempts/*`: one task several times over, to choose from. */
export type AttemptCalls = {
  [M in Methods<'attempts'>]: [ProtocolMethods[M]['params'], ProtocolResult<M>];
};

/** `goals/*`: what a session is to reach, turn after turn. */
export type GoalCalls = {
  [M in Methods<'goals'>]: [ProtocolMethods[M]['params'], ProtocolResult<M>];
};

/** `plugins/*`: what is installed, and installing after a look. */
export type PluginCalls = {
  [M in Methods<'plugins'>]: [ProtocolMethods[M]['params'], ProtocolResult<M>];
};

export type PendingInteraction =
  | {
      kind: 'approval';
      requestId: string;
      threadId: string;
      turnId: string;
      toolName: string;
      reason: string;
      rule?: string;
    }
  | {
      kind: 'user-input';
      requestId: string;
      threadId: string;
      turnId: string;
      question: string;
      options: Array<{ label: string; description: string }>;
      multiSelect?: boolean;
    };

/** Names the turn a queue item belongs to, for requests this renderer never saw. */
export interface InteractionContext {
  threadId: string;
  turnId: string;
}

/** What a thread is doing right now, for a conversation opened mid-turn. */
export interface ThreadActivity {
  turnId: string;
  interactions: PendingInteraction[];
}

const FINISHED_TURNS_KEPT = 500;

/**
 * Turns protocol events into renderer events and routes replies back.
 *
 * It holds no "current thread": callers name the thread they mean, so a turn
 * keeps running, and its approvals stay answerable, whatever is on screen.
 */
export class DesktopProtocolAgent {
  private connection?: InitializeResult;
  /** Running turn → its thread. */
  private readonly activeTurns = new Map<string, string>();
  /**
   * Turns that already ended. A fast turn can end before the response to
   * `turn/start` arrives, and a tool can report after its turn was interrupted;
   * neither may bring the turn back to life. Oldest entries are dropped.
   */
  private readonly finishedTurns = new Set<string>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();

  constructor(
    private readonly transport: ProtocolTransport,
    private readonly emit: (event: DesktopAgentEvent) => void,
  ) {
    transport.subscribe((event) => this.receive(event));
  }

  private async connect(): Promise<InitializeResult> {
    const initialized = await this.transport.connect();
    if (initialized !== this.connection) {
      const reconnected = this.connection !== undefined;
      this.connection = initialized;
      if (reconnected) {
        // The turns belonged to a server that is gone. Conversations ask the
        // new one what became of them.
        this.activeTurns.clear();
        this.pendingInteractions.clear();
      }
      this.emit({ kind: 'connected', reconnected });
    }
    return initialized;
  }

  async capabilities(): Promise<OptionalCapabilities> {
    const { capabilities } = await this.connect();
    return {
      workspaces: capabilities.workspaces === true,
      attempts: capabilities.attempts === true,
      goals: capabilities.goals === true,
      attention: capabilities.attention === true,
      changes: capabilities.changes === true,
      rewind: capabilities.rewind === true,
      jobs: capabilities.jobs === true,
      mcp: capabilities.mcp === true,
      steering: capabilities.steering === true,
    };
  }

  async createThread(cwd: string): Promise<string> {
    await this.connect();
    const thread = await this.transport.request('thread/start', { cwd });
    return thread.id;
  }

  async start(args: StartProtocolTurnArgs): Promise<{ turnId: string; threadId: string }> {
    await this.connect();
    const { threadId } = args;
    const input = {
      text: args.userMessage,
      ...(args.mode ? { mode: args.mode } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
    };
    return this.begun(threadId, this.transport.request('turn/start', { threadId, input }));
  }

  private async begun(
    threadId: string,
    started: Promise<TurnSnapshot>,
  ): Promise<{ turnId: string; threadId: string }> {
    const turn = await started;
    // Its events may have come first, and may already have ended it.
    if (!this.finishedTurns.has(turn.id)) this.activeTurns.set(turn.id, threadId);
    return { turnId: turn.id, threadId };
  }

  async listThreads(): Promise<ThreadListResult | null> {
    const initialized = await this.connect();
    // Null, not an empty list: "the server can't tell me" and "there are no
    // threads" must not look the same to a caller deciding whether to fall back.
    if (!initialized.capabilities.threadManagement) return null;
    return this.transport.request('thread/list', {});
  }

  async renameThread(threadId: string, title: string): Promise<void> {
    const initialized = await this.connect();
    if (!initialized.capabilities.sessionJournal)
      throw new Error('This version of the app-server cannot rename a session.');
    await this.transport.request('thread/rename', { threadId, title });
  }
  async sessionSnapshots(
    threadId: string,
    path: string,
  ): Promise<import('@deepcode/protocol').SessionSnapshotEntry[] | null> {
    const initialized = await this.connect();
    if (!initialized.capabilities.sessionJournal) return null;
    return this.transport.request('session/snapshots', { threadId, path });
  }

  async archiveThread(threadId: string): Promise<void> {
    const initialized = await this.connect();
    if (!initialized.capabilities.threadManagement)
      throw new Error('This version of the app-server cannot archive a session.');
    await this.transport.request('thread/archive', { threadId });
  }

  /** A new thread with this one's turns so far. */
  async forkThread(threadId: string): Promise<string> {
    const initialized = await this.connect();
    if (!initialized.capabilities.threadManagement)
      throw new Error('This version of the app-server cannot fork a session.');
    return (await this.transport.request('thread/fork', { threadId })).id;
  }

  async deleteThread(threadId: string): Promise<void> {
    const initialized = await this.connect();
    if (!initialized.capabilities.threadManagement)
      throw new Error('This version of the app-server cannot delete a session.');
    await this.transport.request('thread/delete', { threadId });
  }

  async resume(
    threadId: string,
    prepare?: (thread: ThreadSnapshot) => Promise<void>,
  ): Promise<ThreadSnapshot> {
    await this.connect();
    const thread = await this.transport.request('thread/resume', { threadId });
    // A renderer that reloaded finds turns it did not start. Claim them before
    // awaiting anything else, or their ending would arrive unrecognised.
    for (const turn of thread.turns) {
      if (turn.status === 'in_progress' && !this.finishedTurns.has(turn.id)) {
        this.activeTurns.set(turn.id, thread.id);
      }
    }
    await prepare?.(thread);
    return thread;
  }

  /** The thread's running turn and the requests it is waiting on, if any. */
  activity(threadId: string): ThreadActivity | undefined {
    for (const [turnId, owner] of this.activeTurns) {
      if (owner !== threadId) continue;
      return {
        turnId,
        interactions: [...this.pendingInteractions.values()].filter(
          (pending) => pending.turnId === turnId,
        ),
      };
    }
    return undefined;
  }

  async diagnostics(cwd: string): Promise<ConfigDiagnosticsResult> {
    const initialized = await this.connect();
    if (!initialized.capabilities.configDiagnostics) {
      throw new Error('The app-server does not support configuration diagnostics');
    }
    return this.transport.request('config/diagnostics', { cwd });
  }

  async diff(
    threadId: string | null,
    scope: Omit<WorkspaceDiffParams, 'threadId'> = {},
  ): Promise<WorkspaceDiffResult> {
    const initialized = await this.connect();
    if (!initialized.capabilities.workspaceDiff) {
      throw new Error('The app-server does not support workspace diff');
    }
    if (!threadId) throw new Error('No active workspace thread');
    return this.transport.request('workspace/diff', { threadId, ...scope });
  }

  async changes<M extends keyof ChangesCalls>(
    method: M,
    threadId: string,
    params: ChangesCalls[M][0],
  ): Promise<ChangesCalls[M][1]> {
    await this.connect();
    return this.transport.request(method, { ...params, threadId });
  }

  async rewind<M extends keyof RewindCalls>(
    method: M,
    params: RewindCalls[M][0],
  ): Promise<RewindCalls[M][1]> {
    await this.connect();
    return this.transport.request(method, { ...params });
  }

  async attempts<M extends keyof AttemptCalls>(
    method: M,
    params: AttemptCalls[M][0],
  ): Promise<AttemptCalls[M][1]> {
    await this.connect();
    return this.transport.request(method, { ...params });
  }

  async goals<M extends keyof GoalCalls>(
    method: M,
    params: GoalCalls[M][0],
  ): Promise<GoalCalls[M][1]> {
    await this.connect();
    return this.transport.request(method, { ...params });
  }

  async plugins<M extends keyof PluginCalls>(
    method: M,
    params: PluginCalls[M][0],
  ): Promise<PluginCalls[M][1]> {
    await this.connect();
    return this.transport.request(method, { ...params });
  }

  async applyFindings(thread: string | null, findings: ReviewFindingPayload[]) {
    const threadId = await this.reviewThread(thread);
    const findingIds = findings.map((finding) => finding.findingId);
    return this.begun(threadId, this.transport.request('review/apply', { threadId, findingIds }));
  }

  async revertAction(thread: string | null, actionId: string) {
    const threadId = await this.reviewThread(thread);
    return this.begun(threadId, this.transport.request('review/revert', { threadId, actionId }));
  }

  private async reviewThread(threadId: string | null): Promise<string> {
    const initialized = await this.connect();
    if (!initialized.capabilities.reviewActions) {
      throw new Error('The app-server does not support review actions');
    }
    if (!threadId) throw new Error('No active workspace thread');
    return threadId;
  }

  async workspaces(): Promise<WorkspaceListResult> {
    await this.connect();
    return this.transport.request('workspaces/list', {});
  }

  async createWorkspace(params: WorkspaceCreateParams): Promise<WorkspaceRecord> {
    await this.connect();
    return this.transport.request('workspaces/create', { ...params });
  }

  async workspaceStatus(workspaceId: string): Promise<WorkspaceStatusResult> {
    await this.connect();
    return this.transport.request('workspaces/status', { workspaceId });
  }

  async archiveWorkspace(workspaceId: string): Promise<WorkspaceArchiveResult> {
    await this.connect();
    return this.transport.request('workspaces/archive', { workspaceId });
  }

  async attention(): Promise<AttentionListResult> {
    await this.connect();
    return this.transport.request('attention/list', {});
  }

  /** Of every session. */
  async jobs(): Promise<JobsListResult> {
    await this.connect();
    return this.transport.request('jobs/list', {});
  }

  async jobOutput(params: JobParams): Promise<JobsOutputResult> {
    await this.connect();
    return this.transport.request('jobs/output', { ...params });
  }

  async stopJob(params: JobParams): Promise<JobsStopResult> {
    await this.connect();
    return this.transport.request('jobs/stop', { ...params });
  }

  async mcpServers(params: McpListParams): Promise<McpListResult> {
    await this.connect();
    return this.transport.request('mcp/list', { ...params });
  }

  async reconnectMcp(params: McpReconnectParams): Promise<McpListResult> {
    await this.connect();
    return this.transport.request('mcp/reconnect', { ...params });
  }

  async acknowledge(id: string): Promise<void> {
    await this.connect();
    await this.transport.request('attention/ack', { id });
  }

  async usage(): Promise<UsageSummaryResult> {
    const initialized = await this.connect();
    if (!initialized.capabilities.usage)
      throw new Error('This version of the app-server does not add up usage.');
    return this.transport.request('usage/summary', {});
  }

  async abort(turnId: string): Promise<boolean> {
    const threadId = this.activeTurns.get(turnId);
    if (!threadId) return false;
    const result = await this.transport.request('turn/interrupt', {
      threadId,
      turnId,
    });
    return result.interrupted;
  }

  /** Add a message to a running turn. False if it is over. */
  async steer(turnId: string, messageId: string, text: string): Promise<boolean> {
    const threadId = this.activeTurns.get(turnId);
    if (!threadId) return false;
    const params = { threadId, turnId, messageId, text };
    return (await this.transport.request('turn/steer', params)).accepted;
  }

  async approve(
    requestId: string,
    decision: 'allow' | 'deny' | 'always',
    context?: InteractionContext,
    rule?: string,
  ): Promise<void> {
    const target = this.interactionTarget(requestId, 'approval', context);
    await this.transport.request('approval/respond', {
      ...target,
      requestId,
      decision,
      ...(rule === undefined ? {} : { rule }),
    });
    this.pendingInteractions.delete(requestId);
  }

  async answer(requestId: string, answer: string, context?: InteractionContext): Promise<void> {
    const target = this.interactionTarget(requestId, 'user-input', context);
    await this.transport.request('user-input/respond', { ...target, requestId, answer });
    this.pendingInteractions.delete(requestId);
  }

  /**
   * The thread and turn a reply goes to: what the server said when it asked,
   * else what the queue says. A caller that disagrees with the request is about
   * to answer the wrong conversation, so that is refused rather than corrected.
   */
  private interactionTarget(
    requestId: string,
    kind: PendingInteraction['kind'],
    context?: InteractionContext,
  ): InteractionContext {
    const pending = this.pendingInteractions.get(requestId);
    if (pending ? pending.kind !== kind : !context) {
      throw new Error(`Pending ${kind} request not found: ${requestId}`);
    }
    const target = pending ?? context!;
    if (context && (context.threadId !== target.threadId || context.turnId !== target.turnId)) {
      throw new Error(`Request ${requestId} does not belong to ${context.threadId}`);
    }
    return { threadId: target.threadId, turnId: target.turnId };
  }

  private receive(event: ProtocolEvent): void {
    if (event.type === 'thread.started') return;
    if (event.type === 'attention.changed') {
      this.emit({ kind: 'attention', revision: event.revision });
      return;
    }
    if (event.type === 'jobs.changed') {
      this.emit({ kind: 'jobs', threadId: event.threadId });
      return;
    }
    if (event.type === 'goal.changed') {
      this.emit({ kind: 'goal', threadId: event.threadId, goal: event.goal });
      return;
    }
    if (event.type === 'mcp.changed') {
      this.emit({ kind: 'mcp', threadId: event.threadId });
      return;
    }
    const turnId = turnIdOf(event);
    if (!turnId || !isTurnEvent(event) || this.finishedTurns.has(turnId)) return;
    this.activeTurns.set(turnId, event.threadId);
    this.project(event);
  }

  private project(event: TurnEvent): void {
    const { threadId } = event;
    switch (event.type) {
      case 'turn.started': {
        const input = event.turn.items[0]?.payload;
        const from = messageOrigin(input);
        const goal = goalTurn(input);
        this.emit({
          ...{ kind: 'event', threadId, turnId: event.turn.id, type: 'turn_started' },
          ...((from || goal) && { text: String(input?.text ?? ''), from, goal }),
        });
        break;
      }
      case 'turn.steered':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'steered',
          messageId: event.messageId,
          text: event.text,
        });
        break;
      case 'item.delta':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'text_delta',
          text: event.delta,
        });
        break;
      case 'reasoning.delta':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'thinking_delta',
          text: event.delta,
        });
        break;
      case 'tool.started':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'tool_use',
          id: event.itemId,
          name: event.name,
          input: event.input,
        });
        break;
      case 'tool.completed':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'tool_result',
          id: event.itemId,
          result: event.result,
        });
        break;
      case 'usage.updated':
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'usage',
          ...event.usage,
        });
        break;
      case 'approval.requested':
        this.pendingInteractions.set(event.requestId, {
          kind: 'approval',
          requestId: event.requestId,
          threadId,
          turnId: event.turnId,
          toolName: event.toolName,
          reason: event.reason,
          rule: event.rule,
        });
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'permission_request',
          requestId: event.requestId,
          toolName: event.toolName,
          reason: event.reason,
          rule: event.rule,
        });
        break;
      case 'user-input.requested':
        this.pendingInteractions.set(event.requestId, {
          kind: 'user-input',
          requestId: event.requestId,
          threadId,
          turnId: event.turnId,
          question: event.question,
          options: event.options,
          multiSelect: event.multiSelect,
        });
        this.emit({
          kind: 'event',
          threadId,
          turnId: event.turnId,
          type: 'ask_user',
          requestId: event.requestId,
          question: event.question,
          options: event.options,
          multiSelect: event.multiSelect,
        });
        break;
      case 'item.completed':
        // The payload is nested, not spread: a review_action payload carries
        // its own `kind` ('apply' | 'revert'), and spreading it over the
        // envelope overwrote `kind: 'event'` — so every consumer filtering on
        // the envelope discriminator silently dropped these events.
        if (
          event.item.type === 'review_finding' ||
          event.item.type === 'review_action' ||
          event.item.type === 'compaction' ||
          event.item.type === 'pruning'
        ) {
          this.emit({
            kind: 'event',
            threadId,
            turnId: event.turnId,
            type: event.item.type,
            payload: event.item.payload,
          });
        }
        break;
      case 'turn.completed':
        this.finish(threadId, event.turn.id, 'end_turn');
        break;
      case 'turn.interrupted':
        this.finish(threadId, event.turn.id, 'aborted');
        break;
      case 'turn.failed': {
        if (reachedLimit(event.turn)) {
          this.finish(threadId, event.turn.id, 'end_turn');
          break;
        }
        const error = [...event.turn.items].reverse().find((item) => item.type === 'error')
          ?.payload.message;
        if (typeof error === 'string') {
          this.emit({ kind: 'event', threadId, turnId: event.turn.id, type: 'error', error });
        }
        this.finish(threadId, event.turn.id, 'error');
        break;
      }
    }
  }

  private finish(
    threadId: string,
    turnId: string,
    stopReason: 'end_turn' | 'aborted' | 'error',
  ): void {
    this.activeTurns.delete(turnId);
    this.finishedTurns.add(turnId);
    if (this.finishedTurns.size > FINISHED_TURNS_KEPT) {
      this.finishedTurns.delete(this.finishedTurns.values().next().value!);
    }
    for (const [requestId, pending] of this.pendingInteractions) {
      if (pending.turnId === turnId) this.pendingInteractions.delete(requestId);
    }
    this.emit({ kind: 'turn_done', threadId, turnId, stopReason });
  }
}

type TurnEvent = Extract<ProtocolEvent, { turnId: string } | { turn: unknown }>;

const isTurnEvent = (event: ProtocolEvent): event is TurnEvent => turnIdOf(event) !== undefined;

let emitToRenderer: (event: DesktopAgentEvent) => void = () => undefined;
const defaultAgent = new DesktopProtocolAgent(new DesktopProtocolClient(), (event) =>
  emitToRenderer(event),
);

export function installProtocolAgentEmitter(emit: (event: DesktopAgentEvent) => void): void {
  emitToRenderer = emit;
}

export function getOptionalCapabilities() {
  return defaultAgent.capabilities();
}

export function createProtocolThread(cwd: string) {
  return defaultAgent.createThread(cwd);
}

export function startProtocolTurn(args: StartProtocolTurnArgs) {
  return defaultAgent.start(args);
}

export function listProtocolThreads() {
  return defaultAgent.listThreads();
}

export function archiveProtocolThread(threadId: string) {
  return defaultAgent.archiveThread(threadId);
}

export function forkProtocolThread(threadId: string) {
  return defaultAgent.forkThread(threadId);
}

export function deleteProtocolThread(threadId: string) {
  return defaultAgent.deleteThread(threadId);
}

export function resumeProtocolThread(
  threadId: string,
  prepare?: (thread: ThreadSnapshot) => Promise<void>,
) {
  return defaultAgent.resume(threadId, prepare);
}

export function protocolThreadActivity(threadId: string) {
  return defaultAgent.activity(threadId);
}

export function getConfigDiagnostics(cwd: string) {
  return defaultAgent.diagnostics(cwd);
}

export function getWorkspaceDiff(
  threadId: string | null,
  scope?: Omit<WorkspaceDiffParams, 'threadId'>,
) {
  return defaultAgent.diff(threadId, scope);
}

/** What the user does with the changes. The model has no way to call these. */
export const requestChanges: DesktopProtocolAgent['changes'] = (method, threadId, params) =>
  defaultAgent.changes(method, threadId, params);

/** Like `requestChanges`, only for the user. */
export const requestRewind: DesktopProtocolAgent['rewind'] = (method, params) =>
  defaultAgent.rewind(method, params);

export const requestAttempts: DesktopProtocolAgent['attempts'] = (method, params) =>
  defaultAgent.attempts(method, params);
export const requestGoals: DesktopProtocolAgent['goals'] = (method, params) =>
  defaultAgent.goals(method, params);
export const requestPlugins: DesktopProtocolAgent['plugins'] = (method, params) =>
  defaultAgent.plugins(method, params);

export function applyReviewFindings(threadId: string | null, findings: ReviewFindingPayload[]) {
  return defaultAgent.applyFindings(threadId, findings);
}

export function revertReviewAction(threadId: string | null, actionId: string) {
  return defaultAgent.revertAction(threadId, actionId);
}

export function listWorkspaces() {
  return defaultAgent.workspaces();
}

export function createWorkspace(params: WorkspaceCreateParams) {
  return defaultAgent.createWorkspace(params);
}

export function getWorkspaceStatus(workspaceId: string) {
  return defaultAgent.workspaceStatus(workspaceId);
}

export function archiveWorkspace(workspaceId: string) {
  return defaultAgent.archiveWorkspace(workspaceId);
}

export function listAttention() {
  return defaultAgent.attention();
}

export function acknowledgeAttention(id: string) {
  return defaultAgent.acknowledge(id);
}

export function listJobs() {
  return defaultAgent.jobs();
}

export function readJobOutput(params: JobParams) {
  return defaultAgent.jobOutput(params);
}

export function stopJob(params: JobParams) {
  return defaultAgent.stopJob(params);
}

export function listMcpServers(params: McpListParams) {
  return defaultAgent.mcpServers(params);
}

export function reconnectMcpServer(params: McpReconnectParams) {
  return defaultAgent.reconnectMcp(params);
}

export function getUsageSummary() {
  return defaultAgent.usage();
}

export function abortProtocolTurn(turnId: string) {
  return defaultAgent.abort(turnId);
}

export function steerProtocolTurn(turnId: string, messageId: string, text: string) {
  return defaultAgent.steer(turnId, messageId, text);
}

export function approveProtocolRequest(
  requestId: string,
  decision: 'allow' | 'deny' | 'always',
  context?: InteractionContext,
  rule?: string,
) {
  return defaultAgent.approve(requestId, decision, context, rule);
}

export function answerProtocolRequest(
  requestId: string,
  answer: string,
  context?: InteractionContext,
) {
  return defaultAgent.answer(requestId, answer, context);
}

export function renameProtocolThread(id: string, title: string) {
  return defaultAgent.renameThread(id, title);
}
export function protocolSessionSnapshots(id: string, path: string) {
  return defaultAgent.sessionSnapshots(id, path);
}
