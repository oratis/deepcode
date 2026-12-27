// What each session is, and whether this DeepCode can go on with it. Reads and
// checks everything a session has, and changes nothing.
// Docs: docs/conversations.md

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { legacySource, planImport } from './importer.js';
import { projectJournal } from './journal.js';
import type { SessionManager } from './manager.js';
import { identify, readMessages, type SessionMeta } from './storage.js';

/**
 * - `ready`: read and continued.
 * - `old`: from before 0.5. Taken over with the next message, or by an import.
 * - `view-only`: can be shown, and not continued. `problem` says why.
 * - `unreadable`: damaged, or written by a newer DeepCode.
 */
export type SessionState = 'ready' | 'old' | 'view-only' | 'unreadable';

export interface SessionReport {
  id: string;
  state: SessionState;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  messages?: number;
  bytes?: number;
  /** For `ready`: where it was imported from, if it was, and whether that is as it was then. */
  imported?: { format: string; sha256: string; since: 'unchanged' | 'changed' | 'gone' };
  /** For `old`: what an import cannot bring, as the old files never had it. */
  missing?: string[];
  /** For the last two, and for a session whose earlier versions of files are damaged. */
  problem?: string;
}

const about = ({ title, cwd, updatedAt }: SessionMeta) => ({ title, cwd, updatedAt });

/** Undefined for one that was deleted, or was never there. */
export async function inspectSession(
  manager: SessionManager,
  id: string,
): Promise<SessionReport | undefined> {
  const journal = manager.journal(id);
  try {
    const events = await journal.read();
    if (!events) return await inspectOld(manager, id);
    const { meta, messages, deleted } = projectJournal(events);
    if (deleted) return undefined;
    const origin = events.find(({ type }) => type === 'session.imported')?.payload;
    const damaged = await damagedSnapshots(manager, id);
    const stopped = events.some(({ type }) => type === 'session.quarantined');
    const problem = stopped
      ? 'A command of it could not be stopped for sure. Go on in a new session'
      : damaged && `${damaged} earlier version(s) of files are damaged`;
    return {
      id,
      state: stopped ? 'view-only' : 'ready',
      ...(meta && about(meta)),
      messages: messages.length,
      bytes: JSON.stringify(events).length,
      ...(origin && {
        imported: {
          format: String(origin.format),
          sha256: String(origin.sourceHash),
          since: await since(manager, id, String(origin.sourceHash)),
        },
      }),
      ...(problem && { problem }),
    };
  } catch (error) {
    return { id, state: 'unreadable', problem: (error as Error).message };
  }
}

async function inspectOld(manager: SessionManager, id: string): Promise<SessionReport | undefined> {
  const meta = await identify(manager.root, id);
  if (!meta) return undefined;
  // Without this nothing can be shown of it.
  const messages = await readMessages(manager.root, id);
  const report = { id, ...about(meta), messages: messages.length };
  try {
    const plan = (await planImport(manager.root, manager.journal(id)))!;
    return { ...report, state: 'old', bytes: plan.source.bytes, missing: plan.missing };
  } catch (error) {
    return { ...report, state: 'view-only', problem: (error as Error).message };
  }
}

/** Whether an older DeepCode went on with its own copy after the import. */
async function since(manager: SessionManager, id: string, sha256: string) {
  const { files, ...now } = await legacySource(manager.root, id);
  if (!files.length) return 'gone';
  return now.sha256 === sha256 ? 'unchanged' : 'changed';
}

async function damagedSnapshots(manager: SessionManager, id: string): Promise<number> {
  const checked = await Promise.all(
    (await manager.snapshots(id)).map(async ({ blobPath, hash, link }) => {
      if (!blobPath || link) return true;
      const content = await readFile(blobPath).catch(() => undefined);
      return (
        content !== undefined &&
        createHash('sha256').update(content).digest('hex').slice(0, 16) === hash
      );
    }),
  );
  return checked.filter((fine) => !fine).length;
}

/**
 * All of them, the newest first.
 *
 * @param threads Where DeepCode 0.2 to 0.4 kept its picture of each thread.
 */
export async function inspectSessions(
  manager: SessionManager,
  threads?: string,
): Promise<SessionReport[]> {
  const unreadable: string[] = [];
  const { old, journals } = await manager.stored((id) => unreadable.push(id));
  const pictures = threads
    ? (await readdir(threads).catch(() => []))
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
    : [];
  const ids = new Set([...journals, ...old.map(({ id }) => id), ...unreadable, ...pictures]);
  const reports: SessionReport[] = [];
  for (const id of ids) {
    const report = await inspectSession(manager, id);
    if (report) reports.push(report);
    // Of a deleted session a picture can be left. It must not come back.
    else if (pictures.includes(id) && !(await manager.journal(id).read()))
      reports.push(await inspectPicture(join(threads!, `${id}.json`), id));
  }
  return reports.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

async function inspectPicture(path: string, id: string): Promise<SessionReport> {
  try {
    const thread = JSON.parse(await readFile(path, 'utf8')) as SessionMeta;
    const problem = 'Only what was shown of it is left, and not what the model needs to go on';
    return { id, state: 'view-only', ...about(thread), problem };
  } catch (error) {
    return { id, state: 'unreadable', problem: (error as Error).message };
  }
}
