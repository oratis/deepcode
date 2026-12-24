import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { BashTool, gitSpawnEnv, WorkspaceManager } from '@deepcode/core';
import type {
  InitializeResult,
  ProtocolMethod,
  ProtocolResponse,
  ThreadSnapshot,
  WorkspaceListResult,
  WorkspaceRecord,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AttentionQueue } from './attention.js';
import { runAppServer } from './run.js';
import type { TurnExecutor } from './server.js';
import { WorkspaceRequests, type WorkspaceService } from './workspace-requests.js';
import { withWorkspaceVariables, workspacePrompt } from './workspace-tools.js';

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
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-server-ws-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  await mkdir(home);
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'one');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `vi.waitFor` gives up after one second, which a busy machine can exceed. */
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 4_000 });

function serve(executor: TurnExecutor, workspaces?: WorkspaceService) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map<number, (response: ProtocolResponse) => void>();
  createInterface({ input: output }).on('line', (line) => {
    const response = JSON.parse(line) as ProtocolResponse;
    if (typeof response.id === 'number') pending.get(response.id)?.(response);
  });
  const done = runAppServer({
    input,
    output,
    home,
    executor,
    workspaces: workspaces && new WorkspaceRequests(workspaces),
    attention: AttentionQueue,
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
  const close = async () => {
    input.end();
    await done;
  };
  return { call, close };
}

describe('workspaces over stdio', () => {
  it('creates, protects while a turn runs, and archives', async () => {
    let end!: () => void;
    const { call, close } = serve(
      { execute: () => new Promise((resolve) => (end = () => resolve({}))) },
      new WorkspaceManager(home),
    );
    const { capabilities } = await call<InitializeResult>('initialize');
    expect(capabilities).toMatchObject({ workspaces: true, attention: true });

    const made = await Promise.all(
      ['one', 'two', 'three'].map((name) =>
        call<WorkspaceRecord>('workspaces/create', { source: repo, name }),
      ),
    );
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(4);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    const { id: workspaceId, path, branch } = made[0]!;

    const thread = await call<ThreadSnapshot>('thread/start', { cwd: path });
    const turn = { threadId: thread.id, input: { text: 'work' } };
    await call('turn/start', turn);
    await until(() => expect(end).toBeDefined());
    await expect(call('workspaces/archive', { workspaceId })).rejects.toThrow(
      /invalid_state: .*in use by a running turn/,
    );
    end();
    await until(async () =>
      expect(await call('workspaces/archive', { workspaceId })).toEqual({
        workspaceId,
        archived: true,
        keptBranch: branch,
      }),
    );
    // The thread outlives the folder, but nothing may run in it.
    await expect(call('turn/start', turn)).rejects.toThrow(/invalid_state: .*archived/);
    expect((await call<ThreadSnapshot>('thread/read', { threadId: thread.id })).turns).toHaveLength(
      1,
    );
    const { workspaces } = await call<WorkspaceListResult>('workspaces/list');
    expect(workspaces.map(({ state }) => state).sort()).toEqual(['archived', 'ready', 'ready']);
    await expect(call('workspaces/create', { source: 7 })).rejects.toThrow(/invalid_request/);
    await expect(call('workspaces/status', { workspaceId: '../x' })).rejects.toThrow(
      /invalid_request/,
    );
    await close();
  });

  it('answers other requests while a workspace is being created', async () => {
    let finish!: (record: WorkspaceRecord) => void;
    const slow = {
      create: () => new Promise<WorkspaceRecord>((resolve) => (finish = resolve)),
      close: async () => finish({ id: 'ws' } as WorkspaceRecord),
    } as unknown as WorkspaceService;
    const { call, close } = serve({ execute: async () => ({}) }, slow);
    const creating = call('workspaces/create', { source: repo });
    await call('thread/list');
    // Closing the connection still answers what was asked before it.
    await close();
    expect(await creating).toEqual({ id: 'ws' });
  });

  it('an editor server manages no workspaces but still marks them as in use', async () => {
    const manager = new WorkspaceManager(home);
    const { id, path } = await manager.create({ source: repo });
    let end: (() => void) | undefined;
    const { call, close } = serve({
      execute: () => new Promise((resolve) => (end = () => resolve({}))),
    });
    const { capabilities } = await call<InitializeResult>('initialize');
    expect(capabilities).not.toHaveProperty('workspaces');
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: path });
    await call('turn/start', { threadId, input: { text: 'work' } });
    await until(() => expect(end).toBeDefined());
    await expect(manager.archive(id)).rejects.toThrow(/in use/);
    end!();
    await close();
    await manager.archive(id);
  });

  it('runs ordinary turns even when the workspace registry is damaged', async () => {
    await mkdir(join(home, 'workspaces'));
    await writeFile(join(home, 'workspaces', 'registry.json'), 'garbage');
    const { call, close } = serve({ execute: async () => ({}) }, new WorkspaceManager(home));
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: repo });
    await call('turn/start', { threadId, input: { text: 'work' } });
    await expect(call('workspaces/list')).rejects.toThrow(/Unreadable/);
    await close();
  });
});

