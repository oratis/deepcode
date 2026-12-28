// The Git checkout a session works in, for the Git calls DeepCode makes itself.
// Decision: docs/adr/0007-review-and-delivery.md
//
// Those calls run outside the sandbox. A command can create a repository of its
// own, configuration included, and Git runs programs named there: filters even
// for `git status`. So what the repository itself configures is read first, and
// its programs are turned off, or the operation is refused.
//
// Nor may Git fetch what is missing. In a partial clone it does so by itself, from
// where the repository says, with a program the repository can name.

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { git, gitBytes, worktreeGitDirectory, type GitOptions } from '../workspaces/git.js';
import { containing } from '../workspaces/presence.js';
import { WorkspaceRegistry } from '../workspaces/registry.js';
import { WorkspaceError, type WorkspaceRow } from '../workspaces/types.js';

export interface ConfigEntry {
  /** Section and variable in lower case, as Git prints them. */
  key: string;
  value: string;
  /** Set by the repository, as opposed to the user or the system. */
  own: boolean;
  /** Set by DeepCode, for this one call. */
  ours: boolean;
}

export interface Checkout {
  /** The top folder. Every path in a result starts there. */
  root: string;
  workspace?: WorkspaceRow;
  config: ConfigEntry[];
  /** Filters the repository defines itself. They are off for every call. */
  filters: string[];
  run(args: string[], options?: GitOptions): Promise<string>;
  /** `run` for output that is not text. */
  bytes(args: string[], options?: GitOptions): Promise<Buffer>;
  /** `run` for questions whose non-zero exit means "no": then the answer is ''. */
  ask(args: string[]): Promise<string>;
}

/** What `git lfs install --local` writes, a program the user installed. */
const LFS = /^git-lfs (clean|smudge|filter-process)( --skip)?( -- %f)?$/;

