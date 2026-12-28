// What `git worktree remove` would delete without a word: work that `git status`
// does not show, or shows only by running programs a command planted.

import { copyFile, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, gitOr } from './git.js';
import { WorkspaceError } from './types.js';

export const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

/**
 * Modified and untracked files, and submodules with anything in their folder. `hidden` are
 * the files `git status` would keep quiet about. `dir` is the worktree's git
 * directory. Throws rather than report a guess.
 *
 * Submodules are named but not looked into: Git would read their configuration,
 * and a command can add a repository of its own to the index.
 */
export async function unsavedFiles(
  dir: string,
  path: string,
): Promise<{ files: string[]; hidden: string[]; submodules: string[] }> {
  const at = [`--git-dir=${dir}`, `--work-tree=${path}`];
  const hidden: string[] = [];
  const submodules: string[] = [];
  for (const line of (await git(path, [...at, 'ls-files', '-v', '-s', '-z'])).split('\0')) {
    const [, tag, mode, name] = /^(.) (\d+) [^\t]*\t(.*)$/s.exec(line) ?? [];
    if (!name) continue;
    if (mode === '160000') {
      if ((await readdir(join(path, name)).catch(() => [])).length) submodules.push(name);
    } else if (/[a-zS]/.test(tag!) && (await exists(join(path, name)))) hidden.push(name);
  }

  const status = [
    ...[...at, 'status', '--porcelain', '-z', '--no-renames'],
    ...['--untracked-files=all', '--ignore-submodules=all'],
  ];
  const list = (output: string) =>
    output.split('\0').flatMap((line) => (line ? [line.slice(3)] : []));
  if (!hidden.length) return { files: list(await git(path, status)), hidden, submodules };

  // Edits to files marked skip-worktree or assume-unchanged only show without the
  // mark, so ask about a copy of the index.
  const temporary = await mkdtemp(join(tmpdir(), 'deepcode-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(temporary, 'index') };
    await copyFile(join(dir, 'index'), env.GIT_INDEX_FILE);
    for (const mark of ['--no-skip-worktree', '--no-assume-unchanged'])
      await git(path, [...at, 'update-index', mark, '-z', '--stdin'], {
        env,
        input: hidden.join('\0'),
      });
    return { files: list(await git(path, status, { env })), hidden, submodules };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export const UNFINISHED = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['sequencer', 'cherry-pick or revert'],
  ['BISECT_LOG', 'bisect'],
] as const;

/** Throw if the worktree at `path` holds anything that exists nowhere else. */
export async function refuseUnsaved(dir: string, path: string): Promise<void> {
  // Its state, including changes put aside by --autostash, is in `dir`.
  for (const [name, what] of UNFINISHED)
    if (await exists(join(dir, name)))
      throw new WorkspaceError(
        `A ${what} is unfinished in ${path}. Finish or abort it, then try again.`,
      );
  const { files, hidden, submodules } = await unsavedFiles(dir, path);
  if (files.length) {
    const quiet = files.filter((file) => hidden.includes(file));
    throw new WorkspaceError(
      `${files.length} uncommitted or untracked file(s) in ${path}: ${names(files)}. Commit or remove them, then try again.${
        quiet.length
          ? ` \`git status\` does not show changes to files marked skip-worktree or assume-unchanged: ${names(quiet)}.`
          : ''
      }`,
    );
  }
  const modules = await submoduleRepositories(dir);
  if (submodules.length || modules)
    throw new WorkspaceError(
      `${path} contains submodules or other repositories${submodules.length ? `: ${names(submodules)}` : ''}. DeepCode does not look for unsaved work in them. ${saveFirst([path, modules])}`,
    );
}

/** Throw if the git directory `dir` holds work although the folder at `path` is gone. */
export async function refuseLost(
  dir: string,
  { path, source }: { path: string; source: string },
): Promise<void> {
  const modules = await submoduleRepositories(dir);
  if (modules)
    throw new WorkspaceError(
      `${path} is gone, but its submodules' repositories are still there. ${saveFirst([modules])}`,
    );
  for (const name of ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH'])
    if (await exists(join(dir, name)))
      throw new WorkspaceError(
        `Changes that Git put aside for a rebase or merge in ${path} are only recorded in ${join(dir, name)}. To keep them, run \`git stash store\` with the commit named there. Then delete that file and try again.`,
      );
  const staged = await stagedFiles(dir, source);
  if (staged.length)
    throw new WorkspaceError(
      `${path} is gone, but changes that were staged there and not committed are still in ${join(dir, 'index')}: ${names(staged)}. Commit them with \`git --git-dir="${dir}" commit\`, or delete that file to give them up. Then try again.`,
    );
}

/** Files that were staged but not committed: only the index still names them. */
async function stagedFiles(dir: string, source: string): Promise<string[]> {
  if (!(await exists(join(dir, 'index')))) return [];
  const at = `--git-dir=${dir}`;
  // On a branch without commits, everything in the index is new.
  const base =
    (await gitOr('', source, [at, 'rev-parse', '--verify', '--quiet', 'HEAD'])) ||
    (await git(source, [at, 'hash-object', '-t', 'tree', '--stdin'])).trim();
  const args = ['diff-index', '--cached', '--name-only', '-z', '--ignore-submodules=all'];
  // Files marked with `git add -N` have no content in the index.
  const found = await git(source, [at, ...args, '--ita-invisible-in-index', base, '--']);
  return found.split('\0').filter(Boolean);
}

/** Where a worktree's submodules keep their commits: not in its folder. */
async function submoduleRepositories(dir: string): Promise<string | undefined> {
  const modules = join(dir, 'modules');
  const found = await readdir(modules).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return found.length ? modules : undefined;
}

function saveFirst(folders: Array<string | undefined>): string {
  return `Push the commits and copy the files you need, delete ${folders.filter(Boolean).join(' and ')}, then try again.`;
}

function names(paths: string[]): string {
  const shown = paths.slice(0, 3).map((path) => path.replace(/\p{C}/gu, '?').slice(0, 100));
  return shown.join(', ') + (paths.length > 3 ? ' and more' : '');
}
