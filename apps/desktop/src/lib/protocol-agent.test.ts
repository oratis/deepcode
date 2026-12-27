import type {
  CompletedItem,
  ConfigDiagnosticsResult,
  Goal,
  InitializeResult,
  ProtocolEvent,
  ProtocolArguments,
  ProtocolMethod,
  ProtocolResult,
  ReviewFindingPayload,
  ThreadSnapshot,
  TurnSnapshot,
  WorkspaceDiffResult,
} from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';

import {
  DesktopProtocolAgent,
  type DesktopAgentEvent,
  type ProtocolTransport,
} from './protocol-agent.js';

class FakeTransport implements ProtocolTransport {
  handler?: (event: ProtocolEvent) => void;
  requests: Array<{ method: ProtocolMethod; params: Record<string, unknown> }> = [];

  // One object per connection, as ProtocolClient keeps it.
  initialized: InitializeResult = FakeTransport.server();

  static server(): InitializeResult {
    return {
      protocolVersion: 1,
      capabilities: {
        threadResume: true,
        turnInterrupt: true,
        completedItemPersistence: true,
        transientDeltas: true,
        structuredToolEvents: true,
        interactiveRequests: true,
        reviewActions: true,
        reasoningDeltas: true,
        threadManagement: true,
        runtimeCapabilities: true,
        configDiagnostics: true,
        diagnosticExport: true,
        workspaceDiff: true,
      },
    };
  }

  async connect(): Promise<InitializeResult> {
    return this.initialized;
  }

  subscribe(handler: (event: ProtocolEvent) => void): () => void {
    this.handler = handler;
    return () => {
      this.handler = undefined;
    };
  }

  async request<M extends ProtocolMethod>(
    method: M,
    ...sent: ProtocolArguments<M>
  ): Promise<ProtocolResult<M>> {
    type T = ProtocolResult<M>;
    const params: Record<string, unknown> = { ...sent[0] };
    this.requests.push({ method, params });
    if (method === 'thread/start') return thread as T;
    if (method === 'thread/resume') return thread as T;
    if (method === 'turn/start') return turn as T;
    if (method === 'review/apply') return turn as T;
    if (method === 'review/revert') return turn as T;
    if (method === 'turn/interrupt') return { interrupted: true } as T;
    if (method === 'config/diagnostics') return diagnostics as T;
    if (method === 'workspace/diff') return workspaceDiff as T;
    return { accepted: true } as T;
  }
}

const diagnostics: ConfigDiagnosticsResult = {
  cwd: '/workspace',
  trustStatus: 'untrusted',
  layers: [],
  provenance: {},
  gated: ['permissions'],
  issues: [],
};

const workspaceDiff: WorkspaceDiffResult = {
  repository: true,
  base: 'HEAD',
  files: [],
  truncated: false,
};

const finding: ReviewFindingPayload = {
  findingId: 'finding-1',
  title: 'Null crash',
  body: 'The branch dereferences null.',
  path: 'src/a.ts',
  startLine: 4,
  endLine: 4,
  priority: 1,
};

const thread: ThreadSnapshot = {
  id: 'thread-1',
  cwd: '/workspace',
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  turns: [],
};

const turn: TurnSnapshot = {
  id: 'turn-1',
  threadId: thread.id,
  status: 'in_progress',
  startedAt: '2026-08-01T00:00:01.000Z',
  items: [],
};

const delta = (threadId: string, turnId: string, text: string): ProtocolEvent => ({
  type: 'item.delta',
  threadId,
  turnId,
  itemId: 'assistant',
  delta: text,
});

/** Without the connection notices, which most tests are not about. */
const agentEvents = (events: unknown[]): unknown[] =>
  events.filter((event) => (event as { kind: string }).kind !== 'connected');

