// DEV-ONLY full-app layout preview. Renders <App/> with a mocked Tauri
// `invoke` so the whole shell (sidebar + chat + composer + inspector) shows in
// a plain browser — lets us screenshot + iterate on the layout without the
// Tauri backend or a rebuild. Not in the prod bundle (build input = index.html).
//
//   /preview-app.html                     a server without the optional features
//   /preview-app.html?scenario=welcome    first start, without a key
//   /preview-app.html?scenario=local      no key either, but a model on this computer
//   /preview-app.html?scenario=parallel   three workspaces and a needs-me queue
//   /preview-app.html?capabilities=changes  a branch to commit, push and open
//   /preview-app.html?capabilities=rewind   messages to go back to before
//   /preview-app.html?capabilities=jobs     what runs in the background
//   /preview-app.html?capabilities=mcp      MCP servers in every state
//   /preview-app.html?capabilities=steering a running turn takes messages
//   /preview-app.html?capabilities=workspaces,attempts  one task several times over
//   /preview-app.html?capabilities=attention,goals  a goal, turn after turn
//   …&capabilities=attention              only some of them (`none` for neither)
//   …&update=0.7.0                        a newer version is there to install

import type {
  AttemptsKeepParams,
  AttemptsStartParams,
  AttentionItem,
  CompletedItem,
  GoalSpec,
  Job,
  McpServer,
  ProtocolEvent,
  ProtocolRequest,
  ThreadSnapshot,
  TurnSnapshot,
  TurnSteerParams,
  WorkspaceCreateParams,
} from '@deepcode/protocol';
import { emit } from '@tauri-apps/api/event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installTauriShim } from './lib/window-shim.js';
import { setActiveSessionId } from './lib/mac-session.js';
import {
  PREVIEW_SESSIONS,
  PREVIEW_WORKSPACES,
  RUNNING_WORDS,
  previewWorkspace,
} from './preview-parallel.js';
import { PreviewAttempts } from './preview-attempts.js';
import { PreviewGoals } from './preview-goals.js';
import { PreviewChanges } from './preview-changes.js';
import { PreviewPlugins } from './preview-plugins.js';
import { PreviewRewind } from './preview-rewind.js';
import { applyTheme } from './lib/appearance.js';
import { applyLanguage } from './lib/i18n.js';
import { loadPreferences } from './lib/preferences.js';
import { PREVIEW_USAGE } from './preview-usage.js';
import './index.css';
import './workspace.css';

const now = Math.floor(Date.now() / 1000);
const MOCK_SESSIONS = [
  {
    id: '2026-06-02-aaa111',
    path: '',
    size_bytes: 900,
    updated_at_secs: now - 3600,
    title: '制作一个打飞机的小游戏',
  },
  {
    id: '2026-06-02-bbb222',
    path: '',
    size_bytes: 700,
    updated_at_secs: now - 7200,
    title: '写一个超级马里奥的小游戏',
  },
  {
    id: '2026-06-01-ccc333',
    path: '',
    size_bytes: 500,
    updated_at_secs: now - 90_000,
    title: '重构 auth 模块并加单测',
  },
  {
    id: '2026-05-31-ddd444',
    path: '',
    size_bytes: 300,
    updated_at_secs: now - 180_000,
    title: 'hi',
  },
];
// The file the panel opens (⌘O / dialog mock below) and its session-snapshot
// history, so the preview exercises the Diff + History tabs. CURRENT_HTML is
// what tool_read returns (the live file); the snapshots are earlier revisions.
const CURRENT_HTML = [
  '<!doctype html>',
  '<html lang="zh">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <title>打飞机</title>',
  '  </head>',
  '  <body>',
  '    <canvas id="game" width="480" height="640"></canvas>',
  '    <script>',
  '      const cvs = document.getElementById("game");',
  '      const ctx = cvs.getContext("2d");',
  '      let score = 0;',
  '      // … 游戏主循环 …',
  '    </script>',
  '  </body>',
  '</html>',
].join('\n');

const ORIGINAL_HTML = [
  '<!doctype html>',
  '<html lang="zh">',
  '  <head>',
  '    <title>打飞机</title>',
  '  </head>',
  '  <body>',
  '    <canvas id="game"></canvas>',
  '  </body>',
  '</html>',
].join('\n');

const INTERMEDIATE_HTML = [
  '<!doctype html>',
  '<html lang="zh">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <title>打飞机</title>',
  '  </head>',
  '  <body>',
  '    <canvas id="game" width="480" height="640"></canvas>',
  '  </body>',
  '</html>',
].join('\n');

const snapTime = Date.now();
const MOCK_SNAPSHOTS = [
  {
    seq: 0,
    capturedAtMs: snapTime - 600_000,
    reason: 'pre-Write',
    hash: 'h0',
    content: ORIGINAL_HTML,
  },
  {
    seq: 1,
    capturedAtMs: snapTime - 599_999,
    reason: 'post-Write',
    hash: 'h1',
    content: INTERMEDIATE_HTML,
  },
  {
    seq: 2,
    capturedAtMs: snapTime - 120_000,
    reason: 'pre-Edit',
    hash: 'h1',
    content: INTERMEDIATE_HTML,
  },
  {
    seq: 3,
    capturedAtMs: snapTime - 119_999,
    reason: 'post-Edit',
    hash: 'h3',
    content: CURRENT_HTML,
  },
];

