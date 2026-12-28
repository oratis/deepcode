// Background tasks — the agent spawns a long-running sub-agent that runs
// concurrently with the main turn; TaskList/Get/Output/Stop/Monitor inspect
// and control it. Spec: docs/DEVELOPMENT_PLAN.md §3.15.3 (TaskCreate family).
//
// The manager is runner-agnostic: TaskCreate hands it a `runner` (the agent
// loop wires one backed by runSubAgent) which it invokes WITHOUT blocking the
// caller, piping streamed output into the task buffer and flipping status when
// it settles.
//
// Whoever makes a manager owns its tasks and ends with `stopAll()`: a turn for
// those the agent starts, the CLI for those a person starts with /background.
// Decision: docs/adr/0010-owned-background-work.md

export type TaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface Task {
  id: string;
  description: string;
  status: TaskStatus;
  /** Accumulated output (streamed chunks for a live runner, else final text). */
  output: string;
  createdAt: string;
  finishedAt?: string;
}

export interface TaskRunHandle {
  /**
   * Resolves with the task's final text when the run completes. Settles only
   * when nothing of the run is left, also after `abort`.
   */
  done: Promise<string>;
  /** Abort the run (best-effort). */
  abort: () => void;
  /** Register a streamed-output sink (optional — runners may not stream). */
  onChunk?: (cb: (chunk: string) => void) => void;
}

export interface CreateTaskSpec {
  description: string;
  prompt: string;
  agentType?: string;
}

/** Runner the host supplies: starts the work and returns a handle. */
export type TaskRunner = (spec: CreateTaskSpec) => TaskRunHandle;

export interface TaskManagerOptions {
  /** Tasks that may run at once. Default 4. */
  maxRunning?: number;
  /** How long a task that was stopped has to end. Default 5 seconds. */
  stopMs?: number;
}

const DEFAULT_MAX_RUNNING = 4;
/** A stopped run ends its tools within two seconds, or gives up on them. */
const STOP_MS = 5_000;

interface TaskEntry {
  task: Task;
  owner: TaskManager;
  /** While it runs. One that was stopped has it until it has ended. */
  handle?: TaskRunHandle;
  /** Whether the agent has been given its result. */
  seen: boolean;
}

/** The tasks of one owner. Those of a session and of its turns see each other. */
export class TaskManager {
  private readonly entries: Map<string, TaskEntry>;
  private readonly maxRunning: number;
  private readonly stopMs: number;

  constructor(
    private runner: TaskRunner,
    private readonly options: TaskManagerOptions = {},
    private readonly parent?: TaskManager,
  ) {
    this.entries = parent?.entries ?? new Map<string, TaskEntry>();
    this.maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
    this.stopMs = options.stopMs ?? STOP_MS;
  }

  /**
   * A manager for a turn of this session. It can look at every task and stop
   * it, but what it starts is its own, and ends with it. The limit is shared.
   */
  forTurn(runner: TaskRunner): TaskManager {
    return new TaskManager(runner, this.options, this);
  }

  /** For a manager that is needed before its runner can be made. */
  setRunner(runner: TaskRunner): void {
    this.runner = runner;
  }

  /**
   * Start a background task; returns the task record immediately.
   *
   * @throws When as many as allowed are running.
   */
  create(spec: CreateTaskSpec): Task {
    const running = [...this.entries.values()].filter(({ handle }) => handle).length;
    if (running >= this.maxRunning)
      throw new Error(
        `${running} background tasks are running, and no more may at once. Wait for one with Monitor, or stop one with TaskStop.`,
      );
    const handle = this.runner(spec);
    const task: Task = {
      id: `task-${this.entries.size.toString(36)}`,
      description: spec.description,
      status: 'running',
      output: '',
      createdAt: new Date().toISOString(),
    };
    const entry: TaskEntry = { task, owner: this, handle, seen: false };
    this.entries.set(task.id, entry);
    handle.onChunk?.((chunk) => {
      if (task.status === 'running') task.output += chunk;
    });
    handle.done.then(
      (text) => settle(entry, 'completed', text),
      (err) => settle(entry, 'failed', `Error: ${(err as Error).message}`),
    );
    return { ...task };
  }

