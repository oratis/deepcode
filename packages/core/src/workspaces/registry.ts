// The workspace registry: one JSON file, replaced atomically, changed only
// while holding a lock that works across processes.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

import { durableFile } from '../sessions/lease.js';
import { WorkspaceError, type ProcessId, type WorkspaceRow } from './types.js';

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** When `pid` started, in a form that only serves to compare; nothing if unknown. */
function processStart(pid: number): string | undefined {
  try {
    // The 22nd field, counted from after the name, which may contain anything.
    if (process.platform === 'linux')
      return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19];
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC0' };
    const args = ['-o', 'lstart=', '-p', String(pid)];
    return execFileSync('ps', args, { encoding: 'utf8', env, stdio: 'pipe' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

let self: ProcessId | undefined;
export function thisProcess(): ProcessId {
  return (self ??= { pid: process.pid, start: processStart(process.pid) });
}

/** Whether that same process still runs. In doubt, it does. */
export function stillRuns({ pid, start }: ProcessId): boolean {
  if (!processAlive(pid)) return false;
  const now = start && processStart(pid);
  return !now || now === start;
}

/**
 * Run `work` while no other holder of `directory` does.
 *
 * Every contender publishes a claim under a name nobody else can use, then
 * looks again: whoever published second necessarily sees the first and backs
 * off, so two can never both proceed. A dead process's claim is removed by its
 * own unique name, which is what a shared lock file cannot offer — unlinking
 * that one can remove a successor's lock instead of the stale one.
 *
 * Like session leases, this assumes one machine and a local filesystem.
 */
export async function withLock<T>(
  directory: string,
  work: () => Promise<T>,
  timeoutMs = 20_000,
): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const mine = `${process.pid}-${randomUUID()}`;
  const path = join(directory, mine);
  const deadline = Date.now() + timeoutMs;
  const rival = async (): Promise<number | undefined> => {
    for (const name of await readdir(directory)) {
      const pid = Number.parseInt(name, 10);
      if (name === mine || !pid) continue;
      if (processAlive(pid)) return pid;
      await rm(join(directory, name), { force: true });
    }
    return undefined;
  };
  for (;;) {
    let holder = await rival();
    if (!holder) {
      await writeFile(path, '', { flag: 'wx', mode: 0o600 });
      try {
        holder = await rival();
        if (!holder) return await work();
      } finally {
        await rm(path, { force: true });
      }
    }
    if (Date.now() > deadline)
      throw new WorkspaceError(`Workspaces are locked by process ${holder}; try again`);
    await sleep(5 + Math.random() * 45);
  }
}

export class WorkspaceRegistry {
  private readonly path: string;
  private readonly lock: string;

  /** `directory` is the DeepCode data directory. */
  constructor(directory: string) {
    this.path = join(directory, 'workspaces', 'registry.json');
    this.lock = join(directory, 'workspaces', 'lock');
  }

  async read(): Promise<WorkspaceRow[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // Never guess at a file we cannot read: the next write would replace it.
    try {
      const value = JSON.parse(text) as { version?: unknown; workspaces?: unknown };
      if (value.version === 1 && Array.isArray(value.workspaces) && value.workspaces.every(isRow))
        return value.workspaces;
    } catch {
      // Reported below, with the path.
    }
    throw new WorkspaceError(`Unreadable workspace registry: ${this.path}`);
  }

  /** Read, change and replace under the lock. A throw leaves the file as it was. */
  update<T>(change: (rows: WorkspaceRow[]) => T): Promise<T> {
    return withLock(this.lock, async () => {
      const rows = await this.read();
      const result = change(rows);
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await durableFile(
          temporary,
          `${JSON.stringify({ version: 1, workspaces: rows }, null, 2)}\n`,
        );
        await rename(temporary, this.path);
      } finally {
        await rm(temporary, { force: true });
      }
      return result;
    });
  }
}

function isRow(value: unknown): value is WorkspaceRow {
  const row = value as Partial<Record<keyof WorkspaceRow, unknown>> | null;
  return (['id', 'name', 'source', 'path', 'branch', 'baseCommit', 'state'] as const).every(
    (key) => typeof row?.[key] === 'string',
  );
}