const MOCK_MESSAGES = [
  { type: 'message', role: 'user', content: [{ type: 'text', text: '制作一个打飞机的小游戏' }] },
  {
    type: 'message',
    role: 'assistant',
    content: [
      {
        type: 'text',
        text: '好的，我来创建一个 HTML5 打飞机射击游戏，包含玩家飞机、敌机、子弹和计分。',
      },
      {
        type: 'tool_use',
        id: 't1',
        name: 'Write',
        input: { file_path: '/Users/oratis/Projects/DeepCode/test/打飞机.html' },
      },
    ],
  },
  { type: 'message', role: 'user', content: [{ type: 'text', text: '加一个 boss 关卡' }] },
];

const query = new URLSearchParams(window.location.search);
const scenario = query.get('scenario');
const parallel = scenario === 'parallel';
const offered =
  query.get('capabilities')?.split(',') ??
  (parallel
    ? 'workspaces attempts goals attention changes rewind jobs mcp steering'.split(' ')
    : []);
const capabilities = {
  workspaces: offered.includes('workspaces'),
  attempts: offered.includes('attempts'),
  goals: offered.includes('goals'),
  attention: offered.includes('attention'),
  changes: offered.includes('changes'),
  rewind: offered.includes('rewind'),
  jobs: offered.includes('jobs'),
  mcp: offered.includes('mcp'),
  steering: offered.includes('steering'),
};
const plugins = new PreviewPlugins();
const rewind = new PreviewRewind();
/** Folders and addresses that were opened outside of the app. */
const opened: string[] = [];
let openFails = false;
/** Of every thread, as `job` below left them, with what each has written. */
const jobs: Array<Job & { output: string }> = [];
/** What settings and plugins ask for. Connected by a turn, the same in every thread. */
const mcpServers: McpServer[] = capabilities.mcp
  ? [
      { name: 'filesystem', source: 'settings', transport: 'stdio', state: 'idle' },
      { name: 'github', source: 'settings', transport: 'stdio', state: 'idle' },
      { name: 'browser', source: 'plugin', transport: 'stdio', state: 'idle' },
      { name: 'staging-db', source: 'settings', transport: 'http', state: 'off' },
      { name: 'project-tools', source: 'settings', transport: 'stdio', state: 'untrusted' },
    ]
  : [];
const changes = new PreviewChanges(query.get('checks') ?? '');

const PROJECT = '/Users/oratis/Projects/DeepCode/test';
let nextThread = 1;
let nextTurn = 1;
let nextRequest = 1;
/** The thread a turn last started in, which fixture calls mean by default. */
let latestThreadId = MOCK_SESSIONS[0]!.id;
const archivedThreads = new Set<string>();
const protocolRequests: ProtocolRequest[] = [];
let failMethod: string | null = null;
let failCommand: string | null = null;
let deferInterrupt = false;
const deferredMethods = new Set<string>();
const releaseRequests = new Map<string, () => void>();

// ── What the server knows ───────────────────────────────────────────────────

interface FixtureThread {
  cwd: string;
  title: string;
  updatedAt: string;
  turns: TurnSnapshot[];
  removedTurns?: TurnSnapshot[];
  rewound?: ThreadSnapshot['rewound'];
}
type PendingRequest = Extract<
  ProtocolEvent,
  { type: 'approval.requested' | 'user-input.requested' }
>;

/** Threads made or changed here; the older sessions come from MOCK_SESSIONS. */
const threads = new Map<string, FixtureThread>();
const pending = new Map<string, PendingRequest & { since: string }>();
const acknowledged = new Set<string>();
/** What the backend was asked to show. */
const notices: string[] = [];
let waitingCount = 0;
let windowTheme = '';
let settingsFile: Record<string, unknown> = {
  projectPath: '/Users/oratis/Projects/DeepCode/test',
  statusLine: { type: 'command' },
  ...(scenario === 'local' && {
    model: 'local-1',
    providers: { local: { baseURL: 'http://127.0.0.1:1234/v1', models: ['local-1'] } },
  }),
};
let hasKey = scenario !== 'welcome' && scenario !== 'local';
let updateInstalled = false;
/** Providers other than DeepSeek that have a key. */
const storedKeys = new Set(['kimi']);
/** What a running turn has said. Stored with the turn when it ends, not before. */
const unsaved = new Map<string, { prompt: string; said: string }>();
const workspaces = capabilities.workspaces ? structuredClone(PREVIEW_WORKSPACES) : [];
let attentionRevision = 1;

const iso = (): string => new Date().toISOString();
const attempts = new PreviewAttempts({
  workspaces,
  threads: () => [...threads].map(([id, { cwd }]) => ({ id, cwd })),
  read: (threadId) => threadSnapshot(threadId),
  waiting: (threadId) => [...pending.values()].some((asked) => asked.threadId === threadId),
  stop: (threadId) => finishInterrupt(threadId),
  begin: async (cwd, title, prompt, said, over) => {
    const threadId = `attempt-thread-${nextThread++}`;
    threads.set(threadId, { cwd, title, updatedAt: iso(), turns: [] });
    const turn = newTurn('turn', threadId);
    unsaved.set(turn.id, { prompt, said: '' });
    await sendEvent({ type: 'turn.started', threadId, turn });
    await say(turn, said);
    if (over) await endTurn(turn);
  },
});
const goals = new PreviewGoals({
  changed: async (threadId, goal) => {
    await sendProtocol({ method: 'event', params: { type: 'goal.changed', threadId, goal } });
    if (goal?.state !== 'running') await attentionChanged();
  },
  begin: async (threadId, text, goal) => {
    const turn = newTurn('turn', threadId);
    turn.items.push(item('user_message', { text, mode: 'default', goal }));
    threadRecord(threadId).title ||= goal.objective;
    latestThreadId = threadId;
    await sendEvent({ type: 'turn.started', threadId, turn });
  },
  end: async (threadId, how) => {
    const turn = runningTurn(threadId);
    if (turn) await endTurn(turn, how);
  },
});
const item = (type: CompletedItem['type'], payload: CompletedItem['payload']): CompletedItem => ({
  id: `item-${crypto.randomUUID()}`,
  type,
  completedAt: iso(),
  payload,
});
const spoken = (prompt: string, said: string): CompletedItem[] => [
  ...(prompt ? [item('user_message', { text: prompt })] : []),
  item('assistant_message', {
    message: { role: 'assistant', content: [{ type: 'text', text: said }] },
  }),
];

