import { spawn } from 'node:child_process';
import process from 'node:process';
import { gitSpawnEnv } from '../util/git-env.js';
import { WorkspaceError } from './types.js';

/**
 * Run git in `cwd` without running anything the repository supplies.
 *
 * Repository hooks are off: `git worktree add` would otherwise run
 * `post-checkout`, a script nobody approved, before the user sees the
 * workspace. Untracked files are always counted: with
 * `status.showUntrackedFiles=no` in a user's config, `git worktree remove`
 * considers a worktree full of new files clean and deletes them.
 */
export function git(
  cwd: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<string> {
  const { signal } = options;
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
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    const finish = (failure?: string, cause?: Error) => {
      signal?.removeEventListener('abort', cancel);
      if (failure === undefined) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new WorkspaceError(failure.slice(0, 600), { cause }));
    };
    child.on('error', (error) => finish(error.message, error));
    // Not `exit`: this one also waits for the child process that holds the pipes.
    child.on('close', (code) => {
      if (code === 0) finish();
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
