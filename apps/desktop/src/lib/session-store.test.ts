// The store over the real protocol agent and a scripted server, so what is
// tested is the path an event or a reply actually takes.

import type {
  AttentionItem,
  InitializeResult,
  ProtocolEvent,
  ProtocolArguments,
  ProtocolMethod,
  ProtocolResult,
  ThreadSnapshot,
  TurnSnapshot,
} from '@deepcode/protocol';
import { PAYMENT_ACTION as CORE_PAYMENT_ACTION } from '@deepcode/core';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  conversationActivity,
  currentInteraction,
  PAYMENT_ACTION,
  type AgentEvt,
  type Conversation,
} from './conversation.js';
import { DesktopProtocolAgent, type ProtocolTransport } from './protocol-agent.js';
import type { Msg } from './repl-stream.js';
import { isUntouched, SessionStore, sessionStatuses, type SessionHost } from './session-store.js';
import type { AgentMode } from './slash-commands.js';

type Params = Record<string, unknown>;

class Server implements ProtocolTransport {
  private handler: (event: ProtocolEvent) => void = () => undefined;
  connection = { protocolVersion: 1, capabilities: {} } as InitializeResult;
  requests: Array<{ method: ProtocolMethod; params: Params }> = [];
  threads = new Map<string, ThreadSnapshot>();
  /** Per-method overrides, for failures and odd timing. */
  on: Partial<Record<ProtocolMethod, (params: Params) => unknown>> = {};
  private turns = 0;

  async connect(): Promise<InitializeResult> {
    return this.connection;
  }
  subscribe(handler: (event: ProtocolEvent) => void): () => void {
    this.handler = handler;
    return () => undefined;
  }
  emit(event: ProtocolEvent): void {
    this.handler(event);
  }

  async request<M extends ProtocolMethod>(
    method: M,
    ...sent: ProtocolArguments<M>
  ): Promise<ProtocolResult<M>> {
    type T = ProtocolResult<M>;
    const params: Record<string, unknown> = { ...sent[0] };
    this.requests.push({ method, params });
    const override = this.on[method];
    if (override) return (await override(params)) as T;
    const threadId = String(params.threadId);
    switch (method) {
      case 'thread/start':
        return this.addThread(`new-${this.threads.size + 1}`, String(params.cwd)) as T;
      case 'thread/resume':
        if (!this.threads.has(threadId)) throw new Error(`Thread not found: ${threadId}`);
        return structuredClone(this.threads.get(threadId)) as T;
      case 'turn/start':
        return this.begin(threadId, params.input as Params) as T;
      case 'turn/interrupt':
        return { interrupted: true } as T;
      default:
        return { accepted: true } as T;
    }
  }

  addThread(id: string, cwd = '/repo'): ThreadSnapshot {
    const thread = { id, cwd, createdAt: '', updatedAt: '', turns: [] };
    this.threads.set(id, thread);
    return structuredClone(thread);
  }
  begin(threadId: string, input?: Params): TurnSnapshot {
    const turn: TurnSnapshot = {
      id: `turn-${++this.turns}`,
      threadId,
      status: 'in_progress',
      startedAt: '',
      items: input ? [userMessage(input)] : [],
    };
    this.threads.get(threadId)!.turns.push(turn);
    this.emit({ type: 'turn.started', threadId, turn: structuredClone(turn) });
    return structuredClone(turn);
  }
  say(threadId: string, turnId: string, delta: string): void {
    this.emit({ type: 'item.delta', threadId, turnId, itemId: 'assistant', delta });
  }
  askApproval(
    threadId: string,
    turnId: string,
    requestId: string,
    toolName = 'Bash',
    rule?: string,
  ): void {
    this.emit({
      type: 'approval.requested',
      threadId,
      turnId,
      requestId,
      toolName,
      reason: 'requires approval: pnpm test',
      rule,
    });
  }
  /** Ends a turn as the server does: stored first, announced after. */
  end(threadId: string, status: 'completed' | 'interrupted' | 'failed' = 'completed', text = '') {
    const turn = this.threads.get(threadId)!.turns.at(-1)!;
    turn.status = status;
    if (text) turn.items.push(assistant(text));
    this.emit({ type: `turn.${status}`, threadId, turn: structuredClone(turn) });
  }
  sent(method: ProtocolMethod): Params[] {
    return this.requests.filter((r) => r.method === method).map((r) => r.params);
  }
}