describe('DesktopProtocolAgent', () => {
  it('reads workspace diff only for a named thread', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await expect(agent.diff(null)).rejects.toThrow('No active workspace thread');
    await expect(agent.diff(thread.id)).resolves.toEqual(workspaceDiff);
    expect(transport.requests.at(-1)).toEqual({
      method: 'workspace/diff',
      params: { threadId: thread.id },
    });
  });

  it('applies a finding as a normal agent turn', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await agent.applyFindings(thread.id, [finding]);
    expect(transport.requests.at(-1)).toEqual({
      method: 'review/apply',
      params: { threadId: thread.id, findingIds: ['finding-1'] },
    });
  });

  it('reverts a review action through the canonical conflict-safe turn', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await agent.revertAction(thread.id, 'turn-apply');
    expect(transport.requests.at(-1)).toEqual({
      method: 'review/revert',
      params: { threadId: thread.id, actionId: 'turn-apply' },
    });
  });

  it('reads value-free diagnostics from the shared app-server', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);

    await expect(agent.diagnostics('/workspace')).resolves.toEqual(diagnostics);
    expect(transport.requests).toEqual([
      { method: 'config/diagnostics', params: { cwd: '/workspace' } },
    ]);
  });

  it('projects a turn that ends before turn/start returns, and does not revive it', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    transport.request = async <M extends ProtocolMethod>(
      method: M,
      ...[params]: ProtocolArguments<M>
    ) => {
      type T = ProtocolResult<M>;
      transport.requests.push({ method, params: { ...params } });
      if (method === 'turn/start') {
        transport.handler?.({ type: 'turn.started', threadId: thread.id, turn });
        transport.handler?.({
          type: 'item.delta',
          threadId: thread.id,
          turnId: turn.id,
          itemId: 'assistant',
          delta: 'done',
        });
        transport.handler?.({
          type: 'turn.completed',
          threadId: thread.id,
          turn: { ...turn, status: 'completed' },
        });
        return turn as T;
      }
      return { accepted: true } as T;
    };

    await expect(
      agent.start({ threadId: thread.id, userMessage: 'hello', effort: 'high' }),
    ).resolves.toEqual({ turnId: turn.id, threadId: thread.id });

    expect(agentEvents(events)).toEqual([
      expect.objectContaining({ type: 'turn_started', turnId: turn.id }),
      expect.objectContaining({ type: 'text_delta', text: 'done' }),
      expect.objectContaining({ kind: 'turn_done', stopReason: 'end_turn' }),
    ]);
    expect(agent.activity(thread.id)).toBeUndefined();
    await expect(agent.abort(turn.id)).resolves.toBe(false);
  });

  it('binds approval responses to the request context and maps tool activity', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    await agent.start({ threadId: thread.id, userMessage: 'change it' });

    transport.handler?.({
      type: 'tool.started',
      threadId: thread.id,
      turnId: turn.id,
      itemId: 'tool-1',
      name: 'Edit',
      input: { file_path: 'a.ts' },
    });
    transport.handler?.({
      type: 'approval.requested',
      threadId: thread.id,
      turnId: turn.id,
      requestId: 'request-1',
      toolName: 'Edit',
      reason: 'requires approval: a.ts',
    });
    await agent.approve('request-1', 'always');

    expect(agentEvents(events)).toEqual([
      expect.objectContaining({ type: 'tool_use', id: 'tool-1', name: 'Edit' }),
      expect.objectContaining({ type: 'permission_request', requestId: 'request-1' }),
    ]);
    expect(transport.requests.at(-1)).toEqual({
      method: 'approval/respond',
      params: {
        threadId: thread.id,
        turnId: turn.id,
        requestId: 'request-1',
        decision: 'always',
      },
    });
    await expect(agent.approve('request-1', 'allow')).rejects.toThrow('not found');
  });

  it('interrupts only known active turns', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await agent.start({ threadId: thread.id, userMessage: 'wait' });

    await expect(agent.abort(turn.id)).resolves.toBe(true);
    await expect(agent.abort('unknown')).resolves.toBe(false);
    expect(transport.requests.at(-1)).toEqual({
      method: 'turn/interrupt',
      params: { threadId: thread.id, turnId: turn.id },
    });
  });

  it('projects durable review findings for line-addressable UI rendering', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    await agent.start({ threadId: thread.id, userMessage: 'review' });
    transport.handler?.({
      type: 'item.completed',
      threadId: thread.id,
      turnId: turn.id,
      item: {
        id: 'item-1',
        type: 'review_finding',
        completedAt: '2026-08-01T00:00:02.000Z',
        payload: {
          findingId: 'finding-1',
          title: 'Null crash',
          body: 'This branch dereferences null.',
          path: 'src/a.ts',
          startLine: 4,
          endLine: 4,
          priority: 1,
        },
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'event',
        type: 'review_finding',
        payload: expect.objectContaining({ path: 'src/a.ts', startLine: 4 }),
      }),
    );
    transport.handler?.({
      type: 'item.completed',
      threadId: thread.id,
      turnId: turn.id,
      item: {
        id: 'item-2',
        type: 'review_action',
        completedAt: '2026-08-01T00:00:03.000Z',
        payload: { actionId: turn.id, kind: 'apply', findingIds: ['finding-1'] },
      },
    });
    // The envelope discriminator must survive: a review_action payload carries
    // its own `kind` ('apply' | 'revert'), which used to overwrite
    // `kind: 'event'` and hide the event from every consumer.
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'event',
        type: 'review_action',
        payload: expect.objectContaining({ kind: 'apply', findingIds: ['finding-1'] }),
      }),
    );
  });

  it('ignores what a turn reports after it ended', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    await agent.start({ threadId: thread.id, userMessage: 'wait' });
    transport.handler?.({
      type: 'turn.interrupted',
      threadId: thread.id,
      turn: { ...turn, status: 'interrupted' },
    });
    const ended = agentEvents(events).length;

    transport.handler?.(delta(thread.id, turn.id, 'too late'));

    expect(agentEvents(events)).toHaveLength(ended);
    expect(agent.activity(thread.id)).toBeUndefined();
  });
});

