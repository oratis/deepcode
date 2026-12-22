import { execFile } from 'node:child_process';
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
  options: { input?: string; signal?: AbortSignal } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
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
        env: { ...gitSpawnEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
        maxBuffer: 64 * 1024 * 1024,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else
          reject(
            new WorkspaceError((stderr.trim() || error.message).slice(0, 600), { cause: error }),
          );
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input);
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
