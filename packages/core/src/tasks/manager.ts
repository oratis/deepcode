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
  /** The same for what it says and does on the way. For people; it is no result. */
  onProgress?: (cb: (text: string) => void) => void;
}

/** A sub-agent at work, as a host shows it. */
export interface SubAgentRun {
  id: string;
  description: string;
  status: TaskStatus;
  /** The agent goes on meanwhile. Otherwise it waits for this one. */
  background: boolean;
  startedAt: string;
  endedAt?: string;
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
  /** Called after a task or another sub-agent began or ended. */
  onChange?: () => void;
}

const DEFAULT_MAX_RUNNING = 4;
/** A stopped run ends its tools within two seconds, or gives up on them. */
const STOP_MS = 5_000;
/** What is kept of the way there. */
const MAX_PROGRESS_CHARS = 64 * 1024;
/** Sub-agents that have ended and can still be looked at, besides tasks. */
const KEPT_RUNS = 20;

interface TaskEntry {
  task: Task;
  owner: TaskManager;
  /** While it runs. One that was stopped has it until it has ended. */
  handle?: TaskRunHandle;
  /** Whether the agent has been given its result. */
  seen: boolean;
  progress: Progress;
}

/** A sub-agent that the agent waits for. No task: its result is the answer to a call. */
interface FollowedRun extends SubAgentRun {
  progress: Progress;
  controller: AbortController;
}

/** The end of what was said and done. */
class Progress {
  text = '';
  cut = false;
  add(more: string): void {
    this.text += more;
    if (this.text.length <= MAX_PROGRESS_CHARS) return;
    this.text = this.text.slice(-MAX_PROGRESS_CHARS);
    this.cut = true;
  }
}

let followedRuns = 0;

/** The tasks of one owner. Those of a session and of its turns see each other. */
export class TaskManager {
  private readonly entries: Map<string, TaskEntry>;
  private readonly followed: Map<string, FollowedRun>;
  private readonly maxRunning: number;
  private readonly stopMs: number;

  constructor(
    private runner: TaskRunner,
    private readonly options: TaskManagerOptions = {},
    private readonly parent?: TaskManager,
  ) {
    this.entries = parent?.entries ?? new Map<string, TaskEntry>();
    this.followed = parent?.followed ?? new Map<string, FollowedRun>();
    this.maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
    this.stopMs = options.stopMs ?? STOP_MS;
  }

  /**
   * A manager for a turn of this session. It can look at every task and stop
   * it, but what it starts is its own, and ends with it. The limit is shared.
   */
  forTurn(runner: TaskRunner, maxRunning = this.options.maxRunning): TaskManager {
    return new TaskManager(runner, { ...this.options, maxRunning }, this);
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
    const progress = new Progress();
    const entry: TaskEntry = { task, owner: this, handle, seen: false, progress };
    this.entries.set(task.id, entry);
    handle.onProgress?.((text) => progress.add(text));
    handle.onChunk?.((chunk) => {
      if (task.status === 'running') task.output += chunk;
    });
    handle.done.then(
      (text) => this.settle(entry, 'completed', text),
      (err) => this.settle(entry, 'failed', `Error: ${(err as Error).message}`),
    );
    this.options.onChange?.();
    return { ...task };
  }

  /**
   * Run a sub-agent that the agent waits for, so that a host can show it and stop
   * it alone. The agent does not see it among its tasks.
   */
  async follow<T extends { unfinished?: string }>(
    description: string,
    run: (signal: AbortSignal, progress: (text: string) => void) => Promise<T>,
  ): Promise<T> {
    const entry: FollowedRun = {
      ...{ id: `agent-${++followedRuns}`, description, status: 'running', background: false },
      ...{ startedAt: new Date().toISOString(), progress: new Progress() },
      controller: new AbortController(),
    };
    this.followed.set(entry.id, entry);
    this.options.onChange?.();
    let status: TaskStatus = 'failed';
    try {
      const result = await run(entry.controller.signal, (text) => entry.progress.add(text));
      if (!result.unfinished) status = 'completed';
      return result;
    } finally {
      if (entry.status === 'running') entry.status = status;
      entry.endedAt = new Date().toISOString();
      const ended = [...this.followed.values()].filter(({ endedAt }) => endedAt);
      for (const { id } of ended.slice(0, -KEPT_RUNS)) this.followed.delete(id);
      this.options.onChange?.();
    }
  }

  /** Every task and every sub-agent the agent waits for, oldest first. For a host. */
  runs(): SubAgentRun[] {
    const tasks = [...this.entries.values()].map(({ task }) => ({
      ...{ id: task.id, description: task.description, status: task.status, background: true },
      startedAt: task.createdAt,
      ...(task.finishedAt && { endedAt: task.finishedAt }),
    }));
    const followed = [...this.followed.values()].map(
      ({ progress: _, controller: __, ...run }) => run,
    );
    return [...tasks, ...followed].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** What it said and did so far, or the end of that. Undefined if it is gone. */
  progress(id: string): { text: string; cut: boolean } | undefined {
    const found = this.entries.get(id)?.progress ?? this.followed.get(id)?.progress;
    return found && { text: found.text, cut: found.cut };
  }

  /** Stop a sub-agent, whether the agent waits for it or not. False if it has ended. */
  async stopRun(id: string): Promise<boolean> {
    const followed = this.followed.get(id);
    if (followed) {
      if (followed.status !== 'running') return false;
      followed.status = 'stopped';
      followed.controller.abort(new Error('the user stopped it'));
      return true;
    }
    if (this.entries.get(id)?.task.status !== 'running') return false;
    await this.stopAndWait(id);
    return true;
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
    this.options.onChange?.();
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

  private settle(entry: TaskEntry, status: TaskStatus, finalText: string): void {
    const { task } = entry;
    delete entry.handle;
    if (task.status !== 'running') return; // already stopped
    // For non-streaming runners output is empty until now → use the final text.
    if (!task.output) task.output = finalText;
    task.status = status;
    task.finishedAt = new Date().toISOString();
    this.options.onChange?.();
  }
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