describe('several threads at once', () => {
  it('names the thread on every event and interrupts none of them', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    new DesktopProtocolAgent(transport, (event) => events.push(event));
    for (const id of ['a', 'b']) {
      transport.handler?.({
        type: 'turn.started',
        threadId: id,
        turn: { ...turn, id: `turn-${id}`, threadId: id },
      });
    }
    transport.handler?.(delta('a', 'turn-a', 'from a'));
    transport.handler?.(delta('b', 'turn-b', 'from b'));

    expect(events.slice(2)).toEqual([
      expect.objectContaining({ threadId: 'a', turnId: 'turn-a', text: 'from a' }),
      expect.objectContaining({ threadId: 'b', turnId: 'turn-b', text: 'from b' }),
    ]);
    expect(transport.requests).toEqual([]);
  });

  it('refuses to answer a request under another thread', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    transport.handler?.({
      type: 'approval.requested',
      threadId: 'a',
      turnId: 'turn-a',
      requestId: 'request-a',
      toolName: 'Bash',
      reason: 'requires approval: pnpm test',
    });

    await expect(
      agent.approve('request-a', 'allow', { threadId: 'b', turnId: 'turn-b' }),
    ).rejects.toThrow('does not belong to b');
    expect(transport.requests).toEqual([]);

    await agent.approve('request-a', 'allow', { threadId: 'a', turnId: 'turn-a' });
    expect(transport.requests).toEqual([
      {
        method: 'approval/respond',
        params: { threadId: 'a', turnId: 'turn-a', requestId: 'request-a', decision: 'allow' },
      },
    ]);
  });

  it('answers a request it only knows from the queue', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await expect(agent.answer('request-q', 'yes')).rejects.toThrow('not found');
    await agent.answer('request-q', 'yes', { threadId: 'a', turnId: 'turn-a' });
    expect(transport.requests).toEqual([
      {
        method: 'user-input/respond',
        params: { threadId: 'a', turnId: 'turn-a', requestId: 'request-q', answer: 'yes' },
      },
    ]);
  });

  it('claims a running turn found on resume, with what it is waiting for', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    transport.request = async <T>() => ({ ...thread, turns: [turn] }) as T;
    await agent.resume(thread.id);
    transport.handler?.({
      type: 'user-input.requested',
      threadId: thread.id,
      turnId: turn.id,
      requestId: 'request-2',
      question: 'Which one?',
      options: [],
    });
    expect(agent.activity(thread.id)).toEqual({
      turnId: turn.id,
      interactions: [expect.objectContaining({ kind: 'user-input', requestId: 'request-2' })],
    });
  });
});