const userMessage = (payload: Params) => ({
  id: 'input',
  type: 'user_message' as const,
  completedAt: '',
  payload,
});
const assistant = (text: string) => ({
  id: `item-${text}`,
  type: 'assistant_message' as const,
  completedAt: '',
  payload: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

/** What outlives a reload of the window. */
let stored: Map<string, string>;
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
};

function connect(server: Server): SessionStore {
  const agent: DesktopProtocolAgent = new DesktopProtocolAgent(server, (event) => {
    if (event.kind === 'event' || event.kind === 'turn_done') store.receive(event as AgentEvt);
    else if (event.kind === 'connected' && event.reconnected) store.reconnected();
  });
  const host = (): SessionHost => ({
    agent: {
      createSession: async ({ cwd }) => ({ sessionId: await agent.createThread(cwd) }),
      start: ({ sessionId, ...args }) => agent.start({ threadId: sessionId, ...args }),
      abort: ({ turnId }) => agent.abort(turnId),
      steer: ({ turnId, messageId, text }) => agent.steer(turnId, messageId, text),
      approve: ({ requestId, decision, rule, ...target }) =>
        agent.approve(requestId, decision, target, rule),
      answer: ({ requestId, answer, ...target }) => agent.answer(requestId, answer, target),
    },
    sessions: {
      resume: async ({ id }) => {
        const thread = await agent.resume(id);
        return { history: [], thread, activity: agent.activity(id) };
      },
      rewind: (method, params) => agent.rewind(method, params),
    },
  });
  const store = new SessionStore(host, storage);
  return store;
}

/** Everything the conversation's assistant said, in order. */
const spoken = (conversation: Conversation | undefined): string =>
  (conversation?.messages ?? [])
    .map((m: Msg) => (m.role === 'assistant' ? m.turn.text : ''))
    .join('');
const asked = (conversation: Conversation | undefined): string[] =>
  (conversation?.messages ?? []).flatMap((m) => (m.role === 'user' ? [m.text] : []));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let server: Server;
let store: SessionStore;
beforeEach(() => {
  stored = new Map();
  server = new Server();
  server.addThread('A', '/repo/a');
  server.addThread('B', '/repo/b');
  store = connect(server);
});

/** Open a thread and start a turn in it. */
async function run(threadId: string, text: string): Promise<{ key: string; turnId: string }> {
  await store.open(threadId);
  const { key } = store.active()!;
  await store.send(key, text);
  return { key, turnId: store.active()!.activeTurnId! };
}

describe('conversations side by side', () => {
  it('keeps A waiting for approval while B is used, and answers A afterwards', async () => {
    const a = await run('A', 'change the parser');
    server.say('A', a.turnId, 'I need to run the tests. ');
    server.askApproval('A', a.turnId, 'request-a');

    const b = await run('B', 'explain the build');
    expect(store.active()?.threadId).toBe('B');
    expect(currentInteraction(store.active()!)).toBeNull();
    server.say('B', b.turnId, 'It is a monorepo.');
    server.end('B', 'completed', 'It is a monorepo.');
    expect(sessionStatuses(store.getState())).toEqual({ A: 'approval' });

    await store.open('A');
    const waiting = store.active()!;
    expect(waiting.key).toBe(a.key);
    expect(asked(waiting)).toEqual(['change the parser']);
    expect(spoken(waiting)).toBe('I need to run the tests. ');
    expect(conversationActivity(waiting)).toBe('Awaiting approval');

    await store.approve(a.key, 'request-a', 'allow');
    server.say('A', a.turnId, 'Done.');
    server.end('A');

    expect(server.sent('approval/respond')).toEqual([
      { threadId: 'A', turnId: a.turnId, requestId: 'request-a', decision: 'allow' },
    ]);
    expect(server.sent('turn/interrupt')).toEqual([]);
    expect(conversationActivity(store.active()!)).toBe('Completed');
    expect(spoken(store.active())).toBe('I need to run the tests. Done.');
  });

  it('receives a request that arrives while the conversation is in the background', async () => {
    const a = await run('A', 'go');
    await store.open('B');
    server.askApproval('A', a.turnId, 'request-a');
    expect(sessionStatuses(store.getState())).toEqual({ A: 'approval' });
    expect(currentInteraction(store.active()!)).toBeNull();
    await store.open('A');
    expect(currentInteraction(store.active()!)).toMatchObject({ requestId: 'request-a' });
  });

  it('sorts interleaved output into its own transcript', async () => {
    const a = await run('A', 'one');
    const b = await run('B', 'two');
    for (const word of ['alpha ', 'beta ', 'gamma ']) {
      server.say('A', a.turnId, `a-${word}`);
      server.say('B', b.turnId, `b-${word}`);
    }
    server.emit({
      type: 'usage.updated',
      threadId: 'A',
      turnId: a.turnId,
      usage: {
        model: 'deepseek-chat',
        inputTokens: 900,
        outputTokens: 30,
        cacheReadTokens: 600,
      },
    });
    server.end('A');
    server.say('B', b.turnId, 'b-last');

    expect(spoken(store.byThread('A'))).toBe('a-alpha a-beta a-gamma ');
    expect(spoken(store.byThread('B'))).toBe('b-alpha b-beta b-gamma b-last');
    expect(store.byThread('A')).toMatchObject({
      busy: false,
      contextTokens: 930,
      spent: { inputTokens: 900, cacheReadTokens: 600, outputTokens: 30 },
    });
    expect(store.byThread('B')).toMatchObject({
      busy: true,
      contextTokens: 0,
      spent: { inputTokens: 0, costYuan: 0 },
    });
  });

  it('shows each message once after switching back and forth', async () => {
    const a = await run('A', 'one');
    server.say('A', a.turnId, 'halfway ');
    for (const id of ['B', 'A', 'B', 'A']) {
      await store.open(id);
      await settle();
    }
    server.say('A', a.turnId, 'there');
    server.end('A', 'completed', 'halfway there');
    await store.open('B');
    await store.open('A');
    await settle();
    expect(spoken(store.active())).toBe('halfway there');
    expect(asked(store.active())).toEqual(['one']);
  });

  it('stops the turn it was asked to stop, not the one on screen', async () => {
    const a = await run('A', 'one');
    const b = await run('B', 'two');
    await store.stop(a.key);
    expect(server.sent('turn/interrupt')).toEqual([{ threadId: 'A', turnId: a.turnId }]);
    server.end('A', 'interrupted');
    server.end('A', 'interrupted');
    expect(store.byThread('A')).toMatchObject({ busy: false, outcome: 'Interrupted' });
    const said = store.byThread('A')!.messages.filter(({ role }) => role === 'system');
    expect(said).toEqual([{ role: 'system', text: 'Interrupted' }]);
    expect(store.byThread('B')).toMatchObject({ busy: true, activeTurnId: b.turnId });
  });

  it('marks an ending nobody watched until its conversation is opened', async () => {
    await run('A', 'one');
    await run('B', 'two');
    server.end('A', 'failed');
    expect(sessionStatuses(store.getState())).toEqual({ A: 'failed', B: 'running' });
    await store.open('A');
    expect(sessionStatuses(store.getState())).toEqual({ B: 'running' });
  });

  it('keeps the draft and mode each conversation was left with', async () => {
    await store.open('A');
    const a = store.active()!.key;
    store.edit(a, { draft: 'half a thought', mode: 'plan' });
    await store.open('B');
    store.configure(store.active()!.key, { mode: 'default' });
    await store.open('A');
    store.configure(a, { mode: 'default' });
    expect(store.active()).toMatchObject({ draft: 'half a thought', mode: 'plan' });
  });
});

describe('starting a turn', () => {
  it('survives a turn that is over before turn/start answers', async () => {
    server.on['turn/start'] = (params) => {
      const threadId = String(params.threadId);
      const turn = server.begin(threadId);
      server.say(threadId, turn.id, 'Already done.');
      server.end(threadId);
      return turn;
    };
    const key = store.startDraft({ cwd: '/repo' });
    await expect(store.send(key, 'quick one')).resolves.toBe(true);
    expect(store.active()).toMatchObject({ busy: false, activeTurnId: null, outcome: 'Completed' });
    expect(spoken(store.active())).toBe('Already done.');
    // Not stuck: the next one starts.
    delete server.on['turn/start'];
    await expect(store.send(key, 'and another')).resolves.toBe(true);
    expect(store.active()?.busy).toBe(true);
  });

  it('allows one turn per conversation and leaves the others free', async () => {
    const a = await run('A', 'one');
    await expect(store.send(a.key, 'again')).resolves.toBe(false);
    await store.open('B');
    await expect(store.send(store.active()!.key, 'two')).resolves.toBe(true);
    expect(server.sent('turn/start').map((p) => p.threadId)).toEqual(['A', 'B']);
  });

  it('finishes starting a new conversation after the user has moved on', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    server.on['thread/start'] = async (params) => {
      await held;
      return server.addThread('late', String(params.cwd));
    };
    const key = store.startDraft({ cwd: '/repo' });
    const sending = store.send(key, 'start this');
    await store.open('B');
    release();
    await sending;
    expect(store.active()?.threadId).toBe('B');
    expect(store.byThread('late')).toMatchObject({ key, busy: true, cwd: '/repo' });
    expect(asked(store.byThread('late'))).toEqual(['start this']);
  });

  it('returns the text when a start fails, and retries on the same thread', async () => {
    server.on['turn/start'] = () => {
      throw new Error('writer is locked');
    };
    const key = store.startDraft({ cwd: '/repo' });
    await expect(store.send(key, 'keep this')).resolves.toBe(false);
    expect(store.active()).toMatchObject({ busy: false, draft: 'keep this', outcome: 'Failed' });
    delete server.on['turn/start'];
    await store.send(key, 'keep this');
    expect(server.sent('thread/start')).toHaveLength(1);
  });

  it('follows a turn whose start response was lost', async () => {
    server.on['turn/start'] = (params) => {
      server.begin(String(params.threadId));
      throw new Error('app-server request timed out: turn/start');
    };
    const key = store.startDraft({ cwd: '/repo' });
    await store.send(key, 'slow');
    expect(store.active()).toMatchObject({ busy: true, draft: '' });
    server.askApproval(store.active()!.threadId!, store.active()!.activeTurnId!, 'request-1');
    expect(conversationActivity(store.active()!)).toBe('Awaiting approval');
  });
});

