// What `git worktree remove` would delete without a word: work that `git status`
// does not show, or shows only by running programs a command planted.

import { copyFile, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git } from './git.js';
import { WorkspaceError } from './types.js';

const exists = (path: string): Promise<boolean> =>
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

const UNFINISHED = [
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
        `A ${what} is unfinished in ${path}. Finish or abort it, then archive.`,
      );
  const { files, hidden, submodules } = await unsavedFiles(dir, path);
  if (files.length) {
    const quiet = files.filter((file) => hidden.includes(file));
    throw new WorkspaceError(
      `${files.length} uncommitted or untracked file(s) in ${path}: ${names(files)}. Commit or remove them, then archive.${
        quiet.length
          ? ` \`git status\` does not show changes to files marked skip-worktree or assume-unchanged: ${names(quiet)}.`
          : ''
      }`,
    );
  }
  if (submodules.length)
    throw new WorkspaceError(
      `${path} contains submodules or other repositories: ${names(submodules)}. DeepCode does not look for unsaved work in them. Save what you need, delete ${path}, then archive.`,
    );
}

function names(paths: string[]): string {
  const shown = paths.slice(0, 3).map((path) => path.replace(/\p{C}/gu, '?').slice(0, 100));
  return shown.join(', ') + (paths.length > 3 ? ' and more' : '');
}
