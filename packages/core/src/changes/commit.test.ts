import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceManager } from '../workspaces/index.js';
import { fixture, git, type Fixture } from './fixture.test-util.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let at: Fixture;
beforeEach(async () => {
  at = await fixture();
});
afterEach(() => at.remove());

describe('commit', () => {
  it('commits the chosen files as they were seen, and nothing else that is staged', async () => {
    const { repo, changes, seen } = at;
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    await writeFile(join(repo, 'b.txt'), 'staged by the user\n');
    git(repo, 'add', 'b.txt');
    await writeFile(join(repo, 'new file.txt'), 'new\n');
    const { commit, warning } = await changes.commit(
      repo,
      await seen(repo, 'Two of them\n\n# not a comment\n', ['a.txt', 'new file.txt']),
    );
    expect(warning).toBeUndefined();
    expect(git(repo, 'rev-parse', 'main')).toBe(commit);
    expect(git(repo, 'log', '-1', '--format=%B')).toBe('Two of them\n\n# not a comment');
    expect(git(repo, 'show', '--format=', '--name-status', 'HEAD')).toBe(
      'M\ta.txt\nA\tnew file.txt',
    );
    expect(git(repo, 'status', '--porcelain')).toBe('M  b.txt');
  });

  it('handles deleted, renamed, ignored and oddly named files', async () => {
    const { repo, changes, seen } = at;
    await rm(join(repo, 'b.txt'));
    git(repo, 'mv', 'a.txt', 'renamed.txt');
    await writeFile(join(repo, '.gitignore'), 'ignored\n');
    await writeFile(join(repo, 'ignored'), 'staged anyway\n');
    git(repo, 'add', '-f', 'ignored');
    const odd = [':(top)*', '-A', '--force', '$(touch pwned)', '*', 'line\nbreak', '"quoted"', 'ü'];
    for (const name of odd) await writeFile(join(repo, name), 'odd\n');
    await symlink('/etc/passwd', join(repo, 'link'));
    await changes.commit(repo, await seen(repo));
    expect(git(repo, 'status', '--porcelain')).toBe('');
    const names = git(repo, 'ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0');
    expect(names.filter(Boolean).sort()).toEqual(
      ['.gitignore', 'ignored', 'link', 'renamed.txt', ...odd].sort(),
    );
    expect(git(repo, 'cat-file', 'blob', 'HEAD:link')).toBe('/etc/passwd');
  });

  it('takes one oddly named file without its neighbours', async () => {
    const { repo, changes, seen } = at;
    for (const name of ['*', 'x.txt', 'y.txt']) await writeFile(join(repo, name), 'new\n');
    await changes.commit(repo, await seen(repo, 'Only the star', ['*']));
    expect(git(repo, 'show', '--format=', '--name-only', 'HEAD')).toBe('*');
  });

  it('makes the first commit of a repository', async () => {
    const { root, changes, seen } = at;
    const fresh = join(root, 'fresh');
    await mkdir(fresh);
    git(fresh, 'init', '-q');
    await writeFile(join(fresh, 'a'), 'a');
    await changes.commit(fresh, await seen(fresh, 'Start'));
    expect(git(fresh, 'log', '--format=%s')).toBe('Start');
    expect(git(fresh, 'status', '--porcelain')).toBe('');
  });

  it('refuses if a file, the branch or the last commit is no longer the one that was seen', async () => {
    const { repo, changes, seen } = at;
    await writeFile(join(repo, 'a.txt'), 'seen\n');
    const request = await seen(repo);
    // The same size and, for tools that only look at those, the same time.
    await writeFile(join(repo, 'a.txt'), 'evil\n');
    await expect(changes.commit(repo, request)).rejects.toThrow('a.txt has changed since');
    await rm(join(repo, 'a.txt'));
    await expect(changes.commit(repo, request)).rejects.toThrow('a.txt has changed since');
    await expect(
      changes.commit(repo, { ...(await seen(repo)), files: [{ path: '../x', version: 'gone' }] }),
    ).rejects.toThrow('../x has changed since');

    const other = await seen(repo);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'someone else');
    await expect(changes.commit(repo, other)).rejects.toThrow('The branch has moved');
    const elsewhere = await seen(repo);
    git(repo, 'checkout', '-qb', 'elsewhere');
    await expect(changes.commit(repo, elsewhere)).rejects.toThrow('The branch has moved');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('someone else');
  });

  it('notices a commit that somebody makes meanwhile, and leaves nothing behind', async () => {
    const { root, repo, data, changes, seen } = at;
    // Runs while DeepCode reads the files, since the user configured it.
    const filter = join(root, 'filter');
    await writeFile(
      filter,
      `#!/bin/sh
echo "$GIT_INDEX_FILE" >> '${root}/index'
unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE
git -C '${repo}' commit -q --allow-empty -m meanwhile
cat
`,
      { mode: 0o755 },
    );
    git(root, 'config', '--global', 'filter.mine.clean', filter);
    await writeFile(join(repo, '.git/info/attributes'), 'new.txt filter=mine\n');
    await writeFile(join(repo, 'new.txt'), 'new\n');
    await expect(changes.commit(repo, await seen(repo))).rejects.toThrow('The branch has moved');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('meanwhile');
    expect(git(repo, 'status', '--porcelain')).toBe('?? new.txt');
    // Where no sandboxed command can write, and gone again.
    expect(await readFile(join(root, 'index'), 'utf8')).toContain(`${data}/commit-`);
    expect((await readdir(data)).filter((name) => name.startsWith('commit-'))).toEqual([]);
  });

  it('makes one commit of two requests at the same time', async () => {
    const { repo, changes, seen } = at;
    await writeFile(join(repo, 'a.txt'), 'once\n');
    const request = await seen(repo);
    const results = await Promise.allSettled([
      changes.commit(repo, request),
      changes.commit(repo, request),
    ]);
    // Either may be first, but the second finds the branch moved.
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('2');
  });

  it('wants a message and at least one file', async () => {
    const { repo, changes, seen } = at;
    await writeFile(join(repo, 'a.txt'), 'x\n');
    await expect(changes.commit(repo, await seen(repo, ' \n '))).rejects.toThrow('commit message');
    await expect(changes.commit(repo, await seen(repo, 'x', []))).rejects.toThrow('one file');
  });

  it('commits in a workspace, and leaves the main checkout alone', async () => {
    const { repo, data, changes, seen } = at;
    const manager = new WorkspaceManager(data);
    const { path, branch } = await manager.create({ source: repo, name: 'Task' });
    await writeFile(join(path, 'task.txt'), 'task\n');
    await changes.commit(path, await seen(path, 'Task done'));
    expect(git(path, 'log', '-1', '--format=%s', branch)).toBe('Task done');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('first');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    await manager.close();
  });
});