describe('messages written while a turn runs', () => {
  const texts = () => store.byThread('A')!.queue.map(({ text }) => text);
  const inputs = () =>
    server.sent('turn/start').map(({ input }) => (input as { text: string }).text);

  it('are sent in order, each after the turn before it, without touching the draft', async () => {
    const { key } = await run('A', 'one');
    await store.submit(key, 'two');
    await store.submit(key, 'three');
    store.edit(key, { draft: 'half a thought' });
    expect(inputs()).toEqual(['one']);
    expect(texts()).toEqual(['two', 'three']);

    server.end('A');
    // At once, so nothing else can start in between and no notice is due.
    expect(store.byThread('A')).toMatchObject({ busy: true, draft: 'half a thought' });
    await settle();
    expect(inputs()).toEqual(['one', 'two']);
    server.end('A');
    await settle();
    expect(inputs()).toEqual(['one', 'two', 'three']);
    server.end('A');
    await settle();
    expect(store.byThread('A')).toMatchObject({ busy: false, queue: [], draft: 'half a thought' });
    expect(asked(store.byThread('A'))).toEqual(['one', 'two', 'three']);
  });

  it.each(['failed', 'interrupted'] as const)(
    'wait for the user after a turn that %s',
    async (status) => {
      const { key } = await run('A', 'one');
      await store.submit(key, 'two');
      server.end('A', status);
      await settle();
      expect(inputs()).toEqual(['one']);
      expect(store.byThread('A')).toMatchObject({ busy: false, queuePaused: true });

      // Something else can go first; the queue still waits for a word.
      await store.submit(key, 'fix that');
      server.end('A');
      await settle();
      expect(inputs()).toEqual(['one', 'fix that']);
      store.resumeQueue(key);
      await settle();
      expect(inputs()).toEqual(['one', 'fix that', 'two']);
    },
  );

  it('wait for an approval as well, and are not taken for its answer', async () => {
    const { key, turnId } = await run('A', 'one');
    server.askApproval('A', turnId, 'request-1');
    await store.submit(key, 'allow');
    expect(server.sent('approval/respond')).toEqual([]);
    expect(texts()).toEqual(['allow']);
  });

  it('go into it on request, and count as sent once it has read them', async () => {
    const { key, turnId } = await run('A', 'one');
    server.say('A', turnId, 'Looking.');
    await store.submit(key, 'later');
    await store.submit(key, 'now', { steer: true });
    const [, now] = store.byThread('A')!.queue;
    expect(server.sent('turn/steer')).toEqual([
      { threadId: 'A', turnId, messageId: now!.id, text: 'now' },
    ]);
    expect(now).toMatchObject({ given: true });
    // It is out of the user's hands, and given only once.
    store.unqueue(key, now!.id, { edit: true });
    await store.steer(key, now!.id);
    expect(texts()).toEqual(['later', 'now']);
    expect(server.sent('turn/steer')).toHaveLength(1);

    server.emit({ type: 'turn.steered', threadId: 'A', turnId, messageId: now!.id, text: 'now' });
    server.say('A', turnId, 'Will do.');
    expect(texts()).toEqual(['later']);
    expect(store.byThread('A')!.messages.map(({ role }) => role)).toEqual([
      ...['user', 'assistant', 'user', 'assistant'],
    ]);
    server.end('A');
    await settle();
    expect(inputs()).toEqual(['one', 'later']);
  });

  it('get a turn of their own if the one they were given to did not read them', async () => {
    const { key } = await run('A', 'one');
    await store.submit(key, 'two', { steer: true });
    server.end('A', 'interrupted');
    expect(store.byThread('A')).toMatchObject({ queuePaused: true });
    expect(store.byThread('A')!.queue[0]!.given).toBeFalsy();
    store.resumeQueue(key);
    await settle();
    expect(inputs()).toEqual(['one', 'two']);
  });

  it.each([
    ['takes none', () => ({ accepted: false }), 1],
    [
      'does not take them',
      () => {
        throw new Error('too many');
      },
      1,
    ],
  ])('stay in the queue if the turn %s', async (_, answer, notes) => {
    const { key } = await run('A', 'one');
    server.on['turn/steer'] = answer;
    await store.submit(key, 'two', { steer: true });
    expect(texts()).toEqual(['two']);
    expect(store.byThread('A')!.queue[0]!.given).toBe(false);
    const said = store.byThread('A')!.messages.filter(({ role }) => role === 'system');
    expect(said).toHaveLength(notes);
  });

  it('are sent as usual if the turn was over by the time', async () => {
    const { key } = await run('A', 'one');
    server.on['turn/steer'] = () => {
      server.end('A');
      return { accepted: false };
    };
    await store.submit(key, 'two', { steer: true });
    await settle();
    expect(inputs()).toEqual(['one', 'two']);
    expect(asked(store.byThread('A'))).toEqual(['one', 'two']);
    expect(store.byThread('A')!.messages.some(({ role }) => role === 'system')).toBe(false);
  });

  it('stay in the queue when they cannot be sent', async () => {
    const { key } = await run('A', 'one');
    await store.submit(key, 'two');
    await store.submit(key, 'three');
    await store.open('B');
    server.on['turn/start'] = () => {
      throw new Error('writer is locked');
    };
    server.end('A');
    await settle();
    expect(texts()).toEqual(['two', 'three']);
    expect(store.byThread('A')).toMatchObject({
      busy: false,
      queuePaused: true,
      unseen: 'failed',
      draft: '',
    });
    delete server.on['turn/start'];
    store.resumeQueue(key);
    await settle();
    expect(inputs().at(-1)).toBe('two');
    expect(texts()).toEqual(['three']);
  });

  it('hold what a panel hands over, without touching the composer', async () => {
    await store.open('A');
    const { key } = store.active()!;
    store.edit(key, { draft: 'half a thought' });
    expect(store.handOver(key, 'my review')).toBe(true);
    await settle();
    expect(inputs()).toEqual(['my review']);
    store.handOver(key, 'a failed check');
    await settle();
    expect(texts()).toEqual(['a failed check']);
    expect(store.byThread('A')!.draft).toBe('half a thought');
    // It waits like the rest while the queue does.
    server.end('A', 'interrupted');
    store.handOver(key, 'another');
    await settle();
    expect(inputs()).toEqual(['my review']);
    expect(texts()).toEqual(['a failed check', 'another']);
    expect(store.handOver('gone', 'x')).toBe(false);
  });

  it('can be taken back or dropped', async () => {
    const { key } = await run('A', 'one');
    for (const text of ['two', 'three']) await store.submit(key, text);
    store.edit(key, { draft: 'and' });
    const [two, three] = store.byThread('A')!.queue;
    store.unqueue(key, two!.id, { edit: true });
    expect(store.byThread('A')!.draft).toBe('two\nand');
    server.end('A', 'interrupted');
    store.unqueue(key, three!.id);
    expect(store.byThread('A')).toMatchObject({ queue: [], queuePaused: false });
    store.unqueue(key, three!.id, { edit: true });
    expect(store.byThread('A')!.draft).toBe('two\nand');
  });

  it('are not forgotten with an idle conversation', async () => {
    const { key } = await run('A', 'one');
    await store.submit(key, 'two');
    server.end('A', 'interrupted');
    for (let i = 0; i < 25; i++) {
      server.addThread(`other-${i}`);
      await store.open(`other-${i}`);
    }
    expect(texts()).toEqual(['two']);
  });
});

