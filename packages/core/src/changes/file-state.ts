// What is at a path in the workspace, and putting something else there.
// Decision: docs/adr/0008-exact-change-records.md
//
// Commands leave behind whatever they like: pipes that never end, links that
// lead out of the workspace. Neither is followed here, for reading or writing.

import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  chmod,
  link as hardLink,
  lstat,
  mkdir,
  open,
  readlink,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type FileState =
  | { type: 'absent' }
  /** The content of a link is where it leads. */
  | { type: 'file' | 'link'; mode: number; hash: string; bytes: Buffer }
  | { type: 'unknown'; reason: string };

export type KnownFileState = Exclude<FileState, { type: 'unknown' }>;

/** Larger files are noticed when they change, but their content isn't kept. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

const TOO_LARGE = 'it is larger than 16 MB';

export function unknown(reason: string): FileState {
  return { type: 'unknown', reason };
}

export function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

export function known(type: 'file' | 'link', mode: number, bytes: Buffer): FileState {
  return { type, mode, hash: hashOf(bytes), bytes };
}

/** What identifies the content of a path without keeping it. */
export interface FileMark {
  type: 'absent' | 'file' | 'link' | 'unknown';
  hash?: string;
  /** Not recorded by older versions. */
  mode?: number;
}

/** Never true for what isn't known. Of the permissions, Git keeps only one. */
export function same(a: FileMark, b: FileMark): boolean {
  if (a.type === 'unknown' || a.type !== b.type) return false;
  if (a.type === 'absent') return true;
  const executable = (mode: number) => (mode & 0o100) !== 0;
  return (
    a.hash !== undefined &&
    a.hash === b.hash &&
    (a.type === 'link' ||
      a.mode === undefined ||
      b.mode === undefined ||
      executable(a.mode) === executable(b.mode))
  );
}

/** Whether every folder on the way from `root` to `path` is one, and not a link. */
async function reachable(root: string, path: string): Promise<boolean> {
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    const stats = await lstat(join(root, parent)).catch(() => undefined);
    if (!stats?.isDirectory()) return false;
  }
  return true;
}

export async function statPath(root: string, path: string): Promise<BigIntStats | undefined> {
  if (!(await reachable(root, path))) return undefined;
  try {
    return await lstat(join(root, path), { bigint: true });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** `root` is a real path, and `path` starts there. */
export async function readState(root: string, path: string): Promise<FileState> {
  try {
    const stats = await statPath(root, path);
    if (!stats) return { type: 'absent' };
    const mode = Number(stats.mode) & 0o777;
    const absolute = join(root, path);
    if (stats.isSymbolicLink())
      return known('link', mode, await readlink(absolute, { encoding: 'buffer' }));
    if (stats.isDirectory()) return unknown('there is a folder in its place');
    if (!stats.isFile()) return unknown('it is not a regular file');
    if (stats.size > MAX_FILE_BYTES) return unknown(TOO_LARGE);
    // It can be replaced at any moment, so what was opened is looked at again.
    const file = await open(
      absolute,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const opened = await file.stat();
      if (!opened.isFile()) return unknown('it is not a regular file');
      const buffer = Buffer.alloc(Math.min(opened.size, MAX_FILE_BYTES) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_FILE_BYTES) return unknown(TOO_LARGE);
      if (length === buffer.length) return unknown('it was still being written');
      return known('file', opened.mode & 0o777, buffer.subarray(0, length));
    } finally {
      await file.close();
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return { type: 'absent' };
    return unknown(`it can't be read (${code ?? (error as Error).message})`);
  }
}

/** The file is not what the caller thinks it is. Nothing was written. */
export class FileChangedError extends Error {}

/**
 * Put `next` where `current` is, if that is still what is there.
 *
 * The new content goes to a file next to the old one and then takes its place,
 * so nobody sees half of it. Node.js can't do the last look and the replacement
 * in one step. As with the Write tool, a program that is running at that very
 * moment can get in between.
 */
export async function replaceState(
  root: string,
  path: string,
  current: KnownFileState,
  next: KnownFileState,
): Promise<void> {
  const target = join(root, path);
  if (next.type !== 'absent') await makeParents(root, path);
  const verify = async () => {
    if (!same(await readState(root, path), current))
      throw new FileChangedError(`${path} has changed`);
    if (!(await reachable(root, path)) && next.type !== 'absent')
      throw new FileChangedError(`the folder of ${path} is a link`);
    const stats = await lstat(target).catch(() => undefined);
    // The other names of the file would keep the old content, or lose theirs.
    if (stats?.isFile() && stats.nlink > 1)
      throw new FileChangedError(`${path} is hard-linked to another file`);
    return stats;
  };
  const stats = await verify();
  if (next.type === 'absent') {
    if (stats) await unlink(target);
    return;
  }
  const temporary = join(dirname(target), `.deepcode-${randomUUID()}`);
  try {
    if (next.type === 'link') await symlink(next.bytes, temporary);
    else {
      await writeFile(temporary, next.bytes, { flag: 'wx', mode: 0o600 });
      await chmod(temporary, permissions(stats?.isFile() ? stats.mode : undefined, next.mode));
    }
    await verify();
    if (current.type === 'absent') {
      // Unlike a rename, this fails if there is something by now.
      const make = next.type === 'link' ? symlink(next.bytes, target) : hardLink(temporary, target);
      await make.catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new FileChangedError(`${path} exists again`);
        // Some file systems have no hard links.
        return rename(temporary, target);
      });
    } else await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/** The file keeps its own permissions, except for being a program. */
function permissions(present: number | undefined, wanted: number): number {
  if (present === undefined) return wanted & 0o777;
  if (wanted & 0o100) return (present | ((present & 0o444) >> 2)) & 0o777;
  return present & 0o666;
}

async function makeParents(root: string, path: string): Promise<void> {
  const missing: string[] = [];
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) missing.push(parent);
  for (const parent of missing.reverse()) {
    const folder = join(root, parent);
    await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(folder)).isDirectory())
      throw new FileChangedError(`${parent} is not a folder any more`);
  }
}
