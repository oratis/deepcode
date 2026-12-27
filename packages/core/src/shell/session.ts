// A shell that survives between tool calls.
//
// Spec: docs/DSH_ADOPTION_PLAN.md §1.4
//
// Every `Bash` call is a fresh process, so `cd`, `export`, and
// `source venv/bin/activate` are all forgotten the moment they return. The
// model's workaround is to re-paste the whole prefix into every command, which
// is long, easy to get wrong, and still cannot hold a background server.
//
// This is NOT a PTY. dsh uses one; a PTY means `node-pty`, a native dependency
// needing a build for every platform the desktop ships to — a real release risk
// for a benefit (full-screen programs like vim and top) that is a small part of
// what makes a persistent shell useful. Instead the shell runs over ordinary
// pipes and command completion is detected with a sentinel line. Interactive
// full-screen programs do not work here, and the tool description says so.
//
// Two consequences of the pipe design, both deliberate:
//
//   * Each command runs with stdin from /dev/null. Otherwise a command that
//     reads stdin (`cat`, an interactive prompt) would swallow the sentinel
//     that follows it and the session would hang until its deadline.
//   * stderr is merged into stdout at the shell, so the two interleave in the
//     order they were actually written, the way a terminal shows them.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { wrapBashCommand } from '../sandbox/index.js';

/** Result of one command run in a persistent shell. */
export interface ShellRunResult {
  /** Everything the command wrote, stdout and stderr interleaved. */
  output: string;
  /** Exit status, or null when the command did not finish. */
  exitCode: number | null;
  /** True when the deadline elapsed before the command finished. */
  timedOut: boolean;
  /**
   * True when the shell is gone: it could not be recovered, it exited, or the
   * call was cancelled. The caller must open a new one.
   */
  discarded: boolean;
}

export interface ShellSessionOptions {
  /** Directory the shell starts in. */
  cwd: string;
  /** Workspace the sandbox is built for, wherever the shell starts. Defaults to `cwd`. */
  workspace?: string;
  /** Sandbox configuration, applied once when the shell starts. */
  sandboxConfig?: SandboxConfig;
  /** Sandbox mode when the config names none. */
  sandboxDefaultMode?: SandboxMode;
  /** Environment for the shell process. Defaults to the parent's. */
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** How long to wait for the shell to recover after interrupting a command. */
const RECOVERY_GRACE_MS = 2_000;

/** How long a new shell may take to answer. */
const START_TIMEOUT_MS = 30_000;

/** How long the processes of a shell have to end by themselves. */
const CLOSE_GRACE_MS = 1_000;
/** The same after a cancelled call, which itself has to be over within two seconds. */
const CANCEL_GRACE_MS = 400;

/**
 * If DeepCode dies without closing the shell, nobody is left to stop what runs
 * in it, and a shell that waits for a command does not notice either. So a
 * process of its own waits for the end of a pipe that only DeepCode holds, and
 * then ends the group (`kill 0`). It is not a child of the shell, which would
 * show in `jobs`, `wait` and `$!`.
 */
const WATCH_PARENT =
  '( (read -r _ <&3; trap "" TERM; kill 0; sleep 1; kill -9 0) >/dev/null 2>&1 & ); exec 3<&-';

/** Bytes of output one command may accumulate before older output is dropped. */
const MAX_OUTPUT_CHARS = 2_000_000;

/**
 * A long-lived shell process, one command at a time.
 *
 * The shell keeps its working directory, environment, functions, and any
 * background jobs across calls, which is the entire point.
 */
export class PersistentShell {
  /** Random per session, so a command cannot forge it even by accident. */
  readonly #sentinel = `__DEEPCODE_${randomBytes(9).toString('hex')}__`;
  readonly #cwd: string;
  #child: ChildProcess | undefined;
  #buffer = '';
  #waiter: ((line: RegExpMatchArray) => void) | undefined;
  #busy = false;
  #closed = false;
  /** Set once closing has begun; done when nothing of the shell runs any more. */
  #closing: Promise<void> | undefined;
  #onClosed: (() => void) | undefined;

  private constructor(cwd: string) {
    this.#cwd = cwd;
  }

