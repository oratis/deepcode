import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { ChangeManager, gitSpawnEnv, WorkspaceManager } from '@deepcode/core';
import type {
  AttemptsKeepResult,
  AttemptsReadResult,
  AttemptsStartResult,
  InitializeResult,
  ProtocolMethod,
  ProtocolResponse,
  ThreadListResult,
  WorkspaceListResult,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Attempts, type AttemptWorkspaces } from './attempts.js';
import { runAppServer } from './run.js';
import type { TurnExecutionArgs } from './server.js';
import { collectWorkspaceDiff } from './workspace-diff.js';
import { WorkspaceRequests } from './workspace-requests.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
let home: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-attempts-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  await mkdir(home);
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8_000 });
const says = (text: string) => ({
  items: [
    {
      type: 'assistant_message' as const,
      payload: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
    },
  ],
});

type Work = (args: TurnExecutionArgs) => Promise<object | void>;

function serve(work: Work, workspaces: AttemptWorkspaces = new WorkspaceManager(home)) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map<number, (response: ProtocolResponse) => void>();
  createInterface({ input: output }).on('line', (line) => {
    const response = JSON.parse(line) as ProtocolResponse;
    if (typeof response.id === 'number') pending.get(response.id)?.(response);
  });
  const done = runAppServer({
    ...{ input, output, home },
    executor: { execute: async (args) => (await work(args)) ?? {} },
    workspaces: new WorkspaceRequests(workspaces as WorkspaceManager),
    attempts: new Attempts(workspaces, new ChangeManager(home), (cwd, base) =>
      collectWorkspaceDiff(cwd, { base, home }),
    ),
  });
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const mine = ++id;
    const response = new Promise<ProtocolResponse>((resolve) => pending.set(mine, resolve));
    input.write(`${JSON.stringify({ id: mine, method, params })}\n`);
    const { result, error } = await response;
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  return {
    call,
    start: (models: Array<string | undefined>, more: Record<string, unknown> = {}) =>
      call<AttemptsStartResult>('attempts/start', {
        source: repo,
        input: { text: 'Fix the login\nThe details.', mode: 'plan' },
        attempts: models.map((model) => ({ model })),
        ...more,
      }),
    read: (set: string) => call<AttemptsReadResult>('attempts/read', { set }),
    /** What the user sees, once it looks like this. */
    states: (set: string, wanted: string[]) =>
      until(async () => {
        const read = await call<AttemptsReadResult>('attempts/read', { set });
        expect(read.attempts.map(({ state }) => state)).toEqual(wanted);
        return read.attempts;
      }),
    close: async () => {
      input.end();
      await done;
    },
  };
}

