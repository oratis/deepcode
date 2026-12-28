// Rewinding over the store and the tools that production uses. A turn does what
// its message says: `a.txt = one` writes a file, `$ …` runs a command.

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import {
  gitSpawnEnv,
  RuntimeHost,
  ToolRegistry,
  withoutReminders,
  type LedgerRecord,
  type NewLedgerRecord,
  type Provider,
  type ProviderRunOpts,
} from '@deepcode/core';
import { SessionManager } from '@deepcode/core/sessions';
import type {
  AttentionListResult,
  InitializeResult,
  ProtocolMethod,
  RewindConflicts,
  RewindPlanResult,
  RewindResult,
  ThreadSnapshot,
  TurnSnapshot,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AttentionQueue } from './attention.js';
import { RewindRequests } from './rewind-requests.js';
import { RuntimeHostExecutor } from './runtime-executor.js';
import { AppServer, type AppServerOptions } from './server.js';
import { CanonicalThreadStore } from './store.js';
import { usageSummary } from './usage-summary.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
let repo: string;
let ledger: NewLedgerRecord[];
beforeEach(async () => {
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-rewind-')));
  repo = join(root, 'repo');
  await mkdir(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, env: gitSpawnEnv() });
  await writeFile(join(repo, 'a.txt'), 'original');
  ledger = [];
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** What the model was given, one text per message. */
let given: string[] = [];
let calls = 0;
const provider: Provider = {
  name: 'scripted',
  async runTurn({ messages }: ProviderRunOpts) {
    const content = messages.at(-1)!.content;
    const usage = {
      ...{ inputTokens: 1_000_000, outputTokens: 0 },
      ...{ reasoningTokens: 0, cacheReadTokens: 0 },
    };
    const textsIn = (blocks: typeof content): string[] =>
      blocks.flatMap((block) => (block.type === 'text' ? [withoutReminders(block.text)] : []));
    if (content.some(({ type }) => type === 'tool_result'))
      return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
    given = messages.flatMap((message) => textsIn(message.content));
    const steps = textsIn(content).join('\n').split('\n');
    return {
      content: steps.map((step) => {
        const [path = '', text = ''] = step.split(' = ');
        const id = `call-${++calls}`;
        return step.startsWith('$ ')
          ? { type: 'tool_use', id, name: 'Bash', input: { command: step.slice(2) } }
          : {
              ...{ type: 'tool_use', id, name: 'Write' },
              input: { file_path: join(repo, path), content: text },
            };
      }),
      stopReason: 'tool_use',
      usage,
    };
  },
};

function serve(options: Partial<AppServerOptions> = {}) {
  const sessions = join(root, 'sessions');
  const manager = new SessionManager({ root: sessions });
  const store = new CanonicalThreadStore(join(root, 'threads-v1'), sessions);
  const rewind = new RewindRequests(store, new SessionManager({ root: sessions }), () => ({
    append: async (_kind, record) => {
      ledger.push(record);
      return record as LedgerRecord;
    },
  }));
  const server = new AppServer({
    store,
    rewind,
    attention: AttentionQueue,
    executor: new RuntimeHostExecutor({
      createHost: () =>
        new RuntimeHost({
          ...{ provider, tools: new ToolRegistry(), cwd: repo, mode: 'bypassPermissions' as const },
          disableLedger: true,
        }),
      model: 'deepseek-flash',
      sessionManager: manager,
    }),
    ...options,
  });
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  return { server, store, manager, call };
}

/** A session with these messages, and what the tests do with it. */
async function session(messages: string[], served = serve()) {
  const { server, call } = served;
  const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: repo });
  const send = async (text: string) => {
    const { id } = await call<TurnSnapshot>('turn/start', { threadId, input: { text } });
    await server.waitForIdle();
    return id;
  };
  const turns: string[] = [];
  for (const text of messages) turns.push(await send(text));
  const plan = (turnId: string) => call<RewindPlanResult>('rewind/plan', { threadId, turnId });
  /** Confirm what the plan says. */
  const rewind = async (turnId: string, what: 'both' | 'conversation' | 'files' = 'both') => {
    const { turns, files } = await plan(turnId);
    const ready = files.filter(({ conflict }) => conflict === undefined);
    return call<RewindResult>('rewind/apply', {
      ...{ threadId, turnId },
      turns: what === 'files' ? [] : turns,
      files: what === 'conversation' ? [] : ready.map(({ path }) => path),
    });
  };
  const undo = (at: string, skipConflicts = false) =>
    call<RewindResult | RewindConflicts>('rewind/undo', { threadId, at, skipConflicts });
  const thread = () => call<ThreadSnapshot>('thread/resume', { threadId });
  return { ...served, threadId, turns, send, plan, rewind, undo, thread };
}