describe('going back to before a message', () => {
  /** Two finished turns; the second wrote a file and a plan. */
  async function talk(): Promise<{ key: string; turns: string[] }> {
    const a = await run('A', 'one');
    server.end('A', 'completed', 'first reply');
    await store.send(a.key, 'two');
    const turnId = store.active()!.activeTurnId!;
    const target = { threadId: 'A', turnId };
    server.emit({ type: 'reasoning.delta', ...target, itemId: 'r', delta: 'only streamed' });
    for (const [itemId, name, input] of [
      ['w', 'Write', { file_path: 'b.ts' }],
      ['p', 'TodoWrite', { todos: [{ content: 'test it', status: 'pending' }] }],
    ] as const)
      server.emit({ type: 'tool.started', ...target, itemId, name, input });
    server.end('A', 'completed', 'second reply');
    return { key: a.key, turns: [a.turnId, turnId] };
  }

  /** What the real one does to the thread. */
  let taken: TurnSnapshot[];
  beforeEach(() => {
    server.on['rewind/apply'] = ({ turns, files }) => {
      const thread = server.threads.get('A')!;
      const gone = turns as string[];
      taken = thread.turns.filter(({ id }) => gone.includes(id));
      thread.turns = thread.turns.filter(({ id }) => !gone.includes(id));
      thread.removedTurns = taken.map((turn) => ({ ...turn, items: [] }));
      const put = files as string[];
      thread.rewound = {
        ...{ at: 'then', after: thread.turns.at(-1)?.id ?? null, turns: gone },
        files: put.length,
      };
      return { thread: structuredClone(thread), files: put };
    };
    server.on['rewind/undo'] = () => {
      const thread = server.threads.get('A')!;
      thread.turns.push(...taken);
      delete thread.rewound;
      return { thread: structuredClone(thread), files: [] };
    };
  });

  it('takes the turns out, and brings them back as they were', async () => {
    const { key, turns } = await talk();
    store.edit(key, { draft: 'half a thought' });
    const before = store.active()!;
    expect(before).toMatchObject({ recentFiles: ['b.ts'], todos: [{ content: 'test it' }] });

    await store.rewind(key, { turnId: turns[1]!, turns: [turns[1]!], files: ['b.ts'] });
    expect(server.sent('rewind/apply')).toEqual([
      { threadId: 'A', turnId: turns[1], turns: [turns[1]], files: ['b.ts'] },
    ]);
    expect(asked(store.active())).toEqual(['one']);
    expect(store.active()).toMatchObject({
      ...{ turnIds: [turns[0]], recentFiles: [], todos: [], outcome: 'Ready', rewinding: false },
      draft: 'two\nhalf a thought',
      rewound: { at: 'then', turns: 1, files: 1 },
    });

    expect(await store.undoRewind(key)).toEqual([]);
    expect(server.sent('rewind/undo')).toEqual([
      { threadId: 'A', at: 'then', skipConflicts: false },
    ]);
    // Not from the server: that has nothing of what was only streamed.
    expect(store.active()!.messages).toEqual(before.messages);
    expect(store.active()).toMatchObject({
      ...{ turnIds: turns, recentFiles: ['b.ts'], todos: before.todos },
      ...{ draft: 'half a thought', rewound: null },
    });
  });

  it('leaves the conversation alone if only files were put back', async () => {
    const { key, turns } = await talk();
    const { messages } = store.active()!;
    await store.rewind(key, { turnId: turns[1]!, turns: [], files: ['b.ts'] });
    expect(store.active()).toMatchObject({ messages, turnIds: turns, draft: '' });
    expect(store.active()!.rewound).toMatchObject({ turns: 0, files: 1 });
    store.edit(key, { draft: '\nmine' });
    await store.undoRewind(key);
    expect(store.active()).toMatchObject({ messages, turnIds: turns, draft: '\nmine' });
  });

  it('can be undone after a reload, until the next turn', async () => {
    const { key, turns } = await talk();
    await store.rewind(key, { turnId: turns[0]!, turns, files: [] });
    expect(store.active()!.messages).toEqual([]);
    store = connect(server);
    await store.open('A');
    const { key: again, rewound } = store.active()!;
    expect(rewound).toEqual({ at: 'then', turns: 2, files: 0 });
    await store.undoRewind(again);
    expect(asked(store.active())).toEqual(['one', 'two']);
    expect(spoken(store.active())).toBe('first replysecond reply');

    await store.rewind(again, { turnId: turns[1]!, turns: [turns[1]!], files: [] });
    await store.send(again, 'something else');
    expect(store.active()!.rewound).toBeNull();
    // Nothing that was undone is in the composer still.
    expect(asked(store.active())).toEqual(['one', 'something else']);
  });

  it('keeps what is sent meanwhile until it is done', async () => {
    const { key, turns } = await talk();
    const apply = server.on['rewind/apply']!;
    let finish!: () => void;
    server.on['rewind/apply'] = async (params) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return apply(params);
    };
    const rewinding = store.rewind(key, { turnId: turns[1]!, turns: [turns[1]!], files: [] });
    await settle();
    await store.submit(key, 'three');
    await expect(store.send(key, 'at once')).resolves.toBe(false);
    await expect(store.undoRewind(key)).rejects.toThrow('works once this turn has ended');
    expect(server.sent('turn/start')).toHaveLength(2);
    finish();
    await rewinding;
    await settle();
    expect(asked(store.active())).toEqual(['one', 'three']);
    expect(store.active()!.busy).toBe(true);
  });

  it('says why it was refused, and which files stop an undo', async () => {
    const { key, turns } = await talk();
    const { messages } = store.active()!;
    const request = { turnId: turns[1]!, turns: [turns[1]!], files: [] };
    const apply = server.on['rewind/apply']!;
    server.on['rewind/apply'] = () => {
      throw new Error('invalid_request: The conversation has changed since. Nothing was done.');
    };
    await expect(store.rewind(key, request)).rejects.toThrow('Nothing was done');
    expect(store.active()).toMatchObject({ messages, rewinding: false, rewound: null });

    // Done, but the answer got lost.
    server.on['rewind/apply'] = (params) => {
      apply(params);
      throw new Error('connection lost');
    };
    await expect(store.rewind(key, request)).rejects.toThrow('connection lost');
    expect(asked(store.active())).toEqual(['one']);
    expect(store.active()!.rewound).toMatchObject({ turns: 1 });

    const conflicts = [{ path: 'b.ts', action: 'restore', conflict: 'it has changed since' }];
    const undo = server.on['rewind/undo']!;
    server.on['rewind/undo'] = (params) => (params.skipConflicts ? undo(params) : { conflicts });
    expect(await store.undoRewind(key)).toEqual(conflicts);
    expect(asked(store.active())).toEqual(['one']);
    expect(await store.undoRewind(key, { skipConflicts: true })).toEqual([]);
    expect(asked(store.active())).toEqual(['one', 'two']);
  });

  it('still counts what was paid for, and only the context that is left', async () => {
    const model = {
      ...{ model: 'deepseek-chat', inputTokens: 1000, outputTokens: 0 },
      ...{ cacheReadTokens: 0, reasoningTokens: 0 },
    };
    const { key, turns } = await talk();
    server.threads.get('A')!.turns.forEach((turn, at) => {
      turn.usage = { models: [model], contextTokens: 100 * (at + 1) };
    });
    await store.rewind(key, { turnId: turns[1]!, turns: [turns[1]!], files: [] });
    expect(store.active()!.contextTokens).toBe(100);
    store = connect(server);
    await store.open('A');
    expect(store.active()).toMatchObject({ contextTokens: 100, spent: { inputTokens: 2000 } });
  });

  it('notices one that was done elsewhere', async () => {
    const { turns } = await talk();
    await server.on['rewind/apply']!({ turns: [turns[1]], files: [] });
    await store.open('B');
    await store.open('A');
    await settle();
    expect(asked(store.active())).toEqual(['one']);
    expect(store.active()!.rewound).toMatchObject({ turns: 1 });
  });
});