describe('attempts', () => {
  it('do the task apart from each other, from one commit, and can be compared', async () => {
    const inputs: unknown[] = [];
    const manager = new WorkspaceManager(home);
    const create = manager.create.bind(manager);
    vi.spyOn(manager, 'create').mockImplementation(async (options) => {
      const made = await create(options);
      // Somebody commits while they are being made.
      if (options.attempt?.number === 1) git(repo, 'commit', '-qm', 'more', '--allow-empty');
      return made;
    });
    const { call, start, states, read, close } = serve(async ({ thread, input }) => {
      inputs.push(input);
      await writeFile(join(thread.cwd, 'a.txt'), `one\nby ${input.model}\n`);
      if (input.model === 'large') await writeFile(join(thread.cwd, 'new.txt'), 'x\ny\n');
      return says(`Done with ${input.model}.`);
    }, manager);
    const { capabilities } = await call<InitializeResult>('initialize');
    expect(capabilities.attempts).toBe(true);

    const { set } = await start(['small', 'large']);
    const attempts = await states(set, ['completed', 'completed']);
    expect(attempts).toMatchObject([
      {
        number: 1,
        model: 'small',
        answer: 'Done with small.',
        files: [{ path: 'a.txt', status: 'modified', additions: 1, deletions: 0 }],
        moreFiles: false,
        workspace: { name: 'Fix the login (1)', attempt: { set, number: 1, of: 2 } },
        turns: [{ startedAt: expect.any(String), completedAt: expect.any(String) }],
      },
      {
        number: 2,
        model: 'large',
        files: [
          { path: 'a.txt', additions: 1 },
          { path: 'new.txt', additions: 2 },
        ],
      },
    ]);
    expect((await read(set)).task).toBe('Fix the login\nThe details.');
    const [one, two] = attempts.map(({ workspace }) => workspace);
    expect(one!.baseCommit).toBe(two!.baseCommit);
    expect(one!.path).not.toBe(two!.path);
    expect(inputs).toHaveLength(2);
    // The mode the user chose, and nothing the client did not name.
    for (const input of inputs)
      expect(input).toEqual({
        text: 'Fix the login\nThe details.',
        mode: 'plan',
        model: expect.stringMatching(/^(?:small|large)$/),
      });
    // The user's own folder is as it was.
    expect(git(repo, 'status', '--porcelain')).toBe('');
    await close();
  });

  it('begin after the setup script of their workspace', async () => {
    let finish!: () => void;
    const setup = new Promise<void>((resolve) => (finish = resolve));
    const manager = new WorkspaceManager(home);
    const settled = manager.settled.bind(manager);
    vi.spyOn(manager, 'settled').mockImplementation(async (id) => {
      await setup;
      return settled(id);
    });
    const work = vi.fn(async () => undefined);
    const { call, start, states, close } = serve(work, manager);
    const { set } = await start([undefined, undefined]);
    const [first, second] = await states(set, ['preparing', 'preparing']);
    // They are named after the task before anything has been said in them.
    const { threads } = await call<ThreadListResult>('thread/list');
    expect(threads.map(({ title }) => title).sort()).toEqual([
      'Fix the login (1)',
      'Fix the login (2)',
    ]);
    const others = [second!.workspace.id];
    const early = { set, workspaceId: first!.workspace.id, others };
    expect(await call('attempts/keep', early)).toMatchObject({
      others: [{ number: 2, error: expect.stringContaining('setup script still runs') }],
    });
    expect(work).not.toHaveBeenCalled();
    finish();
    await states(set, ['completed', 'completed']);
    expect(work).toHaveBeenCalledTimes(2);
    await close();
  });

  it('do not begin when DeepCode closes before that, and say so later', async () => {
    const manager = new WorkspaceManager(home);
    let closed!: () => void;
    const over = new Promise<void>((resolve) => (closed = resolve));
    vi.spyOn(manager, 'settled').mockReturnValue(over as never);
    vi.spyOn(manager, 'close').mockImplementation(async () => closed());
    const work = vi.fn(async () => undefined);
    const before = serve(work, manager);
    const { set } = await before.start([undefined, undefined]);
    await before.states(set, ['preparing', 'preparing']);
    await before.close();
    expect(work).not.toHaveBeenCalled();

    const after = serve(work);
    await after.states(set, ['idle', 'idle']);
    await after.close();
  });

  it('leave one, and put what the others did on their branches', async () => {
    const stopped = vi.fn();
    const { call, start, states, close } = serve(async ({ thread, input, signal }) => {
      await writeFile(join(thread.cwd, 'a.txt'), `by ${input.model}\n`);
      await writeFile(join(thread.cwd, `${input.model}.txt`), 'new\n');
      if (input.model !== 'slow') return says('Done.');
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      stopped();
      return undefined;
    });
    const { set } = await start(['good', 'other', 'slow']);
    const attempts = await until(async () => {
      const seen = await states(set, ['completed', 'completed', 'working']);
      expect(seen[2]!.files).toHaveLength(2);
      return seen;
    });
    const [good, other, slow] = attempts.map(({ workspace }) => workspace);
    await expect(
      call('attempts/keep', { set, workspaceId: good!.id, others: [other!.id] }),
    ).rejects.toThrow(/invalid_request: The attempts have changed since. Nothing was done/);
    expect(stopped).not.toHaveBeenCalled();

    const chosen = { set, workspaceId: good!.id, others: [slow!.id, other!.id] };
    const [result, twice] = await Promise.allSettled([
      call<AttemptsKeepResult>('attempts/keep', chosen),
      call<AttemptsKeepResult>('attempts/keep', chosen),
    ]);
    expect(result).toMatchObject({
      value: {
        others: [
          { number: 2, workspaceId: other!.id, branch: other!.branch },
          { number: 3, workspaceId: slow!.id, branch: slow!.branch },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('error');
    expect(twice).toMatchObject({ status: 'rejected' });
    expect(stopped).toHaveBeenCalledTimes(1);

    for (const { branch, path } of [other!, slow!]) {
      await expect(access(path)).rejects.toThrow();
      expect(git(repo, 'log', '-1', '--format=%s', branch)).toMatch(/^Attempt [23]: Fix the login/);
    }
    expect(git(repo, 'show', `${slow!.branch}:slow.txt`)).toBe('new');
    expect(git(repo, 'show', `${other!.branch}:a.txt`)).toBe('by other');
    // The chosen one is untouched, its changes still for the user to commit.
    expect(await readFile(join(good!.path, 'a.txt'), 'utf8')).toBe('by good\n');
    expect(git(repo, 'rev-parse', good!.branch)).toBe(good!.baseCommit);
    expect(await states(set, ['completed', 'put-away', 'put-away'])).toMatchObject([
      { files: [{}, {}] },
      { files: [], workspace: { state: 'archived' } },
      {},
    ]);
    await close();
  });

  it('stay when their work cannot be saved', async () => {
    const { call, start, states, close } = serve(async ({ thread, input }) => {
      await writeFile(join(thread.cwd, 'a.txt'), `by ${input.model}\n`);
      if (input.model !== 'nested') return;
      // Git would leave out what is in here, and archiving would delete it.
      await mkdir(join(thread.cwd, 'inner'));
      git(join(thread.cwd, 'inner'), 'init', '-q');
      await writeFile(join(thread.cwd, 'inner', 'only-copy.txt'), 'precious');
    });
    const { set } = await start(['good', 'nested']);
    const [good, nested] = await states(set, ['completed', 'completed']);
    const { others } = await call<AttemptsKeepResult>('attempts/keep', {
      ...{ set, workspaceId: good!.workspace.id, others: [nested!.workspace.id] },
    });
    expect(others).toMatchObject([{ number: 2, error: expect.stringContaining('inner') }]);
    const { path } = nested!.workspace;
    expect(await readFile(join(path, 'inner', 'only-copy.txt'), 'utf8')).toBe('precious');
    await states(set, ['completed', 'completed']);
    await close();
  });

  it('say why one failed', async () => {
    const { start, states, close } = serve(async ({ input }) => {
      if (input.model === 'bad') throw new Error('no such model');
      return says('Fine.');
    });
    const { set } = await start(['good', 'bad']);
    const [good, bad] = await states(set, ['completed', 'failed']);
    expect(bad!.error).toBe('no such model');
    expect(good).not.toHaveProperty('error');
    await close();
  });

  it('are all made or none', async () => {
    const manager = new WorkspaceManager(home);
    const create = manager.create.bind(manager);
    vi.spyOn(manager, 'create').mockImplementation(async (options) => {
      if (options.attempt?.number === 2) throw new Error('disk full');
      return create(options);
    });
    const work = vi.fn(async () => undefined);
    const { call, start, close } = serve(work, manager);
    await expect(start(['a', 'b', 'c'])).rejects.toThrow(/disk full/);
    const { workspaces } = await call<WorkspaceListResult>('workspaces/list');
    expect(workspaces.map(({ state }) => state)).toEqual(['archived', 'archived']);
    expect((await call<ThreadListResult>('thread/list')).threads).toEqual([]);
    expect(work).not.toHaveBeenCalled();
    await close();
  });

  it('refuse what makes no sense', async () => {
    const { call, start, close } = serve(async () => undefined);
    await expect(start(['one'])).rejects.toThrow(/attempts must be 2 to 4/);
    await expect(start(['1', '2', '3', '4', '5'])).rejects.toThrow(/attempts must be 2 to 4/);
    await expect(start(['a', 'b'], { input: { text: ' ' } })).rejects.toThrow(/1 to 100000/);
    await expect(start(['a', 'b'], { baseRef: 'nowhere' })).rejects.toThrow(/No commit found/);
    await expect(call('attempts/read', { set: 'set-1' })).rejects.toThrow(/no such attempts/);
    // A client can't say that a workspace belongs to a set.
    const attempt = { set: 'set-1', number: 1, of: 1 };
    await call('workspaces/create', { source: repo, attempt });
    await expect(call('attempts/read', { set: 'set-1' })).rejects.toThrow(/no such attempts/);
    await close();
  });
});