async function files(): Promise<Record<string, string>> {
  const names = (await readdir(repo)).filter((name) => name !== '.git').sort();
  const entries = names.map(async (name) => [name, await readFile(join(repo, name), 'utf8')]);
  return Object.fromEntries(await Promise.all(entries)) as Record<string, string>;
}

const idsOf = ({ turns }: ThreadSnapshot) => turns.map(({ id }) => id);

describe('rewind/*', () => {
  it('is offered only by a host that serves it', async () => {
    const without = serve({ rewind: undefined });
    const { capabilities } = await without.call<InitializeResult>('initialize');
    expect(capabilities.rewind).toBeUndefined();
    await expect(without.call('rewind/plan', { threadId: 't', turnId: 'u' })).rejects.toThrow(
      'not available',
    );
    expect((await serve().call<InitializeResult>('initialize')).capabilities.rewind).toBe(true);
  });

  it('goes back to before a message, with everything since', async () => {
    const s = await session([
      'a.txt = one',
      'a.txt = two\nb.txt = new',
      '$ rm a.txt; echo made > c.txt',
    ]);
    expect(await s.plan(s.turns[1]!)).toEqual({
      turns: s.turns.slice(1),
      conversation: true,
      files: [
        { path: 'a.txt', action: 'recreate' },
        { path: 'b.txt', action: 'delete' },
        { path: 'c.txt', action: 'delete' },
      ],
      ...{ gaps: [], moved: false, inherited: 0 },
    });
    expect(await files()).toEqual({ 'b.txt': 'new', 'c.txt': 'made\n' });

    const { thread, files: put } = await s.rewind(s.turns[1]!);
    expect(put).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(await files()).toEqual({ 'a.txt': 'one' });
    expect(idsOf(thread)).toEqual([s.turns[0]]);
    expect(thread.rewound).toMatchObject({ after: s.turns[0], turns: s.turns.slice(1), files: 3 });

    // Nor does the model get any of it.
    await s.send('d.txt = next');
    expect(given).toEqual(['a.txt = one', 'done', 'd.txt = next']);
  });

  it('can leave the files or the conversation alone', async () => {
    const s = await session(['a.txt = one', 'a.txt = two']);
    const talk = await s.rewind(s.turns[1]!, 'conversation');
    expect(idsOf(talk.thread)).toEqual([s.turns[0]]);
    expect(await files()).toEqual({ 'a.txt': 'two' });

    const third = await s.send('a.txt = three');
    const { thread } = await s.rewind(third, 'files');
    expect(await files()).toEqual({ 'a.txt': 'two' });
    expect(idsOf(thread)).toEqual([s.turns[0], third]);
  });

  it('brings the files to one moment, whatever was rewound before', async () => {
    const s = await session(['a.txt = one', 'a.txt = two', 'a.txt = three']);
    await s.rewind(s.turns[2]!, 'files');
    expect(await files()).toEqual({ 'a.txt': 'two' });
    // Across the first rewind, which belongs to no turn.
    await s.rewind(s.turns[1]!, 'files');
    expect(await files()).toEqual({ 'a.txt': 'one' });
    // Forward again: before the third message it was "two".
    await s.rewind(s.turns[2]!, 'files');
    expect(await files()).toEqual({ 'a.txt': 'two' });
    // The turns that left the conversation still count.
    await s.rewind(s.turns[1]!, 'conversation');
    await s.rewind(s.turns[0]!, 'files');
    expect(await files()).toEqual({ 'a.txt': 'original' });
  });

  it('can be undone, in another process too, until the session goes on', async () => {
    const s = await session(['a.txt = one', 'a.txt = two\nb.txt = new']);
    const before = await s.thread();
    const { thread } = await s.rewind(s.turns[0]!);
    expect(idsOf(thread)).toEqual([]);
    expect(await files()).toEqual({ 'a.txt': 'original' });

    const later = serve();
    const undone = await later.call<RewindResult>('rewind/undo', {
      ...{ threadId: s.threadId, at: thread.rewound!.at, skipConflicts: false },
    });
    expect(undone.thread.turns).toEqual(before.turns);
    expect(undone.thread.removedTurns).toEqual([]);
    expect(undone.thread.rewound).toBeUndefined();
    expect(await files()).toEqual({ 'a.txt': 'two', 'b.txt': 'new' });
    await expect(s.undo(thread.rewound!.at)).rejects.toThrow('gone on since');

    const again = await s.rewind(s.turns[1]!);
    await s.send('c.txt = next');
    await expect(s.undo(again.thread.rewound!.at)).rejects.toThrow('gone on since');
    expect(given).toEqual(['a.txt = one', 'done', 'c.txt = next']);
  });

  it('never touches a file that somebody else changed', async () => {
    const s = await session(['a.txt = one\nb.txt = new']);
    await writeFile(join(repo, 'a.txt'), 'mine');
    expect((await s.plan(s.turns[0]!)).files).toEqual([
      { path: 'a.txt', action: 'restore', conflict: 'it has changed since' },
      { path: 'b.txt', action: 'delete' },
    ]);
    const { thread, files: put } = await s.rewind(s.turns[0]!);
    expect(put).toEqual(['b.txt']);
    expect(await files()).toEqual({ 'a.txt': 'mine' });

    // The same goes for undoing it.
    await writeFile(join(repo, 'b.txt'), 'mine');
    const { at } = thread.rewound!;
    expect(await s.undo(at)).toEqual({
      conflicts: [{ path: 'b.txt', action: 'restore', conflict: 'it has changed since' }],
    });
    expect(idsOf(await s.thread())).toEqual([]);
    const { thread: back } = (await s.undo(at, true)) as RewindResult;
    expect(idsOf(back)).toEqual(s.turns);
    expect(await files()).toEqual({ 'a.txt': 'mine', 'b.txt': 'mine' });
  });

  it('does nothing if what the user confirmed is no longer so', async () => {
    const s = await session(['a.txt = one', 'b.txt = new']);
    const { threadId } = s;
    const [turnId, second] = s.turns;
    const both = { threadId, turnId, turns: s.turns, files: ['a.txt', 'b.txt'] };
    const refused = async (params: Record<string, unknown>, why: string) =>
      expect(s.call('rewind/apply', { ...both, ...params })).rejects.toThrow(why);

    await refused({ turns: [turnId] }, 'conversation has changed');
    await refused({ turns: [turnId, turnId] }, 'conversation has changed');
    await refused({ files: ['a.txt'] }, 'files have changed');
    await refused({ files: ['a.txt', 'c.txt'] }, 'files have changed');
    await refused({ turns: [], files: [] }, 'nothing to go back to');
    await refused({ turnId: 'elsewhere' }, 'no longer in the conversation');
    await refused({ turns: undefined }, 'turns must be a list');
    await refused({ files: [1] }, 'files must be a list');
    await writeFile(join(repo, 'b.txt'), 'mine');
    await refused({}, 'files have changed');

    expect(idsOf(await s.thread())).toEqual([turnId, second]);
    expect(await files()).toEqual({ 'a.txt': 'one', 'b.txt': 'mine' });
    expect(ledger).toEqual([]);
  });

  it('says what it does not undo', async () => {
    const s = await session(['$ git -c user.name=t -c user.email=t@t commit -qm x --allow-empty']);
    expect(await s.plan(s.turns[0]!)).toMatchObject({ files: [], moved: true });

    // What the turns of the original did is on record there, not in the copy.
    await s.send('a.txt = one');
    const { id } = await s.call<ThreadSnapshot>('thread/fork', { threadId: s.threadId });
    expect(await s.call('rewind/plan', { threadId: id, turnId: s.turns[0] })).toMatchObject({
      files: [],
      inherited: 2,
    });

    await rm(join(repo, '.git'), { recursive: true });
    const blind = await s.send('$ echo x > x.txt');
    const { gaps } = await s.plan(blind);
    expect(gaps).toEqual(['this folder is not in a Git repository']);
  });

  it('waits for turns that may be changing the files', async () => {
    const ends: Array<() => void> = [];
    const executor = {
      execute: () => new Promise<object>((resolve) => ends.push(() => resolve({}))),
    };
    const end = async (turn: number) => {
      await vi.waitFor(() => expect(ends).toHaveLength(turn));
      ends[turn - 1]!();
      await other.server.waitForIdle();
    };
    const s = await session(['a.txt = one']);
    const other = serve({ executor, store: s.store });
    const { threadId } = s;
    const [turnId] = s.turns;
    const both = { threadId, turnId, turns: s.turns, files: ['a.txt'] };

    // Another session in the same folder: the files have to wait, the conversation doesn't.
    const { id } = await other.call<ThreadSnapshot>('thread/start', { cwd: join(repo, 'sub') });
    await mkdir(join(repo, 'sub'));
    await other.call('turn/start', { threadId: id, input: { text: 'work' } });
    await expect(other.call('rewind/apply', both)).rejects.toThrow('Another session');
    expect((await other.call<RewindPlanResult>('rewind/plan', both)).files).toHaveLength(1);
    const { thread } = await other.call<RewindResult>('rewind/apply', { ...both, files: [] });
    await end(1);

    // This session itself.
    await other.call('rewind/undo', { threadId, at: thread.rewound!.at });
    await other.call('turn/start', { threadId, input: { text: 'work' } });
    for (const method of ['rewind/plan', 'rewind/apply', 'rewind/undo'] as const)
      await expect(other.call(method, both)).rejects.toThrow('running in this session');
    // By a server that knows nothing of it.
    await expect(s.call('rewind/apply', { ...both, files: [] })).rejects.toThrow('active writer');
    await end(2);
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('one');
  });

  it('admits it if only the files could be put back', async () => {
    const s = await session(['a.txt = one']);
    vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('disk full'));
    await expect(s.rewind(s.turns[0]!)).rejects.toThrow(
      'The files were put back, but the conversation could not be saved: disk full',
    );
    expect(await files()).toEqual({ 'a.txt': 'original' });
    expect(idsOf(await s.thread())).toEqual(s.turns);
  });

  it('is on record, and what was paid for stays paid', async () => {
    const s = await session(['a.txt = one', 'a.txt = two']);
    const spent = usageSummary(await s.store.recorded());
    expect(spent.rows).toMatchObject([{ turns: 2, inputTokens: 4_000_000 }]);
    expect((await s.call<AttentionListResult>('attention/list')).items).toHaveLength(1);
    const { thread } = await s.rewind(s.turns[1]!);
    expect(usageSummary(await s.store.recorded())).toEqual(spent);
    expect(thread.removedTurns).toMatchObject([{ id: s.turns[1], items: [] }]);
    // "Finished" is no news about a turn that is gone.
    expect((await s.call<AttentionListResult>('attention/list')).items).toEqual([]);

    expect(ledger).toEqual([
      expect.objectContaining({
        ...{ actor: 'user', threadId: s.threadId, paths: ['a.txt'] },
        intent: 'rewind to before: a.txt = two',
        change: thread.rewound!.change,
      }),
    ]);
    await s.undo(thread.rewound!.at);
    expect(usageSummary(await s.store.recorded())).toEqual(spent);
    expect(ledger).toHaveLength(2);
  });

  it('leaves the history of another engine alone, but not the files', async () => {
    const s = await session(['a.txt = one']);
    const [turnId] = s.turns;
    await s.manager.record(s.threadId, [
      { type: 'engine.bound', payload: { engine: 'claude-sdk' } },
    ]);
    expect(await s.plan(turnId!)).toMatchObject({ conversation: false });
    await expect(s.rewind(turnId!, 'both')).rejects.toThrow('SDK');
    expect(await files()).toEqual({ 'a.txt': 'one' });
    await s.rewind(turnId!, 'files');
    expect(await files()).toEqual({ 'a.txt': 'original' });
  });

  it('takes a session of an older version back to its beginning', async () => {
    const id = 'older';
    const { manager, call } = serve();
    const at = '2026-01-01T00:00:00.000Z';
    const said = (role: string, text: string) =>
      JSON.stringify({ role, content: [{ type: 'text', text }], timestamp: at });
    await mkdir(join(root, 'sessions'));
    const file = (name: string) => join(root, 'sessions', id + name);
    await writeFile(file('.jsonl'), `${said('user', 'hello')}\n${said('assistant', 'hi')}\n`);
    await writeFile(
      file('.meta.json'),
      JSON.stringify({ id, cwd: repo, createdAt: at, updatedAt: at }),
    );

    const turnId = `legacy-${id}`;
    const { thread } = await call<RewindResult>('rewind/apply', {
      ...{ threadId: id, turnId, turns: [turnId], files: [] },
    });
    expect(thread.turns).toEqual([]);
    expect((await manager.load(id))!.messages).toEqual([]);
    const undone = await call<RewindResult>('rewind/undo', {
      ...{ threadId: id, at: thread.rewound!.at },
    });
    expect(undone.thread.turns[0]!.items).toHaveLength(2);
  });
});