if (parallel) {
  for (const { id, title, cwd, since, status, said, waiting } of PREVIEW_SESSIONS) {
    const turn = (suffix: string, over: Partial<TurnSnapshot>): TurnSnapshot => ({
      id: `${id}-${suffix}`,
      threadId: id,
      status: 'completed',
      startedAt: since,
      completedAt: since,
      items: [],
      ...over,
    });
    const over = status !== 'in_progress';
    threads.set(id, {
      cwd,
      title,
      updatedAt: since,
      turns: [
        turn('first', { items: spoken(title, said), status: over ? status : 'completed' }),
        ...(over ? [] : [turn('now', { status, completedAt: undefined })]),
      ],
    });
    if (!waiting) continue;
    const target = { threadId: id, turnId: `${id}-now`, requestId: `${id}-request`, since };
    pending.set(
      target.requestId,
      waiting.kind === 'approval'
        ? { ...waiting, ...target, type: 'approval.requested' }
        : { ...waiting, ...target, type: 'user-input.requested' },
    );
  }
  let word = 0;
  setInterval(() => {
    const turn = runningTurn('parallel-running');
    if (!turn || word >= RUNNING_WORDS.length) return;
    void say(turn, `${RUNNING_WORDS[word++]} `);
  }, 350);
}

function runningTurn(threadId: string): TurnSnapshot | undefined {
  return threads.get(threadId)?.turns.find(({ status }) => status === 'in_progress');
}

/** The record of a thread, made on first use for one of MOCK_SESSIONS. */
function threadRecord(id: string): FixtureThread {
  const known = threads.get(id);
  if (known) return known;
  const session = MOCK_SESSIONS.find((s) => s.id === id);
  const record: FixtureThread = {
    cwd: PROJECT,
    title: session?.title ?? '',
    updatedAt: session ? new Date(session.updated_at_secs * 1000).toISOString() : iso(),
    turns: id === THREAD_WITH_ITEMS ? [threadWithItems(id)] : [],
  };
  threads.set(id, record);
  return record;
}

function attentionItems(): AttentionItem[] {
  return [...threads].flatMap(([threadId, thread]): AttentionItem[] => {
    const turn = thread.turns.at(-1);
    // The older sessions ended before this server started.
    if (archivedThreads.has(threadId) || !turn || turn.id === 'resumed-turn-1') return [];
    const base = { threadId, turnId: turn.id, cwd: thread.cwd, title: thread.title };
    if (turn.status === 'in_progress') {
      const asked = [...pending.values()].filter(({ turnId }) => turnId === turn.id);
      if (asked.length === 0)
        return [{ ...base, kind: 'running', id: `running:${turn.id}`, since: turn.startedAt }];
      return asked.map(({ requestId, since, ...request }) =>
        request.type === 'approval.requested'
          ? { ...base, ...request, kind: 'approval', id: `approval:${requestId}`, requestId, since }
          : {
              ...base,
              ...request,
              kind: 'question',
              id: `question:${requestId}`,
              requestId,
              since,
            },
      );
    }
    const kind = turn.status === 'failed' ? 'failed' : 'finished';
    const id = `${kind}:${turn.id}`;
    if (turn.status === 'interrupted' || acknowledged.has(id) || goals.runs(threadId)) return [];
    return [{ ...base, kind, id, since: turn.completedAt ?? turn.startedAt }];
  });
}

async function attentionChanged(): Promise<void> {
  attentionRevision++;
  if (capabilities.attention)
    await sendProtocol({
      method: 'event',
      params: { type: 'attention.changed', revision: attentionRevision },
    });
}

async function jobsChanged(threadId: string): Promise<void> {
  await sendProtocol({ method: 'event', params: { type: 'jobs.changed', threadId } });
}

/** A server of the latest thread is connected or lost. */
async function mcpChanged(name: string, now: Partial<McpServer>): Promise<void> {
  const at = mcpServers.findIndex((server) => server.name === name);
  const { source, transport } = mcpServers[at]!;
  mcpServers[at] = { name, source, transport, state: 'idle', ...now };
  await sendProtocol({
    method: 'event',
    params: { type: 'mcp.changed', threadId: latestThreadId },
  });
}

/** Messages given to a running turn that has not read them yet. */
const inbox: Array<{ turnId: string; messageId: string; text: string }> = [];

