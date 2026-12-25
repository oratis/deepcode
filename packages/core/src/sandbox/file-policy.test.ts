// Write, Edit and NotebookEdit run in the host process, not in the OS sandbox,
// so they need the same Git boundary (git-guard.test.ts) checked by path.

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '../config/types.js';
import { fileWriteDenial } from './file-policy.js';

let root: string;
let main: string;
let linked: string;

async function put(path: string, content = ''): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-file-policy-')));
  main = join(root, 'main');
  linked = join(root, 'linked');
  const shared = join(main, '.git');
  await put(join(shared, 'HEAD'), 'ref: refs/heads/main\n');
  await put(join(shared, 'config'), '[core]\n');
  await put(join(shared, 'modules/libs/foo/config'), '[core]\n');
  // A command may have put this here to make `libs` look like the submodule.
  await put(join(shared, 'modules/libs/config'));
  await put(join(shared, 'worktrees/linked/gitdir'), `${linked}/.git\n`);
  await put(join(shared, 'worktrees/linked/commondir'), '../..\n');
  await put(join(linked, '.git'), `gitdir: ${shared}/worktrees/linked\n`);
  await symlink(shared, join(main, 'via'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const denial = (cwd: string, path: string, config?: SandboxConfig, tool = 'Write') =>
  fileWriteDenial(
    tool,
    { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: path },
    cwd,
    config,
    'workspace-write',
  );

describe('file tools and Git control files', () => {
  it.each([
    '.git/hooks/post-commit',
    '.git/config',
    '.git/config.worktree',
    '.git/commondir',
    '.git/worktrees/linked/commondir',
    '.git/worktrees/linked/gitdir',
    '.git/modules/libs/foo/config',
    '.git/modules/libs/foo/hooks/post-checkout',
    'src/../.git/config',
    'via/hooks/post-commit',
    // The same names to a case-insensitive volume, when nothing exists yet.
    '.git/HOOKS/post-commit',
    '.git/hoo\u212as/post-commit',
    '.git/con\ufb01g.worktree',
  ])('refuses %s', async (path) => {
    expect(await denial(main, path)).toMatch(/runs programs from it/);
  });

  it.each(['Edit', 'NotebookEdit'])('refuses %s too', async (tool) => {
    expect(await denial(main, '.git/config', undefined, tool)).toMatch(/runs programs from it/);
  });

  it('refuses the .git file of a linked worktree', async () => {
    expect(await denial(linked, '.git')).toMatch(/runs programs from it/);
  });

  it('refuses them in an additional writable directory, even one naming them', async () => {
    const config = { filesystem: { allowWrite: [main, join(main, '.git/hooks')] } };
    expect(await denial(linked, join(main, 'file'), config)).toBeUndefined();
    expect(await denial(linked, join(main, '.git/hooks/post-commit'), config)).toMatch(
      /runs programs from it/,
    );
  });

  it.each(['src/hooks/config', 'config', '.gitignore', '.github/hooks/x', '.git/info/exclude'])(
    'still allows %s',
    async (path) => {
      expect(await denial(main, path)).toBeUndefined();
    },
  );

  it('expands ~ in the same settings the sandbox does', async () => {
    vi.stubEnv('HOME', root);
    try {
      const filesystem = { allowWrite: ['~/other'], denyWrite: ['~/main/locked'] };
      expect(await denial(main, 'locked/file', { filesystem })).toContain('denyWrite');
      expect(await denial(main, 'free/file', { filesystem })).toBeUndefined();
      expect(await denial(main, join(root, 'other/file'), { filesystem })).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves danger-full-access alone', async () => {
    expect(await denial(main, '.git/config', { mode: 'danger-full-access' })).toBeUndefined();
  });
});