describe('replies', () => {
  it('sends one reply per request and shows why one failed', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'request-a');
    server.on['approval/respond'] = () => {
      throw new Error('pipe closed');
    };
    const first = store.approve(a.key, 'request-a', 'allow');
    await store.approve(a.key, 'request-a', 'deny');
    await first;
    expect(server.sent('approval/respond')).toHaveLength(1);
    expect(currentInteraction(store.active()!)).toMatchObject({
      responding: false,
      error: expect.stringContaining('Could not send decision'),
    });
  });

  it('comes back to an earlier request once a later one is answered', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'first', 'Write');
    server.askApproval('A', a.turnId, 'second', 'Bash');
    expect(currentInteraction(store.active()!)).toMatchObject({ requestId: 'second' });
    await store.approve(a.key, 'second', 'allow');
    expect(currentInteraction(store.active()!)).toMatchObject({ requestId: 'first' });
  });

  it('replies from the queue through the conversation that is loaded', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'request-a');
    await store.open('B');
    await expect(
      store.resolve(approvalItem('A', a.turnId, 'request-a'), { decision: 'deny' }),
    ).resolves.toBeNull();
    expect(server.sent('approval/respond')).toEqual([
      { threadId: 'A', turnId: a.turnId, requestId: 'request-a', decision: 'deny' },
    ]);
    expect(sessionStatuses(store.getState())).toEqual({ A: 'running' });
  });

  it('replies from the queue to a session that was never opened', async () => {
    await store.open('B');
    server.on['approval/respond'] = (params) => {
      if (params.requestId === 'gone') throw new Error('Pending approval request not found: gone');
      return { accepted: true };
    };
    const item = approvalItem('A', 'turn-x', 'request-x');
    await expect(store.resolve(item, { decision: 'allow' })).resolves.toBeNull();
    expect(server.sent('approval/respond').at(-1)).toMatchObject({
      threadId: 'A',
      turnId: 'turn-x',
    });
    await expect(
      store.resolve(approvalItem('A', 'turn-x', 'gone'), { decision: 'allow' }),
    ).resolves.toContain('not found');
  });
});

