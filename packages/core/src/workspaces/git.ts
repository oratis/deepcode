import { spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { gitSpawnEnv } from '../util/git-env.js';
import { readPlainFile } from '../util/plain-file.js';
import { WorkspaceError } from './types.js';

export interface GitOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Stop after this many bytes of output, and resolve to those. */
  limit?: number;
}

/**
 * Run git in `cwd` without running anything the repository supplies.
 *
 * Repository hooks are off: `git worktree add` would otherwise run
 * `post-checkout`, a script nobody approved, before the user sees the
 * workspace. So is the maintenance Git starts after a commit, which can run
 * `gc.recentObjectsHook` and go on in the background. Untracked files are always counted: with
 * `status.showUntrackedFiles=no` in a user's config, `git worktree remove`
 * considers a worktree full of new files clean and deletes them.
 */
export async function git(cwd: string, args: string[], options?: GitOptions): Promise<string> {
  return (await gitBytes(cwd, args, options)).toString('utf8');
}

/** `git` for output that is not text. */
export function gitBytes(cwd: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
  const { signal, limit = Infinity } = options;
  // Git checks files out in a child process, so cancelling has to reach both.
  const group = signal !== undefined && process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new WorkspaceError('Cancelled'));
    const child = spawn(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'maintenance.auto=false',
        '-c',
        'status.showUntrackedFiles=all',
        ...args,
      ],
      {
        cwd,
        env: {
          ...gitSpawnEnv(),
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
          ...options.env,
        },
        detached: group,
      },
    );
    const cancel = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch {
        // Already gone.
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (size >= limit) return;
      size += chunk.length;
      out.push(chunk);
      if (size >= limit) cancel();
    });
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    const finish = (failure?: string, cause?: Error) => {
      signal?.removeEventListener('abort', cancel);
      if (failure === undefined) resolve(Buffer.concat(out).subarray(0, Math.min(size, limit)));
      else reject(new WorkspaceError(failure.slice(0, 600), { cause }));
    };
    child.on('error', (error) => finish(error.message, error));
    // Not `exit`: this one also waits for the child process that holds the pipes.
    child.on('close', (code) => {
      if (code === 0 || size >= limit) finish();
      else if (signal?.aborted) finish('Cancelled');
      else finish(Buffer.concat(err).toString('utf8').trim() || `git exited with code ${code}`);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}

/** `git` for questions whose non-zero exit means "no". */
export async function gitOr(fallback: string, cwd: string, args: string[]): Promise<string> {
  try {
    return (await git(cwd, args)).trim();
  } catch {
    return fallback;
  }
}

/**
 * A worktree's own git directory, found through the repository. The `.git`
 * file in the worktree is not asked: a sandboxed command may have been able to
 * write it, and could name a repository whose configuration runs programs.
 */
export async function worktreeGitDirectory(
  source: string,
  worktree: string,
): Promise<string | undefined> {
  const listed = await registeredWorktrees(source);
  // On macOS, Git records accented letters composed, whatever the disk says.
  const composed = worktree.normalize('NFC');
  const exact = listed.find(({ path }) => path.normalize('NFC') === composed);
  if (exact) return exact.dir;
  // The same folder can be spelled differently, for example in other letter case.
  const wanted = await stat(worktree).catch(() => undefined);
  if (!wanted) return undefined;
  for (const { dir, path } of listed) {
    const found = await stat(path).catch(() => undefined);
    if (found?.ino === wanted.ino && found.dev === wanted.dev) return dir;
  }
  return undefined;
}

/**
 * The worktrees Git knows. Throws if a command has registered one that would
 * make Git wait forever: it reads these files of each to add or remove any.
 */
export async function registeredWorktrees(
  source: string,
): Promise<Array<{ dir: string; path: string }>> {
  const common = await git(source, ['rev-parse', '--git-common-dir']);
  const worktrees = join(resolve(source, common.replace(/\n$/, '')), 'worktrees');
  const listed: Array<{ dir: string; path: string }> = [];
  for (const name of await readdir(worktrees).catch(() => [])) {
    const dir = join(worktrees, name);
    for (const file of ['gitdir', 'commondir', 'HEAD'].map((entry) => join(dir, entry))) {
      const stats = await stat(file).catch(() => undefined);
      if (stats && !stats.isFile() && !stats.isDirectory())
        throw new WorkspaceError(
          `${file} is not a regular file, and Git would wait for it forever. Delete ${dir}, then try again.`,
        );
    }
    const entry = readPlainFile(join(dir, 'gitdir'));
    if (entry) listed.push({ dir, path: dirname(resolve(dir, entry.trimEnd())) });
  }
  return listed;
}
