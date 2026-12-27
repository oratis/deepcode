// Owner of every open shell, and the thing that guarantees none outlive their run.
// Spec: docs/DSH_ADOPTION_PLAN.md §1.4
//
// A long-lived process is a leak waiting to happen. Four rules keep it bounded:
// the registry closes everything when its owner ends, an idle shell closes
// itself, a run that is stopped takes the shells it used with it, and a shell
// does not outlive the sandbox settings it was opened under. None is optional —
// a crashed session leaving orphaned shells on the machine is exactly the
// objection this capability has to answer.

import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { resolveSandboxMode } from '../sandbox/policy.js';
import { PersistentShell, type ShellRunResult, type ShellSessionOptions } from './session.js';

/** An open shell and what a caller is allowed to know about it. */
export interface ShellInfo {
  id: string;
  /** Directory it started in. */
  cwd: string;
  openedAt: string;
  /** ISO timestamp of the last command run in it. */
  lastUsedAt: string;
  /** Its first line, shortened. Absent before the first command. */
  lastCommand?: string;
  busy: boolean;
}

/** What a shell's sandbox was built from. */
export interface ShellPolicy {
  workspace: string;
  sandboxConfig?: SandboxConfig;
  sandboxDefaultMode?: SandboxMode;
}

export interface ShellRegistryOptions {
  /** Close a shell after this long without a command. Defaults to 30 minutes. */
  idleTimeoutMs?: number;
  /** Maximum shells open at once. Defaults to 8. */
  maxShells?: number;
  /** Called after a shell opened, was used or went away. */
  onChange?: () => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_SHELLS = 8;
const MAX_COMMAND_CHARS = 200;

interface Entry {
  shell: PersistentShell;
  cwd: string;
  policy: string;
  openedAt: number;
  lastUsedAt: number;
  lastCommand?: string;
  timer: ReturnType<typeof setTimeout>;
}

/** Two shells with the same key are confined in the same way. */
function policyKey({ workspace, sandboxConfig, sandboxDefaultMode }: ShellPolicy): string {
  const mode = resolveSandboxMode(sandboxConfig, sandboxDefaultMode ?? 'danger-full-access');
  return JSON.stringify([workspace, mode, sandboxConfig ?? null]);
}

/** Every shell open for one agent session. */
export class ShellRegistry {
  readonly #entries = new Map<string, Entry>();
  /** Why a shell is gone, for a model that still has its id. */
  readonly #gone = new Map<string, string>();
  readonly #idleTimeoutMs: number;
  readonly #maxShells: number;
  readonly #onChange: () => void;
  /** Shells that are starting. They count, and must not appear after a close. */
  readonly #opening = new Map<AbortController, Promise<unknown>>();
  #seq = 0;

  /**
   * @param opts Idle timeout and concurrency cap.
   */
  constructor(opts: ShellRegistryOptions = {}) {
    this.#idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#maxShells = opts.maxShells ?? DEFAULT_MAX_SHELLS;
    this.#onChange = opts.onChange ?? (() => undefined);
  }

  /**
   * Open a shell.
   *
   * @param opts Where to start it and under what confinement.
   * @returns The new shell's id.
   * @throws When the concurrency cap is already reached.
   */
  async open(opts: ShellSessionOptions): Promise<string> {
    const open = this.#entries.size + this.#opening.size;
    if (open >= this.#maxShells) {
      throw new Error(
        `Too many shells open (${open}/${this.#maxShells}). Close one with ShellClose first.`,
      );
    }
    const id = `shell-${++this.#seq}`;
    const closed = new AbortController();
    const opening = PersistentShell.open({
      ...opts,
      signal: opts.signal ? AbortSignal.any([opts.signal, closed.signal]) : closed.signal,
    });
    this.#opening.set(closed, opening);
    try {
      const shell = await opening;
      this.#entries.set(id, {
        shell,
        cwd: opts.cwd,
        policy: policyKey({ ...opts, workspace: opts.workspace ?? opts.cwd }),
        openedAt: Date.now(),
        lastUsedAt: Date.now(),
        timer: this.#armIdle(id),
      });
      shell.onClosed(() => this.#forget(id, 'it exited'));
    } finally {
      this.#opening.delete(closed);
    }
    this.#onChange();
    return id;
  }