describe('statuses', () => {
  it('takes the queue’s word only for sessions that are not open here', async () => {
    const queue = [approvalItem('A', 'turn-x', 'one'), approvalItem('B', 'turn-y', 'two')];
    await store.open('B');
    expect(sessionStatuses(store.getState(), queue)).toEqual({ A: 'approval' });
  });
});

describe('opening a session', () => {
  it('does not take the screen back from a conversation started meanwhile', async () => {
    const opening = store.open('A');
    const key = store.startDraft({ cwd: '/repo' });
    await expect(opening).resolves.toBe(false);
    expect(store.getState().activeKey).toBe(key);
  });

  it('leaves the current conversation as the target when another cannot be read', async () => {
    await store.open('A');
    await expect(store.open('missing')).rejects.toThrow('Thread not found');
    expect(store.active()?.threadId).toBe('A');
    await store.send(store.active()!.key, 'continue here');
    expect(server.sent('turn/start')).toMatchObject([{ threadId: 'A' }]);
  });

  it('lets the last of two overlapping opens win', async () => {
    const release: Record<string, () => void> = {};
    server.on['thread/resume'] = async ({ threadId }) => {
      await new Promise<void>((resolve) => (release[String(threadId)] = resolve));
      return server.threads.get(String(threadId));
    };
    const a = store.open('A');
    const b = store.open('B');
    await settle();
    release.B!();
    await expect(b).resolves.toBe(true);
    release.A!();
    await expect(a).resolves.toBe(false);
    expect(store.active()?.threadId).toBe('B');
  });

  it('picks up a turn that ran elsewhere, and keeps its own record otherwise', async () => {
    const a = await run('A', 'one');
    server.emit({
      type: 'reasoning.delta',
      threadId: 'A',
      turnId: a.turnId,
      itemId: 'r',
      delta: 'only streamed',
    });
    server.end('A', 'completed', 'stored');
    await store.open('B');
    await store.open('A');
    await settle();
    expect(JSON.stringify(store.active()?.messages)).toContain('only streamed');

    server.threads.get('A')!.turns.push({
      id: 'from-the-cli',
      threadId: 'A',
      status: 'completed',
      startedAt: '',
      items: [assistant('written in a terminal')],
    });
    await store.open('B');
    await store.open('A');
    await settle();
    expect(spoken(store.active())).toBe('storedwritten in a terminal');
  });

  it('shows what another session wrote, and keeps it out of the composer', async () => {
    const a = await run('A', 'one');
    server.end('A', 'completed', 'first reply');
    const from = { threadId: 'B', turnId: 'b', title: 'The other', root: 'b', hop: 1 };
    const turn = server.begin('A', { text: 'What now?', mode: 'default', from });
    server.say('A', turn.id, 'This now.');
    expect(store.active()).toMatchObject({ busy: true, activeTurnId: turn.id });
    expect(store.active()!.messages.at(-2)).toEqual({
      ...{ role: 'user', text: 'What now?', turnId: turn.id, from },
    });
    server.end('A', 'completed', 'This now.');
    expect(asked(store.active())).toEqual(['one', 'What now?']);

    // Going back to before it does not make it something the user wants to say.
    const thread = server.threads.get('A')!;
    server.on['rewind/apply'] = () => ({
      thread: { ...structuredClone(thread), turns: structuredClone(thread.turns.slice(0, 1)) },
      files: [],
    });
    await store.rewind(a.key, { turnId: turn.id, turns: [turn.id], files: [] });
    expect(store.active()).toMatchObject({ draft: '' });
    expect(asked(store.active())).toEqual(['one']);
  });

  it('keeps what a goal said out of the composer', async () => {
    const a = await run('A', 'one');
    server.end('A', 'completed', 'first reply');
    const goal = { turn: 1, objective: 'A login' };
    const turn = server.begin('A', { text: 'Work towards this.', mode: 'acceptEdits', goal });
    expect(store.active()!.messages.at(-1)).toEqual({
      ...{ role: 'user', text: 'Work towards this.', turnId: turn.id, goal },
    });
    server.end('A', 'completed', 'Done.');
    const thread = server.threads.get('A')!;
    server.on['rewind/apply'] = () => ({
      thread: { ...structuredClone(thread), turns: structuredClone(thread.turns.slice(0, 1)) },
      files: [],
    });
    await store.rewind(a.key, { turnId: turn.id, turns: [turn.id], files: [] });
    expect(store.active()).toMatchObject({ draft: '' });
    expect(asked(store.active())).toEqual(['one']);
  });

  it('joins a running turn after a reload and completes its transcript at the end', async () => {
    const turn = server.begin('A');
    server.say('A', turn.id, 'said before the reload. ');
    store = connect(server); // a new renderer: everything held in memory is gone
    await store.open('A');
    expect(store.active()).toMatchObject({ busy: true, activeTurnId: turn.id, partial: true });

    store.hydrate([approvalItem('A', turn.id, 'request-a')]);
    expect(conversationActivity(store.active()!)).toBe('Awaiting approval');
    await store.approve(store.active()!.key, 'request-a', 'allow');
    // A queue reading taken before the reply must not ask again.
    store.hydrate([approvalItem('A', turn.id, 'request-a')]);
    expect(currentInteraction(store.active()!)).toBeNull();

    server.say('A', turn.id, 'And after.');
    server.end('A', 'completed', 'said before the reload. And after.');
    await settle();
    expect(spoken(store.active())).toBe('said before the reload. And after.');
    expect(store.active()).toMatchObject({ busy: false, partial: false });
  });

  it('asks a replacement server what became of a running turn', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'request-a');
    server.threads.get('A')!.turns.at(-1)!.status = 'interrupted';
    server.connection = { ...server.connection };
    await store.open('B'); // any request notices the new connection
    await settle();
    expect(store.byThread('A')).toMatchObject({
      busy: false,
      interactions: [],
      outcome: 'Interrupted',
    });
  });
});

