import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceManager } from '../workspaces/index.js';
import { openCheckout, startingPoint, uncommittedFiles } from './checkout.js';
import { fixture, git, type Fixture } from './fixture.test-util.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let at: Fixture;
beforeEach(async () => {
  at = await fixture();
});
afterEach(() => at.remove());

describe('status', () => {
  it('says where the branch stands and where a push would go', async () => {
    const { repo, changes } = at;
    git(repo, 'checkout', '-qb', 'fix/login');
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    git(repo, 'commit', '-qam', 'Fix the login');
    const main = git(repo, 'rev-parse', 'main');
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await changes.status(repo)).toEqual({
      repository: true,
      branch: 'fix/login',
      head,
      start: { commit: main, ref: 'origin/main' },
      commits: [{ id: head, subject: 'Fix the login' }],
      ahead: 1,
      remotes: [
        {
          name: 'origin',
          address: 'github.com:octo/app.git',
          host: 'github.com',
          repository: 'octo/app',
          ahead: 0,
          behind: 0,
          defaultBranch: 'main',
        },
      ],
      skippedHooks: [],
      refused: {},
    });
  });

  it('works outside a repository, and in one without a commit or a branch', async () => {
    const { root, repo, changes } = at;
    await mkdir(join(root, 'plain'));
    expect(await changes.status(join(root, 'plain'))).toMatchObject({ repository: false });
    const fresh = join(root, 'fresh');
    await mkdir(fresh);
    git(fresh, 'init', '-q');
    expect(await changes.status(fresh)).toMatchObject({ branch: 'main', commits: [], refused: {} });
    git(repo, 'checkout', '-q', '--detach');
    const detached = await changes.status(repo);
    expect(detached.branch).toBeUndefined();
    expect(detached.refused.commit).toContain('No branch is checked out');
    expect(detached.refused.push).toBe(detached.refused.commit);
  });

  it('names the hooks it leaves out, also those of husky', async () => {
    const { repo, changes } = at;
    await writeFile(join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(repo, '.git/hooks/commit-msg'), '#!/bin/sh\n', { mode: 0o644 });
    expect((await changes.status(repo)).skippedHooks).toEqual(['pre-commit']);
    await mkdir(join(repo, '.husky/_'), { recursive: true });
    for (const name of ['pre-commit', 'commit-msg', 'pre-push'])
      await writeFile(join(repo, '.husky/_', name), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(repo, '.husky/commit-msg'), 'pnpm check\n');
    git(repo, 'config', 'core.hooksPath', '.husky/_');
    expect((await changes.status(repo)).skippedHooks).toEqual(['commit-msg']);
  });

  it('refuses while a merge is unfinished', async () => {
    const { repo, data, changes, seen } = at;
    git(repo, 'checkout', '-qb', 'other');
    await writeFile(join(repo, 'a.txt'), 'theirs\n');
    git(repo, 'commit', '-qam', 'theirs');
    git(repo, 'checkout', '-q', 'main');
    await writeFile(join(repo, 'a.txt'), 'ours\n');
    git(repo, 'commit', '-qam', 'ours');
    expect(() => git(repo, 'merge', 'other')).toThrow();
    expect((await changes.status(repo)).refused.commit).toContain('A merge is unfinished');
    await expect(changes.commit(repo, await seen(repo))).rejects.toThrow('A merge is unfinished');
    const files = await uncommittedFiles((await openCheckout(data, repo))!);
    expect(files.map(({ path, status }) => [path, status])).toEqual([['a.txt', 'conflicted']]);
  });
});

describe('the starting point of a workspace', () => {
  const start = async (cwd: string) => startingPoint((await openCheckout(at.data, cwd))!);

  it('is the commit it was made from, until a newer base is merged in', async () => {
    const { repo, data, changes } = at;
    const manager = new WorkspaceManager(data);
    const made = git(repo, 'rev-parse', 'HEAD');
    const { path } = await manager.create({ source: repo, name: 'Task' });
    await writeFile(join(path, 'task.txt'), 'task\n');
    git(path, 'add', '-A');
    git(path, 'commit', '-qm', 'task');
    expect((await start(path))!.commit).toBe(made);
    expect((await changes.status(path)).ahead).toBe(1);

    await writeFile(join(repo, 'b.txt'), 'newer\n');
    git(repo, 'commit', '-qam', 'newer');
    git(repo, 'push', '-q', 'origin', 'main');
    const newer = git(repo, 'rev-parse', 'HEAD');
    expect((await start(path))!.commit).toBe(made);
    git(path, 'merge', '-q', '--no-edit', 'origin/main');
    expect(await start(path)).toEqual({ commit: newer, ref: 'origin/main' });
    // And with a rebase, which leaves the old base out of the branch's own commits.
    git(path, 'reset', '-q', '--hard', 'HEAD~1');
    git(path, 'rebase', '-q', 'origin/main');
    expect((await start(path))!.commit).toBe(newer);
    await manager.close();
  });

  it('never goes back, for commits of the source that were not pushed', async () => {
    const { repo, data } = at;
    await writeFile(join(repo, 'b.txt'), 'local only\n');
    git(repo, 'commit', '-qam', 'not pushed');
    const manager = new WorkspaceManager(data);
    const { path } = await manager.create({ source: repo, name: 'Task' });
    expect((await start(path))!.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
    await manager.close();
  });
});