/** The checkout `cwd` is in, or nothing if it is in none. */
export async function openCheckout(
  directory: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<Checkout | undefined> {
  const row = await containing(new WorkspaceRegistry(directory), cwd);
  const workspace = row?.state === 'archived' ? undefined : row;
  let root: string;
  let at: string[] = [];
  if (workspace) {
    root = workspace.path;
    const dir = await worktreeGitDirectory(workspace.source, root);
    if (!dir) return undefined;
    at = [`--git-dir=${dir}`, `--work-tree=${root}`];
  } else {
    try {
      root = (await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    } catch (error) {
      // Git explains what to do about this one; the others mean there is none.
      if ((error as Error).message.includes('dubious ownership')) throw error;
      return undefined;
    }
    if (!root) return undefined;
  }
  const config = parseConfig(
    await git(root, [...at, 'config', '--list', '--show-scope', '-z'], { signal }),
  );
  const filters = ownFilters(config);
  const off = filters.flatMap((name) => [
    ...['clean', 'smudge', 'process'].flatMap((part) => ['-c', `filter.${name}.${part}=`]),
    ...['-c', `filter.${name}.required=false`],
  ]);
  const bytes = (args: string[], options: GitOptions = {}) =>
    gitBytes(root, [...off, ...at, ...args], {
      signal,
      ...options,
      // Git before 2.45 only knows the second one.
      env: { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', ...options.env },
    }).catch((error: Error) => {
      if (!/lazy fetching disabled|transport '.*' not allowed/.test(error.message)) throw error;
      throw new WorkspaceError(
        'This is a partial clone: some older versions of files were never downloaded, and DeepCode does not fetch them on its own. Run `git diff origin/HEAD` in a terminal once, then try again.',
        { cause: error },
      );
    });
  const run = async (args: string[], options?: GitOptions) =>
    (await bytes(args, options)).toString('utf8');
  return {
    root,
    workspace,
    config,
    filters,
    run,
    bytes,
    ask: (args) =>
      run(args).then(
        (output) => output.trim(),
        () => '',
      ),
  };
}

/** Pairs of scope and `key\nvalue`, all of them ending in NUL. */
export function parseConfig(listed: string): ConfigEntry[] {
  const fields = listed.split('\0');
  const entries: ConfigEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [key = '', ...value] = fields[index + 1]!.split('\n');
    const scope = fields[index];
    entries.push({
      key,
      value: value.join('\n'),
      own: scope === 'local' || scope === 'worktree',
      ours: scope === 'command',
    });
  }
  return entries;
}

/** The value that counts, which is the last one. Not what DeepCode sets itself. */
export function configured(config: ConfigEntry[], key: string): string | undefined {
  return config.filter((entry) => entry.key === key && !entry.ours).at(-1)?.value;
}

function ownFilters(config: ConfigEntry[]): string[] {
  const own = config.filter((entry) => entry.own);
  // Git LFS runs programs that its own configuration names.
  const plainLfs = !own.some(({ key }) => key.startsWith('lfs.extension.'));
  const names = new Set<string>();
  for (const { key, value } of own) {
    const [, name] = /^filter\.(.+)\.(?:clean|smudge|process)$/s.exec(key) ?? [];
    if (!name || (plainLfs && name === 'lfs' && LFS.test(value))) continue;
    if (name.includes('='))
      throw new WorkspaceError(
        `This repository configures the filter "${name.slice(0, 80)}", which DeepCode can't turn off. Remove it from the repository's Git configuration, then try again.`,
      );
    names.add(name);
  }
  return [...names];
}

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted';

export interface UncommittedFile {
  path: string;
  /** Where a renamed file was in the last commit. */
  previousPath?: string;
  status: FileStatus;
  untracked: boolean;
  /**
   * Different once the file is. A commit names it, so that it holds what the user
   * saw. Absent for other repositories, which are not looked into.
   */
  version?: string;
}

/** Everything a commit could add, in the order of its paths. */
export async function uncommittedFiles({ root, run }: Checkout): Promise<UncommittedFile[]> {
  const raw = await run([
    ...['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    // Git would read the configuration of a submodule to look inside it.
    '--ignore-submodules=dirty',
  ]);
  const files = new Map<string, UncommittedFile>();
  const fields = raw.split('\0');
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const path = field.slice(3);
    const previousPath = /[RC]/.test(code) ? fields[++index] : undefined;
    // Staged, then deleted: the last commit never had it.
    if (code === 'AD') continue;
    if (code[1] === 'D' && previousPath) {
      files.set(previousPath, { path: previousPath, status: 'deleted', untracked: false });
      continue;
    }
    // Taken out of the index but still there: Git names it twice.
    const both = code === '??' && files.has(path);
    files.set(path, {
      path,
      ...(previousPath && { previousPath }),
      status: both ? 'modified' : statusOf(code),
      untracked: code === '??' && !both,
    });
  }
  const listed = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  return Promise.all(
    listed.map(async (file) => ({ ...file, version: await versionOf(join(root, file.path)) })),
  );
}

function statusOf(code: string): FileStatus {
  if (code.includes('U') || code === 'AA' || code === 'DD') return 'conflicted';
  if (code === '??' || code.includes('A') || code.includes('C')) return 'added';
  if (code.includes('R')) return 'renamed';
  return code.includes('D') ? 'deleted' : 'modified';
}

/** Changes with every write; the time of the last change can't be set back. */
export async function versionOf(path: string): Promise<string | undefined> {
  try {
    const { mode, size, mtimeNs, ctimeNs, ino } = await lstat(path, { bigint: true });
    if ((mode & 0o170000n) === 0o040000n) return undefined;
    return createHash('sha256')
      .update([mode, size, mtimeNs, ctimeNs, ino].join())
      .digest('hex')
      .slice(0, 20);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : undefined;
  }
}

/** The remote a branch belongs to: what the user configured, else `origin`, else any. */
export function remoteNames(config: ConfigEntry[], branch = ''): string[] {
  const names = new Set<string>();
  for (const { key } of config) {
    // A remote that Git's configuration doesn't define can be a command's work:
    // Git also reads `.git/remotes`, which no sandbox protects.
    const [, name] = /^remote\.(.+)\.url$/s.exec(key) ?? [];
    if (name && !name.startsWith('-')) names.add(name);
  }
  const preferred = [
    configured(config, `branch.${branch}.pushremote`),
    configured(config, 'remote.pushdefault'),
    configured(config, `branch.${branch}.remote`),
    'origin',
  ].filter((name): name is string => name !== undefined && names.has(name));
  return [...new Set([...preferred, ...names])];
}

/** `origin/main`: the default branch of a remote, as last fetched. */
export async function defaultBranchOf({ ask }: Checkout, remote: string): Promise<string> {
  const refs = `refs/remotes/${remote}`;
  const head = await ask(['symbolic-ref', '--quiet', `${refs}/HEAD`]);
  if (head.startsWith(`${refs}/`)) return head.slice('refs/remotes/'.length);
  // A repository made with `git init` has no such pointer.
  for (const name of ['main', 'master'])
    if (await ask(['rev-parse', '--verify', '--quiet', `${refs}/${name}`]))
      return `${remote}/${name}`;
  return '';
}

export interface StartingPoint {
  commit: string;
  /** The branch the work left, if it is known by name. */
  ref?: string;
}

/**
 * Where the work on this branch began: for a workspace the commit it was made
 * from, elsewhere the point where it left the remote's default branch. Merging
 * or rebasing onto a newer version of that branch moves the point along, or its
 * changes would look like part of the work.
 */
export async function startingPoint(checkout: Checkout): Promise<StartingPoint | undefined> {
  const { ask, config, workspace } = checkout;
  const shared = async (ref: string) =>
    ref && !ref.startsWith('-')
      ? ask(['merge-base', '--', 'HEAD', ref]).then((commit) => commit.split('\n')[0]!)
      : '';
  const [remote] = remoteNames(config);
  const upstream = remote ? await defaultBranchOf(checkout, remote) : '';
  if (!workspace) {
    const commit = await shared(upstream);
    return commit ? { commit, ref: upstream } : undefined;
  }
  const from = workspace.baseRef === 'HEAD' ? '' : workspace.baseRef;
  let commit = (await shared(workspace.baseCommit)) || workspace.baseCommit;
  if (!(await ask(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]))) return undefined;
  let ref = from;
  for (const candidate of [from, upstream]) {
    const later = await shared(candidate);
    if (!later || later === commit) continue;
    if ((await ask(['merge-base', '--', commit, later])) !== commit) continue;
    commit = later;
    ref = candidate;
  }
  return { commit, ...(ref && { ref }) };
}