  /**
   * Run a command in a shell. See {@link PersistentShell.run}.
   *
   * @throws When there is no such shell, with the reason, or when it is busy.
   */
  async run(
    id: string,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ShellRunResult> {
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(this.#missing(id));
    if (entry.shell.busy) throw new Error('This shell is already running a command.');
    const line = command.trim().split('\n', 1)[0]!;
    entry.lastCommand =
      line.length > MAX_COMMAND_CHARS ? `${line.slice(0, MAX_COMMAND_CHARS)}…` : line;
    // Also before it runs: a run that is stopped now has to find this shell.
    this.touch(id);
    const result = entry.shell.run(command, timeoutMs, signal);
    this.#onChange();
    try {
      return await result;
    } finally {
      this.touch(id);
      this.#onChange();
    }
  }

  /**
   * Look up a live shell.
   *
   * @param id Shell id.
   * @returns The shell, or undefined when it is unknown or already gone.
   */
  get(id: string): PersistentShell | undefined {
    return this.#entries.get(id)?.shell;
  }

  /** Record activity on a shell and restart its idle countdown. */
  touch(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    clearTimeout(entry.timer);
    entry.timer = this.#armIdle(id);
  }

  /** Every open shell, oldest first. */
  list(): ShellInfo[] {
    return [...this.#entries.entries()].map(([id, e]) => ({
      id,
      cwd: e.cwd,
      openedAt: new Date(e.openedAt).toISOString(),
      lastUsedAt: new Date(e.lastUsedAt).toISOString(),
      ...(e.lastCommand !== undefined ? { lastCommand: e.lastCommand } : {}),
      busy: e.shell.busy,
    }));
  }

  /**
   * Close one shell.
   *
   * @param id Shell id.
   * @param reason Completes "there is no such shell: …" for a model that asks for it.
   * @returns True when a shell was closed, false when the id was unknown.
   */
  async close(id: string, reason = 'it was closed'): Promise<boolean> {
    const entry = this.#entries.get(id);
    if (!entry) return false;
    this.#forget(id, reason);
    await entry.shell.close();
    return true;
  }

  /** Close everything. Called when the owning run or session ends. */
  async closeAll(reason?: string): Promise<void> {
    const opening = [...this.#opening];
    for (const [controller] of opening) controller.abort(new Error('The shells were closed.'));
    await Promise.allSettled(opening.map(([, shell]) => shell));
    await this.#closeWhere(() => true, reason);
  }

  /** Close what was opened or used since then, as when a run is stopped. */
  closeUsedSince(time: number, reason: string): Promise<void> {
    return this.#closeWhere((entry) => entry.lastUsedAt >= time, reason);
  }

  /** Close what is not confined as `policy` would confine it now. */
  closeUnlike(policy: ShellPolicy): Promise<void> {
    const key = policyKey(policy);
    return this.#closeWhere(
      (entry) => entry.policy !== key,
      'the folder or the sandbox settings changed',
    );
  }

  async #closeWhere(matches: (entry: Entry) => boolean, reason?: string): Promise<void> {
    const ids = [...this.#entries].filter(([, entry]) => matches(entry)).map(([id]) => id);
    await Promise.all(ids.map((id) => this.close(id, reason)));
  }

  #missing(id: string): string {
    const reason = this.#gone.get(id);
    return `There is no open shell ${id}${reason ? `: ${reason}` : ''}. Open a new one with ShellOpen.`;
  }

  #armIdle(id: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      // Not while a command runs in it: that one has a limit of its own.
      if (this.#entries.get(id)?.shell.busy) return this.touch(id);
      void this.close(id, 'nothing was run in it for a while');
    }, this.#idleTimeoutMs);
    // An idle shell must not be the reason the process stays alive.
    timer.unref?.();
    return timer;
  }

  #forget(id: string, reason: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#entries.delete(id);
    this.#gone.set(id, reason);
    if (this.#gone.size > 100) this.#gone.delete(this.#gone.keys().next().value!);
    this.#onChange();
  }
}
