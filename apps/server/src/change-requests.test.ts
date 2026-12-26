import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChangeManager, gitSpawnEnv } from '@deepcode/core';
import type {
  ChangesStatusResult,
  InitializeResult,
  ProtocolMethod,
  ThreadSnapshot,
  TurnSnapshot,
  WorkspaceDiffResult,
} from '@deepcode/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChangeRequests, type ChangeService } from './change-requests.js';
import { AppServer, type TurnExecutor } from './server.js';
import { collectWorkspaceDiff } from './workspace-diff.js';

vi.setConfig({ testTimeout: 30_000 });

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-server-changes-')));
});
afterEach(() => rm(root, { recursive: true, force: true }));

function serve(service?: ChangeService, executor: TurnExecutor = { execute: async () => ({}) }) {
  const server = new AppServer({
    executor,
    changes: service && new ChangeRequests(service),
    workspaceDiff: (cwd, scope) => collectWorkspaceDiff(cwd, scope),
  });
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  return { server, call };
}

const fake = () => ({
  status: vi.fn(async () => ({}) as never),
  commit: vi.fn(async () => ({ commit: 'c' })),
  push: vi.fn(async () => ({ commit: 'c' })),
  github: vi.fn(async () => ({}) as never),
  openPullRequest: vi.fn(async () => ({ number: 1, url: '' })),
  checkLog: vi.fn(async () => ({ text: '', shortened: false })),
  close: vi.fn(async () => undefined),
});

const REQUESTS = {
  'changes/commit': {
    branch: 'b',
    head: '',
    message: 'm',
    files: [{ path: 'a', version: 'v' }],
  },
  'changes/push': { branch: 'b', commit: 'c', remote: 'origin', address: 'github.com:o/r' },
  'changes/github': { remote: 'origin' },
  'changes/pull-request': {
    ...{ remote: 'origin', branch: 'b', commit: 'c', repository: 'o/r' },
    ...{ base: 'main', title: 't', body: '', draft: false },
  },
  'changes/check-log': { remote: 'origin', repository: 'o/r', checkId: '1' },
} as const;

describe('changes/*', () => {
  it('is offered only by a host that serves it', async () => {
    const without = serve();
    const { capabilities } = await without.call<InitializeResult>('initialize', {
      protocolVersion: 1,
    });
    expect(capabilities.changes).toBeUndefined();
    const { id: threadId } = await without.call<ThreadSnapshot>('thread/start', { cwd: root });
    await expect(without.call('changes/status', { threadId })).rejects.toThrow('not available');
    const offered = await serve(fake()).call<InitializeResult>('initialize', {
      protocolVersion: 1,
    });
    expect(offered.capabilities.changes).toBe(true);
  });

  it('acts in the folder of the thread, whatever else the request says', async () => {
    const service = fake();
    const { call } = serve(service);
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: root });
    for (const [method, params] of Object.entries(REQUESTS))
      await call(method as ProtocolMethod, { threadId, cwd: '/elsewhere', extra: 1, ...params });
    expect(service.commit).toHaveBeenCalledWith(root, REQUESTS['changes/commit']);
    expect(service.push).toHaveBeenCalledWith(root, REQUESTS['changes/push']);
    expect(service.github).toHaveBeenCalledWith(root, 'origin');
    expect(service.openPullRequest).toHaveBeenCalledWith(root, REQUESTS['changes/pull-request']);
    expect(service.checkLog).toHaveBeenCalledWith(root, REQUESTS['changes/check-log']);
  });

  it('refuses a request that leaves out any part of what the user confirmed', async () => {
    const service = fake();
    const { call } = serve(service);
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: root });
    for (const [method, params] of Object.entries(REQUESTS))
      for (const key of Object.keys(params)) {
        const { [key]: _left, ...rest } = params as Record<string, unknown>;
        await expect(call(method as ProtocolMethod, { threadId, ...rest })).rejects.toThrow(
          'invalid_request',
        );
      }
    for (const files of [[], [{}], [{ path: 'a' }], ['a'], [null], 'a'])
      await expect(
        call('changes/commit', { threadId, ...REQUESTS['changes/commit'], files }),
      ).rejects.toThrow('invalid_request');
    for (const method of [service.commit, service.push, service.github, service.openPullRequest])
      expect(method).not.toHaveBeenCalled();
    expect(service.checkLog).not.toHaveBeenCalled();
  });

  it('does not commit while a turn works on the same files', async () => {
    const service = fake();
    const ends: Array<() => void> = [];
    const { call, server } = serve(service, {
      execute: () => new Promise((resolve) => ends.push(() => resolve({}))),
    });
    await mkdir(join(root, 'repo/inner'), { recursive: true });
    await mkdir(join(root, 'repo-2'));
    const thread = async (cwd: string) =>
      (await call<ThreadSnapshot>('thread/start', { cwd: join(root, cwd) })).id;
    const commit = (threadId: string) =>
      call('changes/commit', { threadId, ...REQUESTS['changes/commit'] });
    const working = await thread('repo/inner');
    const above = await thread('repo');
    const beside = await thread('repo-2');
    await call<TurnSnapshot>('turn/start', { threadId: working, input: { text: 'work' } });
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    await expect(commit(working)).rejects.toThrow('A turn is running in this folder');
    await expect(commit(above)).rejects.toThrow('A turn is running in this folder');
    await expect(commit(beside)).resolves.toEqual({ commit: 'c' });
    // A push takes what is committed, which the turn doesn't change.
    await call('changes/push', { threadId: working, ...REQUESTS['changes/push'] });
    ends[0]!();
    await vi.waitFor(() => commit(working));
    await server.shutdown();
    expect(service.close).toHaveBeenCalled();
  });

  it('commits what the diff showed, and refuses once it is something else', async () => {
    const git = (...args: string[]) => {
      const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: gitSpawnEnv() });
      if (run.status !== 0) throw new Error(run.stderr);
      return run.stdout.trim();
    };
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    await writeFile(join(root, 'a.txt'), 'one\n');
    const { call, server } = serve(new ChangeManager(join(root, 'none')));
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: root });
    const look = async () => {
      const { uncommitted } = await call<WorkspaceDiffResult>('workspace/diff', { threadId });
      const { branch, head = '' } = await call<ChangesStatusResult>('changes/status', { threadId });
      const files = uncommitted!.map(({ path, version }) => ({ path, version }));
      return { threadId, branch, head, message: 'First', files };
    };
    const seen = await look();
    await writeFile(join(root, 'a.txt'), 'two\n');
    await expect(call('changes/commit', seen)).rejects.toThrow('a.txt has changed since');
    const { commit } = await call<{ commit: string }>('changes/commit', await look());
    expect(git('rev-parse', 'HEAD')).toBe(commit);
    expect(git('show', 'HEAD:a.txt')).toBe('two');
    await server.shutdown();
  });
});