  /**
   * Start a shell.
   *
   * The sandbox wrapper is resolved once, here. A later change to sandbox
   * settings does not re-arm a shell that is already running — the tool
   * description states this, and it is why the policy is captured at open time
   * rather than read per command.
   *
   * @param opts Where to start and under what confinement.
   * @returns A ready session.
   * @throws When the shell can't start in that directory.
   */
  static async open(opts: ShellSessionOptions): Promise<PersistentShell> {
    const wanted = await stat(opts.cwd).catch(() => undefined);
    if (!wanted?.isDirectory()) throw new Error(`There is no directory ${opts.cwd}`);
    const session = new PersistentShell(opts.cwd);
    // `exec` replaces the wrapper shell so signals reach bash itself; `2>&1`
    // merges the streams at the shell, preserving their true order.
    // The Linux sandbox starts in the workspace, wherever it is started from.
    const quoted = `'${opts.cwd.replaceAll("'", `'\\''`)}'`;
    const wrapped = await wrapBashCommand({
      userCommand: `cd -- ${quoted} 2>/dev/null; exec /bin/bash 2>&1`,
      cwd: opts.workspace ?? opts.cwd,
      config: opts.sandboxConfig,
      ...(opts.sandboxDefaultMode !== undefined ? { defaultMode: opts.sandboxDefaultMode } : {}),
    });

    const child = spawn(wrapped.command, wrapped.args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      // Its own process group, so interrupting a command reaches the whole
      // pipeline rather than only the shell.
      detached: process.platform !== 'win32',
    });
    session.#child = child;
    child.stdout?.on('data', (c: Buffer) => session.#ingest(c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => session.#ingest(c.toString('utf8')));
    const ended = (): void => {
      // `exit` ends the shell, but not the jobs it put in the background.
      void session.close();
      // Unblock anyone waiting: the sentinel is never arriving.
      session.#waiter?.(['', ''] as unknown as RegExpMatchArray);
    };
    child.on('exit', ended);
    child.on('error', ended);
    child.stdin?.on('error', () => {});
    child.stdio[3]?.on('error', () => {});

    // Where a directory isn't visible, bwrap starts the shell somewhere else.
    const where = await session.run(`${WATCH_PARENT}\npwd -P`, START_TIMEOUT_MS, opts.signal);
    const actual = await stat(where.output).catch(() => undefined);
    if (where.discarded || actual?.ino !== wanted.ino || actual.dev !== wanted.dev) {
      await session.close();
      opts.signal?.throwIfAborted();
      throw new Error(
        where.discarded
          ? `The shell did not start. ${where.output}`.trim()
          : `The sandbox does not show ${opts.cwd}. Start in the workspace, or add the directory to sandbox.filesystem.allowRead.`,
      );
    }
    return session;
  }

  /** Directory the shell was started in. Its current one may differ after `cd`. */
  get cwd(): string {
    return this.#cwd;
  }

  /** True once the shell has exited or been closed. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Called as soon as it exited by itself or closing it has begun. */
  onClosed(listener: () => void): void {
    this.#onClosed = listener;
    if (this.#closed) listener();
  }

  /** True while a command is running. */
  get busy(): boolean {
    return this.#busy;
  }

  #ingest(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_OUTPUT_CHARS) {
      this.#buffer = this.#buffer.slice(this.#buffer.length - MAX_OUTPUT_CHARS);
    }
    const match = this.#buffer.match(new RegExp(`^${this.#sentinel} (-?\\d+)$`, 'm'));
    if (match) this.#waiter?.(match);
  }

  /**
   * Run one command and wait for it to finish.
   *
   * @param command Shell source to run. Multi-line is fine.
   * @param timeoutMs How long to wait before interrupting it.
   * @param signal Closes the whole shell when it fires: what a cancelled command
   *   started must not go on, and nobody can tell its processes from older ones.
   * @returns Its output and exit status, or what is known if it timed out.
   */
  async run(command: string, timeoutMs: number, signal?: AbortSignal): Promise<ShellRunResult> {
    if (this.#closed) {
      return { output: '', exitCode: null, timedOut: false, discarded: true };
    }
    if (this.#busy) {
      throw new Error('This shell is already running a command.');
    }
    this.#busy = true;
    this.#buffer = '';
    const cancel = (): void => void this.close(CANCEL_GRACE_MS);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      // Braces rather than a subshell: `cd` and `export` must affect the shell
      // itself, which is the reason this class exists.
      this.#child?.stdin?.write(
        `{\n${command}\n} </dev/null\nprintf '\\n%s %s\\n' '${this.#sentinel}' "$?"\n`,
      );

      const settled = await this.#await(timeoutMs);
      await this.#closing;
      if (settled) return this.#harvest(settled, false);

      // Deadline hit. Interrupt the whole process group and give the shell a
      // moment to print its sentinel; if it does, the session is still usable.
      this.#interrupt();
      const recovered = await this.#await(RECOVERY_GRACE_MS);
      await this.#closing;
      if (recovered) return this.#harvest(recovered, true);

      // It never came back. A shell in an unknown state is worse than none.
      const output = this.#buffer;
      await this.close();
      return { output, exitCode: null, timedOut: true, discarded: true };
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#busy = false;
    }
  }

