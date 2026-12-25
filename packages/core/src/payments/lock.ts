// A lock between DeepCode processes, for a local filesystem.
//
// Held only while the ledger is read and appended to — never while someone is
// deciding or a signer is running — so waiting for it is normally instant.
//
// `link()` publishes a complete owner file in one step and fails if one exists.
// The delicate part is a lock whose owner died: whoever removes it must be sure
// that it is still the dead owner's, and not one taken since. So removing the lock
// of owner X first links it to `lock.dead.X`, which only one process can do, and
// then reads that link. It names the very file that was the lock at that moment.
// If that is X's, nobody else can remove or replace it: X is dead, and everyone
// else needs the same link. If it is not, X had released it and someone new holds
// it, so it stays.

import { randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const WAIT_MS = 10_000;

interface Owner {
  token: string;
  pid: number;
  host: string;
}

const hasCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException).code === code;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

/** Undefined when it was released meanwhile, or cannot be read. */
async function readOwner(path: string): Promise<Owner | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Owner;
  } catch {
    return undefined;
  }
}

async function removeDeadLock(directory: string, path: string): Promise<void> {
  const owner = await readOwner(path);
  if (
    !owner ||
    !/^[a-f0-9-]{36}$/.test(owner.token) ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid < 1 ||
    owner.host !== hostname() ||
    isAlive(owner.pid)
  )
    return;
  const dead = join(directory, `lock.dead.${owner.token}`);
  try {
    await link(path, dead);
  } catch (error) {
    if (hasCode(error, 'EEXIST') || hasCode(error, 'ENOENT')) return;
    throw error;
  }
  const linked = await readOwner(dead);
  await unlink(linked?.token === owner.token ? path : dead);
}

export async function withDirectoryLock<T>(
  directory: string,
  work: () => Promise<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  const path = join(directory, 'lock');
  const owner: Owner = { token: randomUUID(), pid: process.pid, host: hostname() };
  const pending = join(directory, `lock.pending.${owner.token}`);
  await writeFile(pending, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        await link(pending, path);
        break;
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
      if (Date.now() >= deadline)
        throw new Error(
          `the payment ledger is locked; if no DeepCode process is running, delete ${path}`,
        );
      await removeDeadLock(directory, path);
      await delay(10 + Math.random() * 20);
    }
    try {
      return await work();
    } finally {
      await unlink(path);
    }
  } finally {
    await unlink(pending);
  }
}