  get(id: string): Task | undefined {
    const task = this.entries.get(id)?.task;
    return task && { ...task };
  }

  list(): Task[] {
    return [...this.entries.values()].map(({ task }) => ({ ...task }));
  }

  output(id: string): string | undefined {
    return this.entries.get(id)?.task.output;
  }

  /** Its own tasks whose result the agent has not been given, running ones included. */
  pending(): Task[] {
    return this.own()
      .filter(({ seen }) => !seen)
      .map(({ task }) => ({ ...task }));
  }

  /** The agent has this result now. */
  markSeen(id: string): void {
    const entry = this.entries.get(id);
    if (entry) entry.seen = true;
  }

  /**
   * Abort a running task. Returns false if unknown or already finished. The run
   * may take a moment to end: `wait` for it.
   */
  stop(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry?.task.status !== 'running') return false;
    entry.task.status = 'stopped';
    entry.task.finishedAt = new Date().toISOString();
    entry.seen = true;
    entry.handle?.abort();
    return true;
  }

  /** Stop one, and wait until nothing of it runs any more. False if something still does. */
  async stopAndWait(id: string): Promise<boolean> {
    this.stop(id);
    await this.wait(id, AbortSignal.timeout(this.stopMs));
    return !this.entries.get(id)?.handle;
  }

  /**
   * Stop its own tasks, and wait until nothing of them runs any more.
   *
   * @throws If something still does after a while: nobody may take the owner's
   *   end for the end of its tasks then.
   */
  async stopAll(): Promise<void> {
    if (this.running().length === 0) return;
    for (const { task } of this.running()) this.stop(task.id);
    await this.settled(AbortSignal.timeout(this.stopMs));
    const left = this.running().map(({ task }) => task.id);
    if (left.length > 0) throw new Error(`cleanup_incomplete: ${left.join(', ')} did not stop`);
  }

  /** Update mutable task metadata (currently the description). */
  update(id: string, patch: { description?: string }): boolean {
    const task = this.entries.get(id)?.task;
    if (!task) return false;
    if (patch.description !== undefined) task.description = patch.description;
    return true;
  }

  /**
   * Await a task's completion (resolves immediately if already settled). If
   * `signal` fires first, resolves to the task as it is then.
   */
  async wait(id: string, signal?: AbortSignal): Promise<Task | undefined> {
    const handle = this.entries.get(id)?.handle;
    if (handle) await ended([handle], signal);
    return this.get(id);
  }

  /** Await all of its own that run now, or `signal`. */
  settled(signal?: AbortSignal): Promise<void> {
    return ended(
      this.running().map(({ handle }) => handle!),
      signal,
    );
  }

  /** Those of a session include those of its turns. */
  private own(): TaskEntry[] {
    const all = [...this.entries.values()];
    return this.parent ? all.filter(({ owner }) => owner === this) : all;
  }

  private running(): TaskEntry[] {
    return this.own().filter(({ handle }) => handle);
  }
}

function settle(entry: TaskEntry, status: TaskStatus, finalText: string): void {
  const { task } = entry;
  delete entry.handle;
  if (task.status !== 'running') return; // already stopped
  // For non-streaming runners output is empty until now → use the final text.
  if (!task.output) task.output = finalText;
  task.status = status;
  task.finishedAt = new Date().toISOString();
}

async function ended(handles: TaskRunHandle[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const all = Promise.allSettled(handles.map(({ done }) => done));
  if (!signal) return void (await all);
  let abort!: () => void;
  const aborted = new Promise<void>((resolve) => (abort = resolve));
  signal.addEventListener('abort', abort, { once: true });
  await Promise.race([all, aborted]);
  signal.removeEventListener('abort', abort);
}
