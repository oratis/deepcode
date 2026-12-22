import { randomUUID } from 'node:crypto';
import { linkSync, unlinkSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withDirectoryLock } from './lock.js';

// Above any real process id on macOS and Linux.
const DEAD_PID = 99_999_999;
const owner = (pid: number) => ({ token: randomUUID(), pid, host: hostname() });

let directory: string;
let path: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dc-lock-'));
  path = join(directory, 'lock');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it('takes over from a dead owner', async () => {
  await writeFile(path, JSON.stringify(owner(DEAD_PID)));
  expect(await withDirectoryLock(directory, async () => 'inside')).toBe('inside');
  expect(await readdir(directory)).not.toContain('lock');
});

it('does not remove a lock that changed hands while it was being checked', async () => {
  const first = owner(DEAD_PID);
  const second = owner(process.pid);
  await writeFile(path, JSON.stringify(first));
  const pending = join(directory, 'second');
  await writeFile(pending, JSON.stringify(second));
  const kill = process.kill.bind(process);
  let swapped = false;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === first.pid && !swapped) {
      swapped = true;
      unlinkSync(path); // The first owner releases, then exits.
      linkSync(pending, path); // The second one acquires.
    }
    return kill(pid, signal);
  });

  const work = vi.fn(async () => undefined);
  await expect(withDirectoryLock(directory, work, 200)).rejects.toThrow('locked');
  expect(swapped).toBe(true);
  expect(work).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(second);

  // The wrong marker is gone, and the lock works once the second owner is done.
  expect(await readdir(directory)).not.toContain(`lock.dead.${first.token}`);
  unlinkSync(path);
  expect(await withDirectoryLock(directory, async () => 'inside')).toBe('inside');
});

it.each([
  ['alive', () => owner(process.pid)],
  ['on another machine', () => ({ ...owner(DEAD_PID), host: 'elsewhere' })],
  ['unreadable', () => 'not an owner'],
])('waits, then gives up, when the owner is %s', async (_name, held) => {
  const content = JSON.stringify(held());
  await writeFile(path, content);
  await expect(withDirectoryLock(directory, async () => 'no', 100)).rejects.toThrow('locked');
  expect(await readFile(path, 'utf8')).toBe(content);
});
