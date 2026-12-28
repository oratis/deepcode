import {
  type ConfigDiagnosticsResult,
  type InitializeResult,
  type ProtocolEvent,
  type ProtocolMethod,
  type ReviewFindingPayload,
  type ThreadSnapshot,
  type TurnSnapshot,
  type WorkspaceDiffResult,
} from '@deepcode/protocol';

export interface EditorProtocolClient {
  connect(): Promise<InitializeResult>;
  request<T>(method: ProtocolMethod, params?: Record<string, unknown>): Promise<T>;
  subscribe(handler: (event: ProtocolEvent) => void): () => void;
  subscribeDisconnect(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

export interface StartEditorTurn {
  text: string;
  threadId?: string;
  model?: string;
  effort?: string;
  mode?: string;
}

type EventHandler = (event: ProtocolEvent) => void;

/** Owns one editor's canonical thread and routes events by server turn id. */
export class EditorProtocolRuntime {
  private threadId?: string;
  private readonly turnThreads = new Map<string, string>();
  private readonly handlers = new Map<string, EventHandler>();
  private readonly queued = new Map<string, ProtocolEvent[]>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeDisconnect: () => void;
  private readonly disconnectHandlers = new Set<(error: Error) => void>();
  private connectionEpoch = 0;
  private needsResume = false;

  constructor(
    private readonly client: EditorProtocolClient,
    private readonly cwd: () => string,
  ) {
    this.unsubscribe = client.subscribe((event) => this.route(event));
    this.unsubscribeDisconnect = client.subscribeDisconnect((error) => {
      this.connectionEpoch++;
      this.needsResume = Boolean(this.threadId);
      this.handlers.clear();
      this.turnThreads.clear();
      this.queued.clear();
      for (const handler of this.disconnectHandlers) handler(error);
    });
  }

  subscribeDisconnect(handler: (error: Error) => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  async start(
    input: StartEditorTurn,
    onEvent: EventHandler,
  ): Promise<{ threadId: string; turnId: string }> {
    if (!input.text.trim()) throw new Error('prompt is required');
    await this.client.connect();
    const epoch = this.connectionEpoch;
    const thread = await this.ensureThread(input.threadId);
    this.assertConnectedEpoch(epoch);
    const turn = await this.client.request<TurnSnapshot>('turn/start', {
      threadId: thread.id,
      input: {
        text: input.text,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      },
    });
    this.assertConnectedEpoch(epoch);
    this.turnThreads.set(turn.id, thread.id);
    this.handlers.set(turn.id, onEvent);
    this.flush(turn.id);
    return { threadId: thread.id, turnId: turn.id };
  }

  async resume(threadId: string): Promise<ThreadSnapshot> {
    await this.client.connect();
    const epoch = this.connectionEpoch;
    const thread = await this.client.request<ThreadSnapshot>('thread/resume', { threadId });
    this.assertConnectedEpoch(epoch);
    this.threadId = thread.id;
    this.needsResume = false;
    return thread;
  }

  async read(threadId: string): Promise<ThreadSnapshot> {
    await this.client.connect();
    return this.client.request('thread/read', { threadId });
  }

  async diagnostics(): Promise<ConfigDiagnosticsResult> {
    const initialized = await this.client.connect();
    if (!initialized.capabilities.configDiagnostics) {
      throw new Error('The app-server does not support configuration diagnostics');
    }
    return this.client.request('config/diagnostics', { cwd: this.cwd() });
  }

  async diff(): Promise<WorkspaceDiffResult> {
    const initialized = await this.client.connect();
    if (!initialized.capabilities.workspaceDiff) {
      throw new Error('The app-server does not support workspace diff');
    }
    const thread = await this.ensureThread();
    return this.client.request('workspace/diff', { threadId: thread.id });
  }

  applyFinding(
    finding: ReviewFindingPayload,
    onEvent: EventHandler,
  ): Promise<{ threadId: string; turnId: string }> {
    return this.applyFindings([finding], onEvent);
  }

  async applyFindings(
    findings: ReviewFindingPayload[],
    onEvent: EventHandler,
  ): Promise<{ threadId: string; turnId: string }> {
    const initialized = await this.client.connect();
    if (!initialized.capabilities.reviewActions) {
      throw new Error('The app-server does not support review actions');
    }
    const epoch = this.connectionEpoch;
    const thread = await this.ensureThread();
    this.assertConnectedEpoch(epoch);
    const turn = await this.client.request<TurnSnapshot>('review/apply', {
      threadId: thread.id,
      findingIds: findings.map((finding) => finding.findingId),
    });
    this.assertConnectedEpoch(epoch);
    this.trackTurn(turn, thread.id, onEvent);
    return { threadId: thread.id, turnId: turn.id };
  }

  async revertAction(
    actionId: string,
    onEvent: EventHandler,
  ): Promise<{ threadId: string; turnId: string }> {
    const initialized = await this.client.connect();
    if (!initialized.capabilities.reviewActions) {
      throw new Error('The app-server does not support review actions');
    }
    const epoch = this.connectionEpoch;
    const thread = await this.ensureThread();
    this.assertConnectedEpoch(epoch);
    const turn = await this.client.request<TurnSnapshot>('review/revert', {
      threadId: thread.id,
      actionId,
    });
    this.assertConnectedEpoch(epoch);
    this.trackTurn(turn, thread.id, onEvent);
    return { threadId: thread.id, turnId: turn.id };
  }

  async interrupt(turnId: string): Promise<boolean> {
    const threadId = this.turnThreads.get(turnId);
    if (!threadId) return false;
    const result = await this.client.request<{ interrupted: boolean }>('turn/interrupt', {
      threadId,
      turnId,
    });
    return result.interrupted;
  }

  approve(
    turnId: string,
    requestId: string,
    decision: 'allow' | 'deny' | 'always',
  ): Promise<{ accepted: boolean }> {
    return this.interactionRequest('approval/respond', turnId, { requestId, decision });
  }

  answer(turnId: string, requestId: string, answer: string): Promise<{ accepted: boolean }> {
    return this.interactionRequest('user-input/respond', turnId, { requestId, answer });
  }

  async close(): Promise<void> {
    this.unsubscribe();
    this.unsubscribeDisconnect();
    this.disconnectHandlers.clear();
    this.handlers.clear();
    this.turnThreads.clear();
    this.queued.clear();
    await this.client.close();
  }

  private async ensureThread(requested?: string): Promise<ThreadSnapshot> {
    const epoch = this.connectionEpoch;
    if ((requested && requested !== this.threadId) || (this.needsResume && this.threadId)) {
      const thread = await this.client.request<ThreadSnapshot>('thread/resume', {
        threadId: requested ?? this.threadId,
      });
      this.assertConnectedEpoch(epoch);
      this.threadId = thread.id;
      this.needsResume = false;
      return thread;
    }
    if (this.threadId) {
      return this.client.request<ThreadSnapshot>('thread/read', { threadId: this.threadId });
    }
    const thread = await this.client.request<ThreadSnapshot>('thread/start', { cwd: this.cwd() });
    this.assertConnectedEpoch(epoch);
    this.threadId = thread.id;
    return thread;
  }

  private assertConnectedEpoch(epoch: number): void {
    if (epoch !== this.connectionEpoch) throw new Error('The app-server connection was lost.');
  }

  private async interactionRequest(
    method: 'approval/respond' | 'user-input/respond',
    turnId: string,
    params: Record<string, unknown>,
  ): Promise<{ accepted: boolean }> {
    const threadId = this.turnThreads.get(turnId);
    if (!threadId) throw new Error(`Active turn not found: ${turnId}`);
    return this.client.request(method, { threadId, turnId, ...params });
  }

  private trackTurn(turn: TurnSnapshot, threadId: string, onEvent: EventHandler): void {
    this.turnThreads.set(turn.id, threadId);
    this.handlers.set(turn.id, onEvent);
    this.flush(turn.id);
  }

  private route(event: ProtocolEvent): void {
    const turnId = turnIdFrom(event);
    if (!turnId) return;
    const handler = this.handlers.get(turnId);
    if (!handler) {
      const queued = this.queued.get(turnId) ?? [];
      queued.push(event);
      this.queued.set(turnId, queued);
      return;
    }
    this.deliver(handler, event);
  }

  private flush(turnId: string): void {
    const handler = this.handlers.get(turnId);
    if (!handler) return;
    const events = this.queued.get(turnId) ?? [];
    this.queued.delete(turnId);
    for (const event of events) this.deliver(handler, event);
  }

  private deliver(handler: EventHandler, event: ProtocolEvent): void {
    handler(event);
    if (isTerminal(event)) {
      const turnId = event.turn.id;
      this.handlers.delete(turnId);
      this.turnThreads.delete(turnId);
      this.queued.delete(turnId);
    }
  }
}

function turnIdFrom(event: ProtocolEvent): string | undefined {
  if (
    event.type === 'thread.started' ||
    event.type === 'attention.changed' ||
    event.type === 'shells.changed' ||
    event.type === 'mcp.changed'
  )
    return undefined;
  if (
    event.type === 'turn.started' ||
    event.type === 'turn.completed' ||
    event.type === 'turn.interrupted' ||
    event.type === 'turn.failed'
  ) {
    return event.turn.id;
  }
  return event.turnId;
}

function isTerminal(
  event: ProtocolEvent,
): event is Extract<
  ProtocolEvent,
  { type: 'turn.completed' | 'turn.interrupted' | 'turn.failed' }
> {
  return (
    event.type === 'turn.completed' ||
    event.type === 'turn.interrupted' ||
    event.type === 'turn.failed'
  );
}