/** Keep the server's own record in step with what it announces. */
function record(event: ProtocolEvent): boolean {
  switch (event.type) {
    case 'turn.started': {
      const thread = threadRecord(event.threadId);
      thread.updatedAt = iso();
      thread.turns.push(structuredClone(event.turn));
      return true;
    }
    case 'approval.requested':
    case 'user-input.requested':
      pending.set(event.requestId, { ...event, since: iso() });
      return true;
    case 'item.delta': {
      const talk = unsaved.get(event.turnId) ?? { prompt: '', said: '' };
      unsaved.set(event.turnId, { ...talk, said: talk.said + event.delta });
      return false;
    }
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.interrupted': {
      const thread = threadRecord(event.threadId);
      const talk = unsaved.get(event.turn.id);
      thread.updatedAt = iso();
      thread.turns = thread.turns.map((turn) =>
        turn.id === event.turn.id
          ? {
              ...turn,
              status: event.turn.status,
              completedAt: iso(),
              items: talk ? [...turn.items, ...spoken(talk.prompt, talk.said)] : turn.items,
            }
          : turn,
      );
      unsaved.delete(event.turn.id);
      for (const [requestId, { turnId }] of pending)
        if (turnId === event.turn.id) pending.delete(requestId);
      return true;
    }
    default:
      return false;
  }
}

const say = (turn: TurnSnapshot, delta: string): Promise<void> =>
  sendEvent({
    type: 'item.delta',
    threadId: turn.threadId,
    turnId: turn.id,
    itemId: 'assistant',
    delta,
  });

async function endTurn(
  turn: TurnSnapshot,
  status: 'completed' | 'failed' | 'interrupted' = 'completed',
): Promise<void> {
  await sendEvent({
    type: `turn.${status}`,
    threadId: turn.threadId,
    turn: { ...turn, status, completedAt: iso() },
  });
}

async function finishInterrupt(threadId = latestThreadId): Promise<void> {
  const turn = runningTurn(threadId);
  if (turn) await endTurn(turn, 'interrupted');
}

// One fixture thread carries completed items so resume can be exercised against
// the protocol snapshot; the others stay empty so the legacy message-projection
// fallback keeps being covered too.
const THREAD_WITH_ITEMS = MOCK_SESSIONS[1]!.id;

function threadSnapshot(id: string): ThreadSnapshot {
  const { updatedAt, title: _, ...thread } = threadRecord(id);
  return { id, createdAt: updatedAt, updatedAt, ...structuredClone(thread) };
}

function threadWithItems(id: string): TurnSnapshot {
  return {
    id: 'resumed-turn-1',
    threadId: id,
    status: 'completed',
    startedAt: '2026-08-01T00:00:00.000Z',
    completedAt: '2026-08-01T00:00:04.000Z',
    items: [
      {
        id: 'i1',
        type: 'user_message',
        completedAt: '2026-08-01T00:00:00.000Z',
        payload: { text: 'Harden the loader' },
      },
      {
        id: 'i2',
        type: 'assistant_message',
        completedAt: '2026-08-01T00:00:01.000Z',
        payload: {
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Reading the loader.' },
              {
                type: 'tool_use',
                id: 't1',
                name: 'Read',
                input: { file_path: 'src/loader.ts' },
              },
            ],
          },
        },
      },
      {
        id: 'i3',
        type: 'tool_result',
        completedAt: '2026-08-01T00:00:02.000Z',
        payload: {
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
          },
        },
      },
      {
        id: 'i4',
        type: 'approval',
        completedAt: '2026-08-01T00:00:02.500Z',
        payload: { toolName: 'Edit', decision: 'allow' },
      },
      {
        id: 'i5',
        type: 'ask_user',
        completedAt: '2026-08-01T00:00:03.000Z',
        payload: { question: 'Which loader?', answer: 'the config one' },
      },
      {
        id: 'i6',
        type: 'review_finding',
        completedAt: '2026-08-01T00:00:03.500Z',
        payload: {
          findingId: 'resumed-finding-1',
          title: 'Loader swallows parse errors',
          body: 'The catch returns undefined.',
          path: 'src/loader.ts',
          startLine: 42,
          endLine: 42,
          priority: 1,
          replacement: 'throw err;',
        },
      },
    ],
  };
}

async function sendProtocol(message: unknown): Promise<void> {
  await emit('app-server-output', {
    stream: 'stdout',
    line: JSON.stringify(message),
  });
}

async function sendEvent(event: ProtocolEvent): Promise<void> {
  const changed = record(event);
  await sendProtocol({ method: 'event', params: event });
  if (changed) await attentionChanged();
}