  /** Wait for the sentinel, or give up after `ms`. */
  #await(ms: number): Promise<RegExpMatchArray | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiter = undefined;
        resolve(undefined);
      }, ms);
      this.#waiter = (match) => {
        clearTimeout(timer);
        this.#waiter = undefined;
        resolve(match);
      };
    });
  }

  /** Split the sentinel line off the buffer and report the result. */
  #harvest(match: RegExpMatchArray, timedOut: boolean): ShellRunResult {
    if (this.#closed) {
      return { output: this.#buffer, exitCode: null, timedOut, discarded: true };
    }
    const at = this.#buffer.indexOf(match[0]);
    // Trailing newlines are dropped, not just the one printed ahead of the
    // sentinel. The protocol cannot tell that one apart from a newline the
    // command itself ended with, and trailing blank lines in a tool result are
    // noise every caller would strip anyway.
    const output = (at === -1 ? this.#buffer : this.#buffer.slice(0, at)).replace(/\n+$/, '');
    const code = Number(match[1]);
    return {
      output,
      exitCode: Number.isFinite(code) ? code : null,
      timedOut,
      discarded: false,
    };
  }

  /**
   * Interrupt the running command without killing the shell.
   *
   * Signalling the process group would take the shell with it: a
   * non-interactive bash terminates on SIGINT, so the session would be lost
   * every time a command overran. Signalling only the shell's children stops
   * the command — bash reports exit 130 and carries on with its state intact.
   */
  #interrupt(): void {
    const pid = this.#child?.pid;
    if (pid === undefined || process.platform === 'win32') {
      this.#child?.kill('SIGINT');
      return;
    }
    execFile('ps', ['-o', 'pid=,ppid=', '-A'], (err, stdout) => {
      if (err) return;
      for (const line of stdout.split('\n')) {
        const [child, parent] = line.trim().split(/\s+/).map(Number);
        if (parent !== pid || !Number.isFinite(child)) continue;
        try {
          process.kill(child, 'SIGINT');
        } catch {
          // Already exited between listing and signalling.
        }
      }
    });
  }

  /**
   * Stop the shell and everything it started. Resolves when all of it is gone;
   * a second caller waits for the same end.
   */
  close(graceMs = CLOSE_GRACE_MS): Promise<void> {
    if (!this.#closing) {
      this.#closed = true;
      this.#closing = this.#stop(graceMs);
      this.#onClosed?.();
    }
    return this.#closing;
  }

  async #stop(graceMs: number): Promise<void> {
    const child = this.#child;
    if (child?.pid === undefined) return;
    child.stdin?.end();
    child.stdio[3]?.destroy();
    // Its process group may outlive the shell itself, so that is what is watched.
    const kill = (signal: NodeJS.Signals | 0): boolean => {
      try {
        if (process.platform === 'win32') return child.kill(signal);
        return process.kill(-child.pid!, signal);
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + graceMs;
    if (!kill('SIGTERM')) return;
    while (kill(0) && Date.now() < deadline) await delay(20);
    if (!kill('SIGKILL')) return;
    // Killed is not yet gone. Nothing can refuse this one, so it is not long.
    for (const end = Date.now() + 500; kill(0) && Date.now() < end;) await delay(10);
  }
}
