import { execFile } from 'node:child_process';
import { access, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { gitSpawnEnv } from '@deepcode/core';

import { collectWorkspaceDiff } from './workspace-diff.js';

const exec = promisify(execFile);

// `git init` inherits GIT_DIR. Run the suite from a git hook — which is exactly
// what the pre-commit gate does — and this fixture re-initialises the developer's
// own repository as bare and writes the test identity into its config. The code
// under test scrubs the environment; this fixture must too.
const GIT = { env: gitSpawnEnv() };

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function repository(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'deepcode-workspace-diff-'));
  await exec('git', ['init', '-q'], { cwd: root, ...GIT });
  await exec('git', ['config', 'user.email', 'deepcode@example.invalid'], { cwd: root, ...GIT });
  await exec('git', ['config', 'user.name', 'DeepCode Test'], { cwd: root, ...GIT });
  await writeFile(join(root, 'modify me.txt'), 'one\ntwo\nthree\n');
  await writeFile(join(root, 'delete.ts'), 'delete me\n');
  await writeFile(join(root, 'rename-old.ts'), 'rename me\n');
  await exec('git', ['add', '.'], { cwd: root, ...GIT });
  await exec('git', ['commit', '-qm', 'initial'], { cwd: root, ...GIT });
  return root;
}

