// Worktree subsystem — git worktree creation + tear-down for isolated agent runs.
// Spec: docs/DEVELOPMENT_PLAN.md §3.15 (M8)
//
// Why: background tasks and risky refactors run in a temporary git worktree so
// they can't corrupt the user's main checkout. EnterWorktree() creates one;
// ExitWorktree() removes it. Supports baseRef, symlinkDirectories,
// sparsePaths from settings.worktree.

import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import type { WorktreeConfig } from '../config/types.js';
import { gitSpawnEnv } from '../util/git-env.js';
import { registeredWorktrees, worktreeGitDirectory } from '../workspaces/git.js';
import { refuseUnsaved } from '../workspaces/unsaved.js';

export interface WorktreeHandle {
  /** Absolute path to the worktree dir. */
  path: string;
  /** The branch name (created in the source repo). */
  branch: string;
  /** Source repo path. */
  source: string;
  /** Untracked symlinks created by DeepCode and safe to unlink on removal. */
  managedSymlinks?: string[];
}

export interface CreateWorktreeOpts {
  /** Source repo root (must contain .git). */
  source: string;
  /** Optional branch name; defaults to `dc/<random>`. */
  branch?: string;
  /** Optional dir to create the worktree under; defaults to system tmp. */
  parentDir?: string;
  /** WorktreeConfig from settings. */
  config?: WorktreeConfig;
}

/**
 * Create a git worktree branched from `baseRef` (HEAD by default). Honors
 * `symlinkDirectories` (e.g. node_modules) and `sparsePaths` (sparse-checkout
 * narrowed to these paths only).
 */
export async function createWorktree(opts: CreateWorktreeOpts): Promise<WorktreeHandle> {
  const source = opts.source;
  await assertGitRepo(source);
  const parent = opts.parentDir ?? tmpdir();
  const branch =
    opts.branch ?? `dc/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const path = join(parent, `dc-wt-${basename(source)}-${branch.replace(/[/]/g, '_')}`);
  const baseRef = opts.config?.baseRef ?? 'HEAD';

  await registeredWorktrees(source); // Throws rather than let Git wait forever.
  // git worktree add -b <branch> <path> <baseRef>
  runGit(source, ['worktree', 'add', '-b', branch, path, baseRef]);

  // Sparse checkout: limit to listed paths
  if (opts.config?.sparsePaths && opts.config.sparsePaths.length > 0) {
    runGit(path, ['sparse-checkout', 'init', '--cone']);
    runGit(path, ['sparse-checkout', 'set', ...opts.config.sparsePaths]);
  }

  // Symlinks: e.g. node_modules → source/node_modules
  const managedSymlinks: string[] = [];
  for (const dir of opts.config?.symlinkDirectories ?? []) {
    const src = join(source, dir);
    const dst = join(path, dir);
    try {
      await fs.access(src);
    } catch {
      continue; // skip if source doesn't have the dir
    }
    try {
      await fs.rm(dst, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    await fs.symlink(src, dst, 'dir');
    managedSymlinks.push(dst);
  }

  return { path, branch, source, managedSymlinks };
}

/**
 * Remove a clean worktree while retaining its branch for recovery or review.
 * Idempotent: silently no-ops if path is already gone.
 * Dirty or untracked worktrees are rejected by Git and left intact.
 */
export async function removeWorktree(handle: WorktreeHandle): Promise<void> {
  try {
    // Git would follow a link, and delete the folder it leads to.
    if ((await fs.lstat(handle.path)).isSymbolicLink())
      throw new Error(`${handle.path} is a link now. Put the worktree's folder back there first.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const path = await fs.realpath(handle.path);
  const dir = await worktreeGitDirectory(handle.source, path);
  if (!dir) throw new Error(`${path} is not a worktree of ${handle.source}, so it is left alone.`);
  assertCommitIsKept(handle);
  // These are the only untracked paths DeepCode itself creates. Remove them
  // only if they are still symlinks; a user-replaced directory/file is data and
  // must make the subsequent clean-worktree check fail.
  for (const link of handle.managedSymlinks ?? []) {
    try {
      if ((await fs.lstat(link)).isSymbolicLink()) await fs.unlink(link);
    } catch {
      // Missing or unreadable managed link: let Git perform the final check.
    }
  }
  // Git itself would not mention edits that `git status` hides, or changes put
  // aside by an unfinished rebase.
  await refuseUnsaved(dir, path);
  // Git asks `git status` whether the worktree is clean, and that obeys the
  // user's config: with `status.showUntrackedFiles=no` it would call a worktree
  // full of new files clean, and delete them.
  runGit(handle.source, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', handle.path]);
}

/** With a detached HEAD, only the worktree's own reflog may know its commit. */
function assertCommitIsKept({ path }: WorktreeHandle): void {
  if (gitAnswer(path, ['symbolic-ref', '-q', 'HEAD'])) return;
  const commit = gitAnswer(path, ['rev-parse', '-q', '--verify', 'HEAD']);
  const kept = ['refs/heads', 'refs/remotes', 'refs/tags'];
  if (commit && !gitAnswer(path, ['for-each-ref', '--count=1', '--contains', commit, ...kept]))
    throw new Error(
      `Commit ${commit.slice(0, 12)} is not on any branch. Create a branch for it first.`,
    );
}

function gitAnswer(cwd: string, args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitSpawnEnv() });
  return r.status === 0 ? r.stdout.trim() : '';
}

function runGit(cwd: string, args: string[]): void {
  // gitSpawnEnv() strips GIT_* vars the parent may have set (e.g. when running
  // inside a `git commit` hook); otherwise they hijack cwd resolution and we
  // operate on the wrong repo's index. See git-env.ts.
  const r = spawnSync('git', ['-C', cwd, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: gitSpawnEnv(),
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  }
}

async function assertGitRepo(path: string): Promise<void> {
  try {
    await fs.access(join(path, '.git'));
  } catch {
    throw new Error(`${path} is not a git repository (no .git dir).`);
  }
}