async function handleProtocolRequest(request: ProtocolRequest): Promise<void> {
  protocolRequests.push(request);
  if (deferredMethods.delete(request.method)) {
    await new Promise<void>((resolve) => releaseRequests.set(request.method, resolve));
    releaseRequests.delete(request.method);
  }
  if (request.method === failMethod) {
    failMethod = null;
    await sendProtocol({
      id: request.id,
      error: { code: 'fixture_error', message: 'Fixture request failed' },
    });
    return;
  }
  const respond = (result: unknown) => sendProtocol({ id: request.id, result });
  const refuse = (code: string, message: string) =>
    sendProtocol({ id: request.id, error: { code, message } });
  const threadId = String(request.params.threadId);
  switch (request.method) {
    case 'initialize':
      await respond({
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
          workspaceDiff: true,
          configDiagnostics: true,
          usage: true,
          ...capabilities,
        },
      });
      break;
    case 'thread/list': {
      const older = parallel ? MOCK_SESSIONS.slice(0, 2) : MOCK_SESSIONS;
      const ids = new Set([...threads.keys(), ...older.map(({ id }) => id)]);
      await respond({
        threads: [...ids]
          .filter((id) => !archivedThreads.has(id))
          .map((id) => {
            const { cwd, title, updatedAt, turns } = threadRecord(id);
            return { id, cwd, title, createdAt: updatedAt, updatedAt, turnCount: turns.length };
          })
          .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)),
        ...(query.has('damaged') && {
          unreadable: [{ id: '20260712-damaged', reason: 'Journal checksum mismatch at 14' }],
        }),
      });
      break;
    }
    case 'turn/steer': {
      const { turnId, messageId, text } = request.params as unknown as TurnSteerParams;
      const accepted = runningTurn(threadId)?.id === turnId;
      if (accepted) inbox.push({ turnId, messageId, text });
      await respond({ accepted });
      break;
    }
    case 'thread/fork': {
      const source = threadRecord(threadId);
      const id = `${threadId}-fork`;
      const fork = {
        ...structuredClone(source),
        title: `${source.title} (fork)`,
        updatedAt: iso(),
      };
      threads.set(id, fork);
      await respond({ ...fork, id, createdAt: fork.updatedAt });
      break;
    }
    case 'thread/archive':
      archivedThreads.add(threadId);
      await respond({ archived: true });
      await attentionChanged();
      break;
    case 'thread/delete':
      // The fixture cannot distinguish the two on its own storage, but the
      // journey only needs the row to leave the list — what it is asserting is
      // that the button reached the protocol at all.
      archivedThreads.add(threadId);
      await respond({ deleted: true });
      await attentionChanged();
      break;
    case 'workspace/diff':
      await respond(
        attempts.diff(threadRecord(threadId).cwd, request.params.paths as string[] | undefined) ??
          changes.diff(request.params),
      );
      break;
    case 'changes/status':
      await respond(changes.status());
      break;
    case 'changes/commit':
    case 'changes/push':
    case 'changes/github':
    case 'changes/pull-request':
    case 'changes/check-log': {
      const answer = changes.answer(request);
      if (answer instanceof Error) await refuse('invalid_request', answer.message);
      else await respond(answer);
      break;
    }
    case 'rewind/plan':
    case 'rewind/apply':
    case 'rewind/undo': {
      const answer = rewind.answer(request.method, request.params, threadRecord(threadId));
      if (answer instanceof Error) await refuse('invalid_request', answer.message);
      else await respond({ ...answer, thread: threadSnapshot(threadId) });
      break;
    }
    case 'plugins/list':
    case 'plugins/inspect':
    case 'plugins/install':
    case 'plugins/discard':
    case 'plugins/rollback':
    case 'plugins/uninstall': {
      const answer = plugins.answer(request.method, request.params);
      if (answer instanceof Error) await refuse('invalid_state', answer.message);
      else await respond(answer);
      break;
    }
    case 'mcp/list':
      await respond({ servers: mcpServers });
      break;
    case 'mcp/reconnect':
      await mcpChanged(request.params.server as string, { state: 'connecting' });
      await respond({ servers: mcpServers });
      break;
    case 'jobs/list':
      await respond({ jobs: jobs.map(({ output: _, ...job }) => job) });
      break;
    case 'jobs/output': {
      const { jobId } = request.params;
      const job = jobs.find((one) => one.threadId === threadId && one.id === jobId);
      await respond(job ? { output: { text: job.output, cut: job.output.length > 5_000 } } : {});
      break;
    }
    case 'jobs/stop': {
      const { jobId } = request.params;
      const at = jobs.findIndex((one) => one.threadId === threadId && one.id === jobId);
      const job = jobs[at];
      // A closed shell is gone; the others are kept for a while.
      if (job?.kind === 'shell') jobs.splice(at, 1);
      else if (job) Object.assign(job, { state: 'stopped', endedAt: iso() });
      await respond({ stopped: job !== undefined });
      await jobsChanged(threadId);
      break;
    }
    case 'review/apply': {
      const findingIds = (request.params.findingIds ?? []) as string[];
      const turn = newTurn('review', threadId);
      await sendEvent({ type: 'turn.started', threadId, turn });
      await respond(turn);
      await sendEvent({
        type: 'item.completed',
        threadId,
        turnId: turn.id,
        item: item('review_action', { actionId: 'action-1', kind: 'apply', findingIds }),
      });
      await endTurn(turn);
      break;
    }
    case 'config/diagnostics':
      await respond({
        cwd: String(request.params.cwd),
        trustStatus: 'untrusted',
        layers: [
          {
            layer: 'project',
            path: `${String(request.params.cwd)}/.deepcode/settings.json`,
            present: true,
            trusted: false,
          },
        ],
        provenance: {},
        gated: ['permissions'],
        issues: [
          {
            severity: 'warning',
            code: 'untrusted_setting_gated',
            message: 'Ignored project setting /permissions until this directory is trusted',
            pointer: '/permissions',
          },
        ],
      });
      break;
    case 'thread/start': {
      const id = `preview-thread-${nextThread++}`;
      threads.set(id, { cwd: String(request.params.cwd), title: '', updatedAt: iso(), turns: [] });
      const thread = threadSnapshot(id);
      await sendEvent({ type: 'thread.started', thread });
      await respond(thread);
      break;
    }
    case 'thread/read':
    case 'thread/resume':
      await respond(threadSnapshot(threadId));
      break;
    case 'turn/start': {
      if (runningTurn(threadId)) {
        await refuse('turn_active', `Thread already has an active turn: ${threadId}`);
        break;
      }
      latestThreadId = threadId;
      const prompt = (request.params.input as { text?: string } | undefined)?.text ?? '';
      const turn = newTurn('turn', threadId);
      threadRecord(threadId).title ||= prompt;
      unsaved.set(turn.id, { prompt, said: '' });
      // Emit before the response: the renderer must not depend on their order.
      await sendEvent({ type: 'turn.started', threadId, turn });
      if (prompt === 'fixture:fast') {
        await say(turn, 'Done before you knew it.');
        await endTurn(turn);
        await respond(turn);
        break;
      }
      await respond(turn);
      await playTurn(turn, prompt);
      break;
    }
    case 'approval/respond':
    case 'user-input/respond': {
      const { requestId, turnId } = request.params;
      const asked = pending.get(String(requestId));
      const turn = runningTurn(threadId);
      const kind = request.method === 'approval/respond' ? 'approval' : 'user-input';
      if (
        asked?.type !== `${kind}.requested` ||
        asked.threadId !== threadId ||
        asked.turnId !== turnId ||
        !turn
      ) {
        await refuse('request_not_found', `Pending ${kind} request not found: ${requestId}`);
        break;
      }
      pending.delete(asked.requestId);
      await respond({ accepted: true });
      await attentionChanged();
      // The turn goes on once nothing is left to answer.
      if ([...pending.values()].some((other) => other.turnId === turnId)) break;
      if (asked.type === 'approval.requested') await afterApproval(turn);
      else await say(turn, `Going with: ${String(request.params.answer)}.`);
      await endTurn(turn);
      break;
    }
    case 'turn/interrupt': {
      const turn = runningTurn(threadId);
      await respond({ interrupted: turn?.id === request.params.turnId });
      if (turn && !deferInterrupt) await finishInterrupt(threadId);
      await goals.stop({ by: 'user' });
      break;
    }
    case 'usage/summary':
      await respond(PREVIEW_USAGE);
      break;
    case 'attention/list':
      await respond({ revision: attentionRevision, items: attentionItems() });
      break;
    case 'attention/ack':
      acknowledged.add(String(request.params.id));
      await respond({ acknowledged: true });
      await attentionChanged();
      break;
    case 'attempts/start':
      await respond(await attempts.start(request.params as unknown as AttemptsStartParams));
      break;
    case 'attempts/read':
      await respond(attempts.read(String(request.params.set)));
      break;
    case 'attempts/keep':
      await respond(await attempts.keep(request.params as unknown as AttemptsKeepParams));
      break;
    case 'goals/read':
    case 'goals/draft':
    case 'goals/start':
    case 'goals/stop':
    case 'goals/close': {
      const answer = await goals.answer(request);
      if (answer instanceof Error) await refuse('invalid_state', answer.message);
      else await respond(answer);
      break;
    }
    case 'workspaces/list':
      await respond({ workspaces: workspaces.map(({ record }) => record) });
      break;
    case 'workspaces/create': {
      const { source, name, branch, baseRef } = request.params as unknown as WorkspaceCreateParams;
      const taken = workspaces.find(({ record }) => record.name === name);
      if (taken) {
        await refuse('workspace_exists', `A workspace named ${name} already exists.`);
        break;
      }
      const created = previewWorkspace(name ?? `task-${workspaces.length + 1}`, {
        source,
        setup: 'awaiting-trust',
        createdAt: iso(),
        updatedAt: iso(),
        ...(branch && { branch }),
        ...(baseRef && { baseRef }),
      });
      workspaces.push({ record: created, dirtyFiles: 0, ahead: 0 });
      await respond(created);
      break;
    }
    case 'workspaces/status':
    case 'workspaces/archive': {
      const { workspaceId } = request.params;
      const found = workspaces.find(({ record }) => record.id === workspaceId);
      if (!found) {
        await refuse('workspace_not_found', `Workspace not found: ${workspaceId}`);
        break;
      }
      const { record: target, dirtyFiles, ahead } = found;
      if (request.method === 'workspaces/status') {
        await respond({ workspaceId, dirtyFiles, ahead });
        break;
      }
      if (dirtyFiles > 0) {
        await refuse(
          'workspace_dirty',
          `${target.name} has ${dirtyFiles} files with uncommitted changes. Commit or discard them first.`,
        );
        break;
      }
      target.state = 'archived';
      await respond({ workspaceId, archived: true, keptBranch: target.branch });
      break;
    }
  }
}