describe('collectWorkspaceDiff', () => {
  it('returns structured tracked and untracked hunks without shell parsing', async () => {
    const cwd = await repository();
    await writeFile(join(cwd, 'modify me.txt'), 'one\nchanged\nthree\n');
    await rm(join(cwd, 'delete.ts'));
    await mkdir(join(cwd, 'new dir'));
    await writeFile(join(cwd, 'new dir', 'new.ts'), 'export const value = 1;\n');
    await exec('git', ['mv', 'rename-old.ts', 'renamed.ts'], { cwd, ...GIT });

    const diff = await collectWorkspaceDiff(cwd);
    expect(diff).toMatchObject({ repository: true, base: 'HEAD', truncated: false });
    expect(diff.files.map((file) => [file.path, file.status])).toEqual([
      ['delete.ts', 'deleted'],
      ['modify me.txt', 'modified'],
      ['new dir/new.ts', 'added'],
      ['renamed.ts', 'renamed'],
    ]);
    expect(diff.files.find((file) => file.path === 'renamed.ts')?.previousPath).toBe(
      'rename-old.ts',
    );
    expect(diff.files.find((file) => file.path === 'modify me.txt')).toMatchObject({
      additions: 1,
      deletions: 1,
      binary: false,
      hunks: [
        expect.objectContaining({
          lines: expect.arrayContaining([
            { kind: 'deletion', oldLine: 2, text: 'two' },
            { kind: 'addition', newLine: 2, text: 'changed' },
          ]),
        }),
      ],
    });
  });

  it('does not read untracked symlinks or binary contents', async () => {
    const cwd = await repository();
    await writeFile(join(cwd, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    await import('node:fs/promises').then(({ symlink }) =>
      symlink('/etc/passwd', join(cwd, 'outside-link')),
    );

    const diff = await collectWorkspaceDiff(cwd);
    expect(diff.files.find((file) => file.path === 'binary.bin')).toMatchObject({ binary: true });
    expect(diff.files.find((file) => file.path === 'outside-link')).toMatchObject({
      binary: true,
      hunks: [],
    });
  });

  it('compares with the point where the work left the default branch', async () => {
    const cwd = await repository();
    const git = (...args: string[]) => exec('git', args, { cwd, ...GIT });
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git('config', 'remote.origin.url', 'git@github.com:octo/app.git');
    await git('checkout', '-qb', 'task');
    await writeFile(join(cwd, 'modify me.txt'), 'one\ncommitted\nthree\n');
    await git('mv', 'rename-old.ts', 'renamed.ts');
    await git('commit', '-qam', 'work');
    await writeFile(join(cwd, 'new.ts'), 'not committed\n');

    const all = await collectWorkspaceDiff(cwd, { base: 'start' });
    expect(all.base).toBe('start');
    expect(all.files.map(({ path, status }) => [path, status])).toEqual([
      ['modify me.txt', 'modified'],
      ['new.ts', 'added'],
      ['renamed.ts', 'renamed'],
    ]);
    // What a commit could add is only what has no commit yet, and names its version.
    expect(all.uncommitted).toEqual([
      { path: 'new.ts', status: 'added', version: expect.stringMatching(/^[0-9a-f]{20}$/) },
    ]);
    expect((await collectWorkspaceDiff(cwd)).files.map(({ path }) => path)).toEqual(['new.ts']);
    await git('config', '--unset', 'remote.origin.url');
    expect((await collectWorkspaceDiff(cwd, { base: 'start' })).base).toBe('HEAD');
  });

  it('names files from the top of the repository, also for a folder inside it', async () => {
    const cwd = await repository();
    await mkdir(join(cwd, 'inner'));
    await writeFile(join(cwd, 'inner/new.ts'), 'new\n');
    await writeFile(join(cwd, 'modify me.txt'), 'changed\n');
    await exec('git', ['config', 'diff.relative', 'true'], { cwd, ...GIT });
    const diff = await collectWorkspaceDiff(join(cwd, 'inner'));
    expect(diff.root).toBe(await realpath(cwd));
    expect(diff.files.map(({ path, additions }) => [path, additions])).toEqual([
      ['inner/new.ts', 1],
      ['modify me.txt', 1],
    ]);
    expect(diff.files.every(({ hunks }) => hunks.length === 1)).toBe(true);
  });

  it('reads lines that look like the head of a diff, and colors nobody asked for', async () => {
    const cwd = await repository();
    const git = (...args: string[]) => exec('git', args, { cwd, ...GIT });
    await writeFile(join(cwd, 'q.sql'), '-- a/one\n\nkeep\n');
    await git('add', '-A');
    await git('commit', '-qm', 'sql');
    await git('config', 'color.ui', 'always');
    await git('config', 'diff.noprefix', 'true');
    await git('config', 'diff.suppressBlankEmpty', 'true');
    await writeFile(join(cwd, 'q.sql'), '++ b/two\n\nkeep\n');
    const [file] = (await collectWorkspaceDiff(cwd)).files;
    expect(file!.hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: 'deletion', oldLine: 1, text: '-- a/one' },
          { kind: 'addition', newLine: 1, text: '++ b/two' },
          { kind: 'context', oldLine: 2, newLine: 2, text: '' },
          { kind: 'context', oldLine: 3, newLine: 3, text: 'keep' },
        ],
      },
    ]);
  });

  it('lists what is too much to show, and shows it when asked for by name', async () => {
    const cwd = await repository();
    const line = `${'x'.repeat(99)}\n`;
    for (const name of ['1', '2', '3', '4']) await writeFile(join(cwd, name), line.repeat(1_000));
    await writeFile(join(cwd, '5 empty'), '');
    await writeFile(join(cwd, '6 huge'), line.repeat(5_000));
    const diff = await collectWorkspaceDiff(cwd);
    expect(diff.truncated).toBe(true);
    expect(diff.files.map(({ truncated }) => truncated)).toEqual([
      ...[false, false, true, true],
      ...[false, true],
    ]);
    const { files } = await collectWorkspaceDiff(cwd, { paths: ['4', 'no such file', '../x'] });
    expect(files).toMatchObject([{ path: '4', truncated: false, additions: 1_000 }]);
  });

  it('runs nothing that a repository made by a command configures', async () => {
    const cwd = await repository();
    const trace = join(cwd, 'ran');
    const program = `touch '${trace}'; cat`;
    for (const key of [
      'core.fsmonitor',
      'filter.x.clean',
      'filter.x.process',
      'diff.external',
      'diff.x.command',
      'diff.x.textconv',
      'core.pager',
      'core.hooksPath',
    ])
      await exec('git', ['config', key, program], { cwd, ...GIT });
    await writeFile(join(cwd, '.gitattributes'), '* filter=x diff=x\n');
    await writeFile(join(cwd, 'modify me.txt'), 'changed\n');
    const diff = await collectWorkspaceDiff(cwd, { base: 'start' });
    expect(diff.files.map(({ path }) => path)).toEqual(['.gitattributes', 'modify me.txt']);
    await expect(access(trace)).rejects.toThrow();
  });

  it('returns an empty non-repository result outside git', async () => {
    root = await mkdtemp(join(tmpdir(), 'deepcode-no-git-'));
    await expect(collectWorkspaceDiff(root)).resolves.toEqual({
      repository: false,
      base: null,
      files: [],
      truncated: false,
    });
  });
});