describe('unsent conversations', () => {
  it('returns to unsent text, and starts clean on /clear', async () => {
    const key = store.startDraft({ cwd: '/repo' });
    store.edit(key, { draft: 'not yet' });
    await store.open('A');
    expect(store.startDraft({ cwd: '/repo' })).toBe(key);
    expect(store.active()?.draft).toBe('not yet');
    const cleared = store.startDraft({ cwd: '/repo', fresh: true });
    expect(cleared).not.toBe(key);
    expect(store.active()).toMatchObject({ messages: [], draft: '' });
  });

  it('drops idle conversations it can read again, never a live or unread one', async () => {
    await run('A', 'one');
    for (let i = 0; i < 30; i++) {
      server.addThread(`idle-${i}`);
      await store.open(`idle-${i}`);
    }
    const kept = Object.values(store.getState().conversations).map((c) => c.threadId);
    expect(kept).toContain('A');
    expect(kept).toContain('idle-29');
    expect(kept).not.toContain('idle-0');
  });
});

describe('a payment', () => {
  it('is noted without a claim about how often it was allowed', async () => {
    expect(PAYMENT_ACTION).toBe(CORE_PAYMENT_ACTION);
    const a = await run('A', 'one');
    for (const [requestId, tool] of [
      ['pay', PAYMENT_ACTION],
      ['bash', 'Bash'],
    ] as const) {
      server.askApproval('A', a.turnId, requestId, tool);
      await store.approve(a.key, requestId, 'allow');
    }
    const notes = store.active()!.messages.flatMap((m) => (m.role === 'system' ? [m.text] : []));
    expect(notes).toEqual(['payment.send · Allowed', 'Bash · Allowed once']);
  });
});

describe('"always allow"', () => {
  const rule = 'Bash(=pnpm test)';

  it('sends back the rule that was shown, from the conversation and from the queue', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'here', 'Bash', rule);
    expect(store.active()!.interactions).toMatchObject([{ rule }]);
    await store.approve(a.key, 'here', 'always');
    expect(store.active()!.messages.at(-1)).toMatchObject({
      text: `Always allowed in this project · ${rule}`,
    });

    await store.open('B');
    const item = { ...approvalItem('C', 'turn-x', 'there'), rule };
    await expect(store.resolve(item, { decision: 'always' })).resolves.toBeNull();
    expect(server.sent('approval/respond')).toMatchObject([
      { requestId: 'here', decision: 'always', rule },
      { requestId: 'there', decision: 'always', rule },
    ]);
  });

  it('does not send a rule with a single approval', async () => {
    const a = await run('A', 'one');
    server.askApproval('A', a.turnId, 'here', 'Bash', rule);
    await store.approve(a.key, 'here', 'allow');
    expect(server.sent('approval/respond')[0]).not.toHaveProperty('rule');
  });
});