function newTurn(kind: 'turn' | 'review', threadId: string): TurnSnapshot {
  return {
    id: `preview-${kind}-${nextTurn++}`,
    threadId,
    status: 'in_progress',
    startedAt: iso(),
    items: [],
  };
}

/** What the agent does with a prompt, up to where it waits for the user. */
async function playTurn(turn: TurnSnapshot, prompt: string): Promise<void> {
  const target = { threadId: turn.threadId, turnId: turn.id };
  if (prompt === 'fixture:hold') {
    await say(turn, 'Working on it. ');
    return;
  }
  if (prompt === 'fixture:question') {
    await sendEvent({
      type: 'user-input.requested',
      ...target,
      requestId: `fixture-question-${nextRequest++}`,
      question: 'Which checks should run?',
      options: [
        { label: 'Unit tests', description: 'Fast feedback' },
        { label: 'Browser tests', description: 'Visible behavior' },
      ],
      multiSelect: true,
    });
    return;
  }
  if (prompt === 'fixture:long-output') {
    await sendEvent({
      type: 'tool.started',
      ...target,
      itemId: 'fixture-bash',
      name: 'Bash',
      input: { command: 'pnpm test' },
    });
    await sendEvent({
      type: 'tool.completed',
      ...target,
      itemId: 'fixture-bash',
      result: {
        content: `Test log start\n${'Passed check\n'.repeat(300)}FAIL: fixture tail diagnostic`,
        isError: true,
      },
    });
    await say(
      turn,
      [
        '## Check result\n\nThe test **failed**. Inspect `src/boss.ts`.\n\n```ts\nconst phase = 1;\n```',
        '| Suite | Passed | Failed |\n| :-- | --: | --: |\n| `boss` | 11 | 1 |\n| `player` | 24 | 0 |',
        '1. Read the failure\n   - the phase never *changes*\n   - see [the docs](https://vitest.dev/guide/)\n2. Fix `nextPhase`',
        '> The other suites are unaffected.',
      ].join('\n\n'),
    );
    await endTurn(turn);
    return;
  }
  await sendEvent({
    type: 'reasoning.delta',
    ...target,
    itemId: 'assistant-reasoning',
    delta: 'The boss needs a phase field.\nChecking how spawnBoss reads it.',
  });
  await say(turn, 'I’ll update the game safely. ');
  await sendEvent({
    type: 'tool.started',
    ...target,
    itemId: 'fixture-edit',
    name: 'Edit',
    input: { file_path: '/Users/oratis/Projects/DeepCode/test/打飞机.html' },
  });
  await sendEvent({
    type: 'approval.requested',
    ...target,
    requestId: `fixture-approval-${nextRequest++}`,
    toolName: 'Edit',
    reason: 'requires approval: /Users/oratis/Projects/DeepCode/test/打飞机.html',
  });
}