describe('two processes', () => {
  it('create workspaces at the same time without sharing anything', async () => {
    const script = `
      import { WorkspaceManager } from '@deepcode/core';
      const [home, source] = process.argv.slice(1);
      const manager = new WorkspaceManager(home);
      for (let i = 0; i < 3; i++) await manager.create({ source, name: 'same name' });
      const race = await manager.create({ source, branch: 'contested' }).then(() => 'won', () => 'lost');
      process.stdout.write(race);
    `;
    const outcomes = await Promise.all(
      [0, 1].map(async () => {
        // Run from this package, so the import resolves to the built core.
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, repo], {
          cwd: import.meta.dirname,
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
        const [code] = await once(child, 'close');
        expect(code).toBe(0);
        return out;
      }),
    );
    expect(outcomes.sort()).toEqual(['lost', 'won']);
    const all = await new WorkspaceManager(home).list();
    expect(all).toHaveLength(7);
    for (const key of ['id', 'path', 'branch', 'port'] as const)
      expect(new Set(all.map((workspace) => workspace[key])).size, key).toBe(7);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(8);
  });
});

describe('workspace variables for shell commands', () => {
  const variables = { DEEPCODE_PORT: '20010', DEEPCODE_WORKSPACE_NAME: "it's $(touch pwned)" };

  it('reach the command, and a name cannot smuggle one in', async () => {
    const result = await withWorkspaceVariables([BashTool], variables)[0]!.execute(
      { command: 'printf "%s|%s" "$DEEPCODE_PORT" "$DEEPCODE_WORKSPACE_NAME"' },
      { cwd: root },
    );
    expect(result.content).toContain(`20010|${variables.DEEPCODE_WORKSPACE_NAME}`);
    await expect(access(join(root, 'pwned'))).rejects.toThrow();
  });

  it('leave excluded and invalid commands exactly as they were', async () => {
    const execute = vi.fn(async () => ({ content: '' }));
    const [tool] = withWorkspaceVariables([{ ...BashTool, execute }], variables, ['git']);
    for (const input of [{ command: 'git status' }, { command: '' }, { command: 3 }]) {
      await tool!.execute(input, { cwd: root });
      expect(execute).toHaveBeenLastCalledWith(input, { cwd: root });
    }
    await tool!.execute({ command: 'git status && npm test' }, { cwd: root });
    expect(execute).toHaveBeenLastCalledWith(
      {
        command: expect.stringMatching(/^export DEEPCODE_PORT='20010' .*; git status && npm test$/),
      },
      { cwd: root },
    );
  });

  it('tells the model which ports are its own', () => {
    expect(workspacePrompt(variables)).toContain('ports 20010-20019');
  });
});
