// Who changed what: ties the files a tool call changed to that call and its turn.
// Decision: docs/adr/0008-exact-change-records.md

import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { SessionManager } from '../sessions/manager.js';
import { newChangeId, type FileChange } from '../sessions/snapshots.js';
import { Capture, type Captured, type CaptureCache } from './capture.js';

/** The session, and the turn in it, that changes belong to. */
export interface ChangeOwner {
  manager: SessionManager;
  id: string;
  turnId?: string;
}

export interface RecordedChange {
  id: string;
  /** Where its snapshots begin. Absent if there is nothing to undo. */
  seq?: number;
  /** Changed files, from the workspace folder; absolute if outside. */
  paths: string[];
  /** Why it isn't known what a command changed. */
  unknown?: string;
}

export interface OpenChange {
  /**
   * After the tool, whatever became of it: a command that failed or was stopped
   * has usually changed something too. `limitMs` is how long this may take.
   */
  finish(limitMs?: number): Promise<RecordedChange>;
  /** The tool may still be running, so what it changes can't be known. */
  abandon(reason: string): Promise<void>;
}

/** Looking at the folder may take this long, before a command and after it. */
const LIMIT_MS = 10_000;

const FILE_TOOLS: Record<string, string> = {
  Write: 'file_path',
  Edit: 'file_path',
  NotebookEdit: 'notebook_path',
};

/**
 * Built-in tools that change no files, or whose changes are recorded elsewhere:
 * the tools of a sub-agent one by one, and a restore by itself. Every other tool
 * is watched like a command, those of MCP servers and plugins included.
 */
const QUIET: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'TodoWrite',
  'SessionSearch',
  'SessionRead',
  'SessionList',
  'SessionSend',
  'GoalPropose',
  'GoalReport',
  'ShellOpen',
  'ShellClose',
  'ShellList',
  'WebFetch',
  'WebSearch',
  'AskUserQuestion',
  'SubmitReviewFinding',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'Task',
  'TaskCreate',
  'TaskList',
  'TaskGet',
  'TaskUpdate',
  'TaskOutput',
  'TaskStop',
  'Monitor',
  'CronCreate',
  'CronList',
  'CronDelete',
  'ToolSearch',
  'RestoreReviewAction',
]);

/** Always listed, since people look for them. Of other tools only a change is. */
const COMMANDS: ReadonlySet<string> = new Set(['Bash', 'ShellRun']);

export type ChangeKind = 'file' | 'command' | 'none';

export function changeKind(tool: string): ChangeKind {
  if (tool in FILE_TOOLS) return 'file';
  return QUIET.has(tool) ? 'none' : 'command';
}

/** A command that is running in a folder of this process. */
interface Window {
  cwd: string;
  /** Another one ran at the same time. */
  shared: boolean;
  /** Files that a file tool or a rollback wrote meanwhile, with what it left there. */
  written: Map<string, string | undefined>;
}

const windows = new Set<Window>();

function inside(folder: string, path: string): boolean {
  const from = relative(folder, path);
  return !from.startsWith('..') && !isAbsolute(from);
}

/**
 * This file is written by something with a record of its own, so commands that
 * run meanwhile did not do it. Without a hash it is deleted. Takes a canonical path.
 */
export function noteWritten(path: string, hash: string | undefined): void {
  for (const window of windows) if (inside(window.cwd, path)) window.written.set(path, hash);
}

/** The path with links in its folders resolved, but not the file itself. */
export async function canonicalPath(path: string): Promise<string> {
  const parent = dirname(path);
  if (parent === path) return path;
  try {
    return join(await realpath(parent), basename(path));
  } catch {
    return join(await canonicalPath(parent), basename(path));
  }
}

export class ChangeRecorder {
  private readonly cache: CaptureCache = new Map();

  constructor(
    private readonly cwd: string,
    private readonly owner: ChangeOwner,
  ) {}

