// File snapshots — what was in a file before and after each change, so that the
// file panel's History tab, /rewind and rollback share the same data source.
// Spec: docs/DEVELOPMENT_PLAN.md §3.11 + §3.15.9
// Decision: docs/adr/0008-exact-change-records.md

import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { hashOf, known, type FileState } from '../changes/file-state.js';
import { sessionFiles } from './storage.js';

export interface Snapshot {
  filePath: string;
  capturedAt: string;
  /** Numeric projection used by thin clients; absent on older manifests. */
  capturedAtMs?: number;
  reason: string; // e.g. "pre-Edit" / "post-Edit" / "pre-Bash" / "session-start"
  hash: string;
  size: number;
  /** Sequential within the session. */
  seq: number;
  /** Canonical app-server turn that caused this snapshot, when available. */
  turnId?: string;
  /** Whether the file existed before capture; absent on legacy manifests. */
  existed?: boolean;
  /** Absolute path on disk where the snapshot blob is stored ('' if there is none). */
  blobPath: string;
  /**
   * 'file' (default) — one file. 'command' — a command ran here; the files it
   * changed follow, as snapshots with the same `change`. 'git' — a checkpoint
   * from an older version, which nothing restores any more.
   */
  kind?: 'file' | 'command' | 'git';
  /** For kind 'git': the commit-ish capturing the pre-command working tree. */
  gitRef?: string;
  /** Shared by all snapshots of one tool call. Absent on older manifests. */
  change?: string;
  /** Permission bits. Absent on older manifests. */
  mode?: number;
  /** A symbolic link; the blob holds where it leads. */
  link?: boolean;
  /** Why the content is not here. For a command: why its changes are not known. */
  unknown?: string;
  /** Another command was running here, and either may have made this change. */
  shared?: boolean;
  /** For a command: how many files it changed. */
  files?: number;
  /** For a command: afterwards another commit or branch was checked out. */
  moved?: boolean;
}

/** Where a snapshot belongs. */
interface Origin {
  sessionsRoot: string;
  sessionId: string;
  turnId?: string;
  change?: string;
}

export function snapshotsDirFor(sessionsRoot: string, sessionId: string): string {
  return sessionFiles(sessionsRoot, sessionId).snapshotsDir;
}