describe('a goal', () => {
  it('tells how it stands, and that a turn at its limit is not a failure', async () => {
    const transport = new FakeTransport();
    const events: DesktopAgentEvent[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    await agent.capabilities();
    events.length = 0;
    const marker = { turn: 2, objective: 'A login' };
    const items: CompletedItem[] = [
      { id: 'i', type: 'user_message', completedAt: '', payload: { text: 'Go on', goal: marker } },
    ];
    const ended = (code: string): TurnSnapshot => ({
      ...{ ...turn, status: 'failed' },
      items: [
        ...items,
        { id: 'e', type: 'error', completedAt: '', payload: { code, message: code } },
      ],
    });
    transport.handler?.({ type: 'turn.started', threadId: thread.id, turn: { ...turn, items } });
    transport.handler?.({ type: 'turn.failed', threadId: thread.id, turn: ended('max_turns') });
    const goal: Goal = {
      ...{ threadId: thread.id, revision: 4, state: 'running' },
      ...{ turns: 2, used: 5, budget: 9 },
    };
    transport.handler?.({ type: 'goal.changed', threadId: thread.id, goal });
    expect(events).toEqual([
      expect.objectContaining({ type: 'turn_started', text: 'Go on', goal: marker }),
      expect.objectContaining({ kind: 'turn_done', stopReason: 'end_turn' }),
      { kind: 'goal', threadId: thread.id, goal },
    ]);
    // Any other error is one.
    const next = { ...turn, id: 'turn-next' };
    transport.handler?.({ type: 'turn.started', threadId: thread.id, turn: { ...next, items } });
    transport.handler?.({
      ...{ type: 'turn.failed', threadId: thread.id },
      turn: { ...ended('no_key'), id: next.id },
    });
    expect(events.slice(-2)).toEqual([
      expect.objectContaining({ type: 'error', error: 'no_key' }),
      expect.objectContaining({ kind: 'turn_done', stopReason: 'error' }),
    ]);
  });
});

describe('optional capabilities', () => {
  it('reads absent flags as not offered', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await expect(agent.capabilities()).resolves.toEqual({
      workspaces: false,
      attempts: false,
      goals: false,
      attention: false,
      changes: false,
      rewind: false,
      jobs: false,
      mcp: false,
      steering: false,
    });
    transport.initialized = {
      ...FakeTransport.server(),
      capabilities: {
        ...FakeTransport.server().capabilities,
        ...{
          workspaces: true,
          changes: true,
          rewind: true,
          jobs: true,
          mcp: true,
          steering: true,
        },
      },
    };
    await expect(agent.capabilities()).resolves.toEqual({
      workspaces: true,
      attempts: false,
      goals: false,
      attention: false,
      changes: true,
      rewind: true,
      jobs: true,
      mcp: true,
      steering: true,
    });
  });

  it('says when another server took over, and forgets the turns of the first', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    const agent = new DesktopProtocolAgent(transport, (event) => events.push(event));
    await agent.start({ threadId: thread.id, userMessage: 'wait' });
    transport.initialized = FakeTransport.server();
    await agent.capabilities();

    expect(events).toEqual([
      { kind: 'connected', reconnected: false },
      { kind: 'connected', reconnected: true },
    ]);
    expect(agent.activity(thread.id)).toBeUndefined();
  });

  it('passes on the queue revision and nothing else', async () => {
    const transport = new FakeTransport();
    const events: unknown[] = [];
    new DesktopProtocolAgent(transport, (event) => events.push(event));
    transport.handler?.({ type: 'attention.changed', revision: 7 });
    expect(events).toEqual([{ kind: 'attention', revision: 7 }]);
  });
});

// The sidebar removed threads through Tauri while the protocol served
// `thread/archive` — a second writer against storage the app-server owns.
describe('thread removal', () => {
  it('archives through the protocol', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await agent.archiveThread('thread-1');
    expect(transport.requests).toContainEqual({
      method: 'thread/archive',
      params: { threadId: 'thread-1' },
    });
  });

  it('deletes through the protocol', async () => {
    const transport = new FakeTransport();
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    await agent.deleteThread('thread-1');
    expect(transport.requests).toContainEqual({
      method: 'thread/delete',
      params: { threadId: 'thread-1' },
    });
  });

  it('says so when the server cannot manage threads', async () => {
    // Nothing else may change a session, so there is nothing to fall back to.
    const transport = new FakeTransport();
    const original = transport.connect.bind(transport);
    transport.connect = async () => {
      const init = await original();
      return { ...init, capabilities: { ...init.capabilities, threadManagement: false } };
    };
    const agent = new DesktopProtocolAgent(transport, () => undefined);
    for (const change of [
      () => agent.archiveThread('thread-1'),
      () => agent.deleteThread('thread-1'),
    ])
      await expect(change()).rejects.toThrow('This version of the app-server cannot');
    expect(transport.requests).toHaveLength(0);
  });
});