  /** Before the tool runs. Nothing for tools that change no files. */
  async start(
    tool: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OpenChange | undefined> {
    const kind = changeKind(tool);
    if (kind === 'command') return this.command(tool, signal);
    const path = kind === 'file' ? input[FILE_TOOLS[tool]!] : undefined;
    return typeof path === 'string' && path ? this.file(tool, path) : undefined;
  }

  private async file(tool: string, named: string): Promise<OpenChange> {
    let filePath = resolve(this.cwd, named);
    // The tool writes to where a link leads, and that is the file that changes.
    const stats = await lstat(filePath).catch(() => undefined);
    if (stats?.isSymbolicLink()) filePath = await realpath(filePath).catch(() => filePath);
    const { manager, id: sessionId, turnId } = this.owner;
    const change = newChangeId();
    const args = { sessionId, cwd: this.cwd, filePath, turnId, change };
    const before = await manager.snapshot({ ...args, reason: `pre-${tool}` });
    return {
      finish: async () => {
        const after = await manager.snapshot({ ...args, reason: `post-${tool}` });
        const path = await canonicalPath(filePath);
        noteWritten(path, after.existed ? after.hash : undefined);
        const changed = before.hash !== after.hash || before.existed !== after.existed;
        const cwd = await realpath(this.cwd);
        const name = inside(cwd, path) ? relative(cwd, path) : path;
        return { id: change, seq: before.seq, paths: changed ? [name] : [] };
      },
      abandon: async () => undefined,
    };
  }

  private async command(tool: string, signal?: AbortSignal): Promise<OpenChange> {
    const { manager, id: sessionId, turnId } = this.owner;
    const id = newChangeId();
    const cwd = await realpath(this.cwd);
    const startedAtMs = Date.now();
    const window: Window = { cwd, shared: false, written: new Map() };
    for (const other of windows)
      if (inside(other.cwd, cwd) || inside(cwd, other.cwd)) other.shared = window.shared = true;
    windows.add(window);

    let capture: Capture | undefined;
    let gap: string | undefined;
    try {
      const limit = AbortSignal.timeout(LIMIT_MS);
      capture = await Capture.start({
        directory: dirname(manager.resourceRoot),
        temporary: join(manager.resourceRoot, sessionId, 'snapshots'),
        cwd,
        cache: this.cache,
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    } catch (error) {
      if (signal?.aborted) {
        windows.delete(window);
        throw error;
      }
      gap = reasonOf(error);
    }

    const record = async (
      files: FileChange[],
      unknown: string | undefined,
      moved = false,
    ): Promise<RecordedChange> => {
      windows.delete(window);
      if (!files.length && !COMMANDS.has(tool)) return { id, paths: [] };
      const { seq } = await manager.recordCommand({
        ...{ sessionId, cwd, tool, startedAtMs, files, moved, turnId, change: id },
        ...(unknown !== undefined && { unknown }),
      });
      return {
        id,
        ...(files.length > 0 && { seq }),
        paths: files.map(({ filePath }) => relative(cwd, filePath)),
        ...(unknown !== undefined && { unknown }),
      };
    };

    return {
      finish: async (limitMs = LIMIT_MS) => {
        try {
          if (!capture) return await record([], gap);
          let captured: Captured;
          try {
            captured = await capture.finish(AbortSignal.timeout(limitMs));
          } catch (error) {
            return await record([], reasonOf(error));
          }
          const files = captured.files.flatMap(({ path, before, after }): FileChange[] => {
            const filePath = join(cwd, path);
            const now = 'hash' in after ? after.hash : undefined;
            const written = window.written.has(filePath);
            // An edit or a rollback, which has its own record.
            if (written && window.written.get(filePath) === now) return [];
            return [{ filePath, before, after, shared: written || window.shared }];
          });
          return await record(files, undefined, captured.moved);
        } finally {
          windows.delete(window);
        }
      },
      abandon: async (reason) => {
        windows.delete(window);
        await capture?.discard();
        await record([], reason);
      },
    };
  }
}

function reasonOf(error: unknown): string {
  const { name, message } = error as Error;
  return name === 'TimeoutError' || message === 'Cancelled'
    ? 'looking at this folder took too long'
    : message;
}