/** Capture the current state of a file as a snapshot. */
export async function captureSnapshot(
  args: Origin & {
    cwd: string;
    filePath: string;
    reason: string;
    /** The next free one if left out. */
    seq?: number;
  },
): Promise<Snapshot> {
  const absPath = isAbsolute(args.filePath) ? args.filePath : resolve(args.cwd, args.filePath);
  let state: FileState;
  try {
    const content = await fs.readFile(absPath);
    state = known('file', (await fs.stat(absPath)).mode & 0o777, content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // The file doesn't exist yet: an empty snapshot, so that a diff still works.
    state = { type: 'absent' };
  }
  const [snapshot] = await appendSnapshots(args, [
    { filePath: absPath, reason: args.reason, state, ...(args.seq && { seq: args.seq }) },
  ]);
  return snapshot!;
}

export interface FileChange {
  filePath: string;
  before: FileState;
  after: FileState;
  shared?: boolean;
}

/** Record what one command did: first the command, then two snapshots per file. */
export async function recordCommand(
  args: Origin & {
    tool: string;
    cwd: string;
    startedAtMs: number;
    files: FileChange[];
    unknown?: string;
    moved?: boolean;
  },
): Promise<Snapshot> {
  const { tool, startedAtMs: capturedAtMs } = args;
  const [command] = await appendSnapshots(args, [
    {
      filePath: resolve(args.cwd),
      reason: `pre-${tool}`,
      capturedAtMs,
      state: { type: 'absent' },
      extra: {
        kind: 'command',
        files: args.files.length,
        ...(args.unknown !== undefined && { unknown: args.unknown }),
        ...(args.moved && { moved: true }),
      },
    },
    ...args.files.flatMap(({ filePath, before, after, shared }) => {
      const extra = shared ? { shared } : {};
      return [
        { filePath, reason: `pre-${tool}`, capturedAtMs, state: before, extra },
        { filePath, reason: `post-${tool}`, state: after, extra },
      ];
    }),
  ]);
  return command!;
}

/** Record what a rollback did to one or more files. */
export async function recordFiles(
  args: Origin & { reason: string; files: FileChange[] },
): Promise<Snapshot[]> {
  return appendSnapshots(
    args,
    (['pre', 'post'] as const).flatMap((when) =>
      args.files.map(({ filePath, before, after }) => ({
        filePath,
        reason: `${when}-${args.reason}`,
        state: when === 'pre' ? before : after,
      })),
    ),
  );
}

interface NewSnapshot {
  filePath: string;
  reason: string;
  state: FileState;
  capturedAtMs?: number;
  seq?: number;
  extra?: Partial<Snapshot>;
}

/** Sub-agents write next to each other, and every snapshot needs its own number. */
const queues = new Map<string, Promise<unknown>>();

function appendSnapshots(origin: Origin, items: NewSnapshot[]): Promise<Snapshot[]> {
  const dir = snapshotsDirFor(origin.sessionsRoot, origin.sessionId);
  const work = (queues.get(dir) ?? Promise.resolve()).then(() => append(dir, origin, items));
  const settled = work.catch(() => undefined);
  queues.set(dir, settled);
  void settled.then(() => {
    if (queues.get(dir) === settled) queues.delete(dir);
  });
  return work;
}

async function append(dir: string, origin: Origin, items: NewSnapshot[]): Promise<Snapshot[]> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let next = 1 + (await listSnapshots(origin)).reduce((max, { seq }) => Math.max(max, seq), 0);
  const snapshots: Snapshot[] = [];
  for (const { state, seq = next, capturedAtMs = Date.now(), extra, ...item } of items) {
    next = Math.max(next, seq + 1);
    const content = 'bytes' in state ? state.bytes : Buffer.alloc(0);
    const hash = hashOf(content);
    const stored = state.type !== 'unknown' && extra?.kind !== 'command';
    const capturedAt = new Date(capturedAtMs).toISOString();
    const ts = capturedAt.replace(/[-:.]/g, '').slice(0, 15);
    const blobPath = stored ? join(dir, `${String(seq).padStart(5, '0')}-${ts}-${hash}.blob`) : '';
    if (stored) await fs.writeFile(blobPath, content, { mode: 0o600 });
    snapshots.push({
      ...item,
      capturedAt,
      capturedAtMs,
      hash: stored ? hash : '',
      size: content.byteLength,
      seq,
      ...(origin.turnId ? { turnId: origin.turnId } : {}),
      ...(origin.change ? { change: origin.change } : {}),
      existed: state.type !== 'absent',
      ...('mode' in state ? { mode: state.mode } : {}),
      ...(state.type === 'link' ? { link: true } : {}),
      ...(state.type === 'unknown' ? { unknown: state.reason } : {}),
      blobPath,
      ...extra,
    });
  }
  // A line that was cut off, by a full disk for example, must not take this one along.
  const manifest = join(dir, 'manifest.jsonl');
  const lines = snapshots.map((snapshot) => `${JSON.stringify(snapshot)}\n`).join('');
  await fs.appendFile(manifest, ((await endsInLine(manifest)) ? '' : '\n') + lines, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return snapshots;
}

async function endsInLine(path: string): Promise<boolean> {
  let file;
  try {
    file = await fs.open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  try {
    const { size } = await file.stat();
    if (!size) return true;
    const last = Buffer.alloc(1);
    await file.read(last, 0, 1, size - 1);
    return last[0] === 10;
  } finally {
    await file.close();
  }
}

export async function listSnapshots(args: {
  sessionsRoot: string;
  sessionId: string;
}): Promise<Snapshot[]> {
  const manifestPath = join(snapshotsDirFor(args.sessionsRoot, args.sessionId), 'manifest.jsonl');
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return raw.split('\n').flatMap((line) => {
    try {
      const snapshot = JSON.parse(line) as Snapshot;
      return Number.isSafeInteger(snapshot.seq) && typeof snapshot.filePath === 'string'
        ? [snapshot]
        : [];
    } catch {
      // One damaged line used to make every further edit in the session fail.
      return [];
    }
  });
}

/** The content of a snapshot, checked against its manifest. */
export async function readSnapshot(snapshot: Snapshot, directory: string): Promise<FileState> {
  if (snapshot.unknown !== undefined) return { type: 'unknown', reason: snapshot.unknown };
  if (snapshot.existed === false) return { type: 'absent' };
  if (snapshot.existed === undefined && !snapshot.size)
    return { type: 'unknown', reason: 'an older version did not record whether it existed' };
  const base = await fs.realpath(directory);
  if (dirname(await fs.realpath(snapshot.blobPath)) !== base)
    throw new Error('the snapshot is outside the session');
  const bytes = await fs.readFile(snapshot.blobPath);
  if (bytes.length !== snapshot.size || hashOf(bytes) !== snapshot.hash)
    throw new Error(`snapshot integrity check failed: ${snapshot.filePath}`);
  return known(snapshot.link ? 'link' : 'file', snapshot.mode ?? 0o644, bytes);
}

/** A new id for one tool call; those of providers can repeat. */
export function newChangeId(): string {
  return randomUUID();
}
