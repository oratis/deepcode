// A command that goes on after the tool call that started it: Bash with
// `run_in_background`. It writes to a log, which the agent reads as a file.
//
// Its owner is a ShellRegistry, as for a shell: when that ends, so does the
// command, with everything it started, and also if DeepCode crashes.
// Decision: docs/adr/0024-background-jobs.md

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { wrapBashCommand } from '../sandbox/index.js';
import { WATCH_PARENT } from '../util/watch-parent.js';
import { localAddress } from './address.js';
import { endGroup, groupSize } from './process-group.js';

export interface BackgroundCommandOptions {
  command: string;
  /** Where it runs. The sandbox is built for this folder. */
  cwd: string;
  sandboxConfig?: SandboxConfig;
  sandboxDefaultMode?: SandboxMode;
  env?: NodeJS.ProcessEnv;
  /** Gets everything it writes. */
  logPath: string;
  /** Goes to the log first. */
  note?: string;
  /** It says where it can be reached. See {@link BackgroundCommand.url}. */
  onUrl?: () => void;
}

/** The end of what a job wrote. */
export interface JobOutput {
  text: string;
  /** Whether there was more before it. */
  cut: boolean;
}

/** What is kept of the log when it has ended. */
const KEPT_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 1_000;
/** How often to look whether what a command left behind still runs. */
const LEFT_BEHIND_MS = 1_000;
/** How long until its output is searched for an address again, at most. */
const LOOK_AGAIN_MS = 5_000;

export class BackgroundCommand {
  readonly startedAt = Date.now();
  endedAt?: number;
  /** Null if a signal ended it. */
  exitCode: number | null = null;
  /** Somebody ended it, not the command itself. */
  stopped = false;
  /** The first address on this computer that it wrote, which may be where it can be reached. */
  url?: string;
  #log: FileHandle | undefined;
  #last: JobOutput = { text: '', cut: false };
  #closing: Promise<void> | undefined;
  readonly #ended: Promise<void>;

  private constructor(
    private readonly child: ChildProcess,
    log: FileHandle,
    /** Where what it wrote itself begins. */
    begin: number,
    onUrl?: () => void,
  ) {
    this.#log = log;
    void this.#lookForUrl(begin, onUrl);
    child.on('error', () => {});
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    this.#ended = exited.then(async (code) => {
      this.exitCode = code;
      // `npm run dev &` ends at once and leaves the server behind. The process
      // that watches DeepCode is in the group too, so one is nobody.
      while (!this.#closing && (await groupSize(child.pid!)) > 1)
        await new Promise((done) => setTimeout(done, LEFT_BEHIND_MS).unref());
      await this.#finish();
    });
  }

  /** @throws If it can't be started. */
  static async start(opts: BackgroundCommandOptions): Promise<BackgroundCommand> {
    const wrapped = await wrapBashCommand({
      userCommand: opts.command,
      prelude: WATCH_PARENT,
      cwd: opts.cwd,
      config: opts.sandboxConfig,
      defaultMode: opts.sandboxDefaultMode,
    });
    await mkdir(dirname(opts.logPath), { recursive: true });
    const log = await open(opts.logPath, 'ax+', 0o600);
    try {
      const head = `${opts.note ?? ''}$ ${opts.command}\n`;
      await log.appendFile(head);
      const child = spawn(wrapped.command, wrapped.args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', log.fd, log.fd, 'pipe'],
      });
      child.stdio[3]?.on('error', () => {});
      // Without this, an error such as a missing directory ends DeepCode.
      if (child.pid === undefined) await once(child, 'spawn');
      return new BackgroundCommand(child, log, Buffer.byteLength(head), opts.onUrl);
    } catch (error) {
      await log.close();
      throw error;
    }
  }

  get pid(): number {
    return this.child.pid!;
  }

  /** Resolves when nothing of it runs any more. */
  get ended(): Promise<void> {
    return this.#ended;
  }

  async output(): Promise<JobOutput> {
    return this.#log ? tail(this.#log) : this.#last;
  }

  /** End it and everything it started. A second caller waits for the same end. */
  close(graceMs = CLOSE_GRACE_MS): Promise<void> {
    if (this.endedAt === undefined && !this.#closing) {
      this.stopped = true;
      this.#closing = endGroup(this.child, graceMs);
    }
    return this.#ended;
  }

  /** Often at first: a server is up within seconds, or after a long build. */
  async #lookForUrl(begin: number, found?: () => void): Promise<void> {
    for (let wait = 250; ; wait = Math.min(wait * 2, LOOK_AGAIN_MS)) {
      await new Promise((done) => setTimeout(done, wait).unref());
      if (!this.#log || this.#closing) return;
      // Reading may fail because it has just ended.
      const { text } = await tail(this.#log, begin).catch(() => ({ text: '' }));
      this.url = localAddress(text);
      if (this.url === undefined) continue;
      if (this.endedAt === undefined) found?.();
      return;
    }
  }

  async #finish(): Promise<void> {
    // Ends the one that watches DeepCode.
    this.child.stdio[3]?.destroy();
    await this.#closing;
    this.endedAt = Date.now();
    const log = this.#log!;
    try {
      const how = this.stopped ? 'stopped' : `exit: ${this.exitCode ?? 'unknown'}`;
      await log.appendFile(`\n[${how}]\n`);
      this.#last = await tail(log);
    } catch {
      // A full disk is no reason to take it for one that still runs.
    } finally {
      this.#log = undefined;
      await log.close().catch(() => undefined);
    }
  }
}

async function tail(log: FileHandle, begin = 0): Promise<JobOutput> {
  const { size } = await log.stat();
  const from = Math.max(begin, size - KEPT_BYTES);
  const buffer = Buffer.alloc(Math.max(0, size - from));
  const { bytesRead } = await log.read(buffer, 0, buffer.length, from);
  const text = buffer.toString('utf8', 0, bytesRead);
  // Not from the middle of a line, or of a character.
  return from > begin
    ? { text: text.slice(text.indexOf('\n') + 1), cut: true }
    : { text, cut: false };
}