/** The rest of a turn once its tool call was decided, short of its end. */
async function afterApproval(turn: TurnSnapshot): Promise<void> {
  const target = { threadId: turn.threadId, turnId: turn.id };
  await sendEvent({
    type: 'tool.completed',
    ...target,
    itemId: 'fixture-edit',
    result: { content: 'Updated the boss encounter.' },
  });
  await say(turn, 'The boss encounter is ready.');
  await sendEvent({
    type: 'usage.updated',
    ...target,
    usage: { inputTokens: 2_048, outputTokens: 256, cacheReadTokens: 1_024 },
  });
  // A review finding, so the Changes panel has something to apply.
  await sendEvent({
    type: 'item.completed',
    ...target,
    item: item('review_finding', {
      findingId: 'finding-1',
      title: 'Boss phase is read before it is validated',
      body: 'readPhase() can return NaN; clamp it before constructing Boss.',
      path: 'src/boss.ts',
      startLine: 13,
      endLine: 13,
      priority: 1,
      replacement: '  const phase = Math.max(1, readPhase() || 1);',
    }),
  });
}

// Use Tauri's official frontend mock, including event listener registration,
// so the preview exercises the same app-server bridge as the production UI.
mockIPC(
  async (cmd: string, args?: unknown) => {
    const payload =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    if (cmd === failCommand) {
      failCommand = null;
      throw new Error('Fixture command failed');
    }
    switch (cmd) {
      case 'app_server_start':
        return { running: true, pid: 4242 };
      case 'app_server_stop':
        return null;
      case 'app_server_send':
        await handleProtocolRequest(JSON.parse(String(payload.message)) as ProtocolRequest);
        return null;
      case 'load_settings_file':
        return structuredClone(settingsFile);
      case 'save_provider_key': {
        const { provider, apiKey } = args as { provider: string; apiKey: string | null };
        if (apiKey) storedKeys.add(provider);
        else storedKeys.delete(provider);
        return null;
      }
      case 'credential_status':
        return { hasKey, baseUrl: 'https://api.deepseek.com/v1', providers: [...storedKeys] };
      case 'get_app_info':
        return { version: '0.1.6', platform: 'macos', home_dir: '/Users/oratis' };
      case 'get_settings_path':
        return '/Users/oratis/.deepcode/settings.json';
      case 'list_sessions':
        return MOCK_SESSIONS;
      case 'session_read':
        return MOCK_MESSAGES;
      case 'load_keybindings':
        return {};
      case 'list_skills':
        return [];
      // The file picker (⌘O / Files-with-no-tabs) goes through the dialog plugin.
      case 'plugin:dialog|open':
        return '/Users/oratis/Projects/DeepCode/test/打飞机.html';
      // toolRead unwraps `.content` (see lib/tauri-api.ts).
      case 'tool_read':
        return { content: CURRENT_HTML };
      // Session snapshots back the file panel's Diff + History tabs.
      case 'session_snapshots':
        return MOCK_SNAPSHOTS;
      // Voice input (🎙 composer button). Pretend it's set up; stop returns text.
      case 'voice_status':
        return {
          ready: true,
          binPath: '/opt/homebrew/bin/whisper-cli',
          modelPath: '/Users/oratis/.deepcode/models/whisper-base.en.bin',
          recorderPath: '/opt/homebrew/bin/ffmpeg',
          problems: [],
        };
      case 'voice_start':
      case 'voice_cancel':
        return null;
      case 'voice_stop':
        return 'add a dark mode toggle to the settings screen';
      case 'show_notice':
        notices.push(`${payload.notice} ${payload.language}`);
        return null;
      case 'open_terminal':
      case 'plugin:opener|open_url':
        if (openFails) throw new Error('nothing opens here');
        opened.push(String(payload.folder ?? payload.url));
        return null;
      case 'set_waiting_count':
        waitingCount = Number(payload.count);
        return null;
      case 'set_window_theme':
        windowTheme = `${payload.theme}:${payload.shown}`;
        return null;
      case 'save_settings_file':
        settingsFile = structuredClone(payload.value as Record<string, unknown>);
        return null;
      case 'save_credentials':
        hasKey = true;
        return null;
      case 'plugin:updater|check':
        return query.has('update')
          ? { rid: 1, currentVersion: '0.6.1', version: query.get('update'), rawJson: {} }
          : null;
      case 'plugin:updater|download':
        return 2;
      case 'plugin:updater|install':
        updateInstalled = true;
        return null;
      default:
        console.warn('[preview] unmocked invoke:', cmd);
        return null;
    }
  },
  { shouldMockEvents: true },
);

