// The processes that one command left behind, known by their group.

import { execFile, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  try {
    if (process.platform === 'win32') return child.kill(signal);
    return process.kill(-child.pid!, signal);
  } catch {
    return false;
  }
}

/**
 * End the group that `child` leads. Resolves when nothing of it runs any more:
 * the group may outlive its leader, so that is what is watched.
 */
export async function endGroup(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.pid === undefined) return;
  const deadline = Date.now() + graceMs;
  if (!signalGroup(child, 'SIGTERM')) return;
  while (signalGroup(child, 0) && Date.now() < deadline) await delay(20);
  if (!signalGroup(child, 'SIGKILL')) return;
  // Killed is not yet gone. Nothing can refuse this one, so it is not long.
  for (const end = Date.now() + 500; signalGroup(child, 0) && Date.now() < end;) await delay(10);
}

/** How many processes are in the group. None if that can't be found out. */
export function groupSize(leader: number): Promise<number> {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pgid='], { maxBuffer: 16_000_000 }, (error, stdout) => {
      if (error) return resolve(0);
      resolve(stdout.split('\n').filter((line) => Number(line) === leader).length);
    });
  });
}
