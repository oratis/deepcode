// A session whose changes are recorded, for the tests next to this file.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { SessionManager } from '../sessions/manager.js';
import type { Snapshot } from '../sessions/snapshots.js';
import { fixture, type Fixture } from './fixture.test-util.js';
import { ChangeRecorder, type RecordedChange } from './recorder.js';
import { planRollbackOf, type RollbackPlan, type RollbackSelection } from './rollback.js';

export interface Records extends Fixture {
  manager: SessionManager;
  sessionId: string;
  read(path: string): Promise<string>;
  /** Write a file as the user would, creating its folder. */
  write(path: string, text: string | Buffer): Promise<void>;
  /** Have a command do something. */
  command(work: () => unknown, turnId?: string, cwd?: string): Promise<RecordedChange>;
  /** Have the Write tool write a file. */
  edit(path: string, text: string, turnId?: string): Promise<RecordedChange>;
  /** `path: before -> after` for each recorded file, without the repository's path. */
  recorded(change: RecordedChange): Promise<Record<string, string>>;
  plan(select: RollbackSelection, file?: string): Promise<RollbackPlan>;
}

export async function records(): Promise<Records> {
  const base = await fixture();
  const { repo, data } = base;
  const manager = new SessionManager({ root: join(data, 'sessions') });
  const { id: sessionId } = await manager.create(repo);
  const recorders = new Map<string, ChangeRecorder>();
  const recorder = (turnId: string, cwd: string) => {
    const key = `${turnId} ${cwd}`;
    const found = recorders.get(key) ?? new ChangeRecorder(cwd, { manager, id: sessionId, turnId });
    recorders.set(key, found);
    return found;
  };
  const describe = async (row: Snapshot | undefined): Promise<string> => {
    if (!row) return 'nothing recorded';
    if (row.unknown !== undefined) return `(${row.unknown})`;
    if (row.existed === false) return 'absent';
    const text = JSON.stringify(await readFile(row.blobPath, 'utf8'));
    const program = !row.link && (row.mode ?? 0) & 0o100 ? '*' : '';
    return `${row.link ? '@' : ''}${text}${program}`;
  };
  return {
    ...base,
    manager,
    sessionId,
    read: (path) => readFile(join(repo, path), 'utf8'),
    async write(path, text) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    },
    async command(work, turnId = 'turn-1', cwd = repo) {
      const open = (await recorder(turnId, cwd).start('Bash', { command: 'some command' }))!;
      await work();
      return open.finish();
    },
    async edit(path, text, turnId = 'turn-1') {
      const input = { file_path: join(repo, path), content: text };
      const open = (await recorder(turnId, repo).start('Write', input))!;
      await mkdir(dirname(input.file_path), { recursive: true });
      await writeFile(input.file_path, text);
      return open.finish();
    },
    async recorded({ id }) {
      const rows = (await manager.snapshots(sessionId)).filter(
        (row) => row.change === id && row.kind !== 'command',
      );
      const result: Record<string, string> = {};
      for (const row of rows.filter(({ reason }) => reason.startsWith('pre-'))) {
        const after = rows.find(
          ({ filePath, reason }) => filePath === row.filePath && reason.startsWith('post-'),
        );
        result[row.filePath.slice(repo.length + 1)] =
          `${await describe(row)} -> ${await describe(after)}`;
      }
      return result;
    },
    plan: (select, file) =>
      planRollbackOf({
        ...{ manager, sessionId, cwd: repo, select },
        ...(file && { file: join(repo, file) }),
      }),
    async remove() {
      await base.remove();
      await rm(data, { recursive: true, force: true });
    },
  };
}