Object.defineProperty(window, '__DEEPCODE_FIXTURE__', {
  configurable: true,
  value: {
    failNextRequest(method: string) {
      failMethod = method;
    },
    failNextCommand(command: string) {
      failCommand = command;
    },
    deferNextRequest(method: string) {
      deferredMethods.add(method);
    },
    releaseRequest(method: string) {
      releaseRequests.get(method)?.();
    },
    deferInterrupt(value: boolean) {
      deferInterrupt = value;
    },
    finishInterrupt,
    /** An event of a running turn: the latest one, or the one in `threadId`. */
    async event(event: Record<string, unknown>) {
      const turn = runningTurn(String(event.threadId ?? latestThreadId));
      if (!turn) throw new Error('No active fixture turn');
      await sendEvent({ threadId: turn.threadId, turnId: turn.id, ...event } as ProtocolEvent);
    },
    async endTurn({ threadId, status }: { threadId: string; status?: 'completed' | 'failed' }) {
      const turn = runningTurn(threadId);
      if (!turn) throw new Error(`No active fixture turn in ${threadId}`);
      await endTurn(turn, status);
    },
    /** The agent of another session writes to one, which begins a turn there. */
    async message({ to, from, text }: { to: string; from: string; text: string }) {
      const { title } = threadRecord(from);
      const turn = newTurn('turn', to);
      const origin = { threadId: from, turnId: 'theirs', title, root: 'theirs', hop: 1 };
      turn.items.push(item('user_message', { text, mode: 'default', from: origin }));
      latestThreadId = to;
      await sendEvent({ type: 'turn.started', threadId: to, turn });
      await say(turn, 'I look into it.');
    },
    /** The agent, or anybody else, writes to a file. */
    editFile(path: string) {
      rewind.edited.add(path);
      changes.edit(path);
    },
    /** What was opened in the browser or in Terminal. With `fail`, nothing more is. */
    opened(fail = false): string[] {
      openFails = fail;
      return opened;
    },
    /** Something begins in the background, or goes on. In the latest thread unless told. */
    async job({ id, ...change }: Pick<Job, 'id'> & Partial<Job & { output: string }>) {
      const threadId = change.threadId ?? latestThreadId;
      const known = jobs.find((one) => one.threadId === threadId && one.id === id);
      if (known) Object.assign(known, change);
      else
        jobs.push({
          ...{ id, kind: 'command', state: 'running', cwd: PROJECT, startedAt: iso() },
          ...{ output: '', ...change, threadId },
        });
      // More output is no change.
      if (!known || change.state) await jobsChanged(threadId);
    },
    mcpChanged,
    /** The agent proposes a goal in the latest thread. */
    proposeGoal: (spec?: Partial<GoalSpec>) => goals.propose(spec),
    /** A turn towards the goal is over. */
    goalStep: (step?: Parameters<PreviewGoals['step']>[0]) => goals.step(step),
    /** The agent says how the goal stands: reached with `checks`, else blocked. */
    reportGoal: (report: Parameters<PreviewGoals['report']>[0]) => goals.report(report),
    /** Something in the way of putting this attempt away, once. */
    attemptStuck(stuck: { number: number; reason: string }) {
      attempts.stuck = stuck;
    },
    /** The running turn is done with its step, and reads what it was given. */
    async readInbox() {
      const turn = runningTurn(latestThreadId);
      if (!turn) throw new Error('No active fixture turn');
      const { threadId, id: turnId } = turn;
      for (const { messageId, text } of inbox.splice(0))
        await sendEvent({ type: 'turn.steered', threadId, turnId, messageId, text });
    },
    /** A queue notice that arrived late, for a list already replaced. */
    async staleAttention() {
      await sendProtocol({
        method: 'event',
        params: { type: 'attention.changed', revision: attentionRevision - 1 },
      });
    },
    get notices() {
      return [...notices];
    },
    get updateInstalled() {
      return updateInstalled;
    },
    get waitingCount() {
      return waitingCount;
    },
    get settingsFile() {
      return structuredClone(settingsFile);
    },
    get windowTheme() {
      return windowTheme;
    },
    get protocolRequests() {
      return [...protocolRequests];
    },
  },
});

installTauriShim();
const { theme, language } = loadPreferences();
applyTheme(theme);
applyLanguage(language);
// Pretend a session is active so the file panel fetches the mock snapshots above.
setActiveSessionId('preview-session');
const rootEl = document.getElementById('root');
if (rootEl) createRoot(rootEl).render(<App />);