describe('the mode a session reopens in', () => {
  /** Opens as the screen does: read, then given the settings defaults. */
  async function reopen(threadId: string, defaults: { mode?: AgentMode }) {
    await store.open(threadId);
    const { key, mode } = store.active()!;
    store.configure(key, defaults);
    return { key, atOnce: mode, mode: store.active()!.mode };
  }
  async function openOthers() {
    for (let i = 0; i < 25; i++) {
      server.addThread(`idle-${i}`);
      await store.open(`idle-${i}`);
    }
    expect(store.byThread('A')).toBeUndefined();
  }

  it('is never looser than it was left in, however it was forgotten', async () => {
    const { key } = await reopen('A', { mode: 'acceptEdits' });
    await store.send(key, 'one');
    server.end('A');
    store.edit(key, { mode: 'plan' }); // after the last turn, so no turn has it
    await openOthers();
    // Before the settings are read as well as after.
    expect(await reopen('A', { mode: 'acceptEdits' })).toMatchObject({
      atOnce: 'plan',
      mode: 'plan',
    });

    store = connect(server); // the window was reloaded, or the app restarted
    expect(await reopen('A', { mode: 'bypassPermissions' })).toMatchObject({
      atOnce: 'plan',
      mode: 'plan',
    });
    await store.send(store.active()!.key, 'two');
    expect(server.sent('turn/start').at(-1)).toMatchObject({ input: { mode: 'plan' } });
  });

  it('takes the last turn’s mode when nothing was chosen since', async () => {
    const plan = userMessage({ text: 'from another window', mode: 'plan' });
    const from = { threadId: 'B', turnId: 'b', title: 'The other', root: 'b', hop: 1 };
    const message = userMessage({ text: 'from another session', mode: 'default', from });
    const goal = { turn: 1, objective: 'A login' };
    const ofGoal = userMessage({ text: 'Work.', mode: 'bypassPermissions', goal });
    server.threads.get('A')!.turns.push(
      { id: 't1', threadId: 'A', status: 'completed', startedAt: '', items: [plan] },
      // A review action carries no mode of its own.
      { id: 't2', threadId: 'A', status: 'completed', startedAt: '', items: [] },
      // The user did not choose what a message of another session runs in.
      { id: 't2b', threadId: 'A', status: 'completed', startedAt: '', items: [message] },
      // Nor does what a goal may do say anything about their messages.
      { id: 't2c', threadId: 'A', status: 'completed', startedAt: '', items: [ofGoal] },
    );
    const { key, mode } = await reopen('A', { mode: 'acceptEdits' });
    expect(mode).toBe('plan');
    // A choice counts until a later turn runs in another mode somewhere else.
    store.edit(key, { mode: 'acceptEdits' });
    store = connect(server);
    expect(await reopen('A', { mode: 'acceptEdits' })).toMatchObject({ mode: 'acceptEdits' });
    server.threads
      .get('A')!
      .turns.push({ id: 't3', threadId: 'A', status: 'completed', startedAt: '', items: [plan] });
    store = connect(server);
    expect(await reopen('A', { mode: 'acceptEdits' })).toMatchObject({ mode: 'plan' });
  });

  it('has the agent plan a goal without changing how the user goes on', async () => {
    const key = store.startDraft({ cwd: '/repo' });
    store.edit(key, { mode: 'acceptEdits', draft: 'something else' });
    const [threadId, same] = await Promise.all([store.threadOf(key), store.threadOf(key)]);
    expect(same).toBe(threadId);
    expect(await store.send(key, 'I want a login', undefined, 'plan')).toBe(true);
    const turn = server.threads.get(threadId)!.turns.at(-1)!;
    expect(turn.items[0]!.payload).toMatchObject({ text: 'I want a login', mode: 'plan' });
    expect(store.active()).toMatchObject({
      threadId,
      mode: 'acceptEdits',
      draft: 'something else',
    });
    server.end(threadId, 'completed', 'What about this?');
    store = connect(server);
    expect(await reopen(threadId, { mode: 'acceptEdits' })).toMatchObject({ mode: 'acceptEdits' });
  });

  it('has the list read again when the first turn names the session', async () => {
    const key = store.startDraft({ cwd: '/repo' });
    const read = () => store.getState().revision;
    let before = read();
    const threadId = await store.threadOf(key);
    expect(read()).toBeGreaterThan(before);
    before = read();
    // Whoever begins it, such as a goal.
    server.begin(threadId, { text: 'Work', goal: { turn: 1, objective: 'A login' } });
    expect(read()).toBeGreaterThan(before);
    server.end(threadId, 'completed', 'Done.');
    before = read();
    server.begin(threadId, { text: 'More' });
    expect(read()).toBe(before);
  });

  it('counts a choice made before the first turn, even if that never started', async () => {
    const key = store.startDraft({ cwd: '/repo' });
    store.edit(key, { mode: 'plan' });
    server.on['turn/start'] = () => {
      throw new Error('offline');
    };
    expect(await store.send(key, 'one')).toBe(false);
    const { threadId } = store.active()!;
    store = connect(server);
    expect(await reopen(threadId!, { mode: 'acceptEdits' })).toMatchObject({ mode: 'plan' });
  });

  it('keeps a stricter default, and forgets a session that was removed', async () => {
    const { key } = await reopen('A', {});
    store.edit(key, { mode: 'bypassPermissions' });
    store = connect(server);
    expect(await reopen('A', { mode: 'default' })).toMatchObject({
      atOnce: 'default',
      mode: 'default',
    });
    store.edit(store.active()!.key, { mode: 'plan' });
    stored.set('deepcode.review.A', '[]');
    store.remove('A');
    expect(stored.size).toBe(0);
  });

  it.each([
    // Its classifier can allow commands that `acceptEdits` asks about.
    ['acceptEdits', 'auto', 'acceptEdits'],
    ['auto', 'acceptEdits', 'acceptEdits'],
    ['dontAsk', 'plan', 'plan'],
    ['default', 'bypassPermissions', 'default'],
  ] as const)('with %s as default, left in %s, is %s', async (fallback, leftIn, expected) => {
    const { key } = await reopen('A', {});
    store.edit(key, { mode: leftIn });
    store = connect(server);
    expect(await reopen('A', { mode: fallback })).toMatchObject({ mode: expected });
  });

  it.each(['{', 'null', '1'])('opens although its entry is damaged: %s', async (entry) => {
    const { key } = await reopen('A', {});
    store.edit(key, { mode: 'plan' });
    for (const name of stored.keys()) stored.set(name, entry);
    store = connect(server);
    expect(await reopen('A', { mode: 'default' })).toMatchObject({ mode: 'default' });
  });
});

describe('isUntouched', () => {
  it('notices typing, sending and switching, but not what the agent does', async () => {
    const { key } = await run('A', 'one');
    const before = store.active();
    server.say('A', before!.activeTurnId!, 'more');
    server.end('A');
    expect(isUntouched(before, store.active())).toBe(true);
    store.edit(key, { draft: 'typing' });
    expect(isUntouched(before, store.active())).toBe(false);
    await store.send(key, 'typing'); // which empties the composer again
    expect(isUntouched(before, store.active())).toBe(false);
    await store.open('B');
    expect(isUntouched(before, store.active())).toBe(false);
  });
});

function approvalItem(threadId: string, turnId: string, requestId: string) {
  return {
    kind: 'approval',
    id: `approval:${requestId}`,
    threadId,
    turnId,
    requestId,
    cwd: '/repo',
    since: '2026-12-22T00:00:00.000Z',
    toolName: 'Bash',
    reason: 'requires approval: pnpm test',
  } satisfies AttentionItem;
}
