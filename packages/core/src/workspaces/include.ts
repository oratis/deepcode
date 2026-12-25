// `.worktreeinclude` — ignored files a new workspace needs, such as `.env`.
//
// The list comes from the repository, so each entry is treated as hostile: it
// may only name a regular file inside the repository, reached without passing
// through a symbolic link on either side. Git must ignore it in both checkouts;
// otherwise a copied secret would show up as a new file to commit.

import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { git } from './git.js';

export const INCLUDE_FILE = '.worktreeinclude';
/** macOS: fail if any part of the path is a symbolic link. */
const O_NOFOLLOW_ANY = 0x20000000;
export const INCLUDE_LIMITS = { entries: 200, totalBytes: 50 * 1024 * 1024 };

export interface IncludeResult {
  copied: string[];
  /** Entries that exist but were not copied, with the reason. */
  refused: Array<{ path: string; reason: string }>;
}

export async function copyIncludedFiles(
  source: string,
  target: string,
  limits = INCLUDE_LIMITS,
): Promise<IncludeResult> {
  const result: IncludeResult = { copied: [], refused: [] };
  const refuse = (path: string, reason: string) => void result.refused.push({ path, reason });

  const list = await plainFile(source, INCLUDE_FILE);
  if (list === 'missing') return result;
  if (typeof list === 'string' || list.size > 64 * 1024) {
    refuse(INCLUDE_FILE, 'not a small regular file');
    return result;
  }
  const file = await openInside(source, INCLUDE_FILE);
  const lines = (await file.readFile('utf8').finally(() => file.close()))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const entries = [...new Set(lines)];
  if (entries.length > limits.entries)
    refuse(INCLUDE_FILE, `only the first ${limits.entries} entries are used`);

  const present: string[] = [];
  for (const entry of entries.slice(0, limits.entries)) {
    if (!isLiteralInside(entry)) {
      refuse(entry, 'not a path inside the repository');
      continue;
    }
    const found = await plainFile(source, entry);
    if (found === 'missing') continue;
    if (typeof found === 'string') refuse(entry, found);
    else present.push(entry);
  }
  const [here, there] = [await ignored(source, present), await ignored(target, present)];

  let budget = limits.totalBytes;
  for (const entry of present) {
    if (!here.has(entry) || !there.has(entry)) {
      refuse(entry, 'not ignored by Git');
      continue;
    }
    let from: FileHandle | undefined;
    try {
      from = await openInside(source, entry);
      const { size, mode } = await from.stat();
      if (size > budget) {
        refuse(entry, 'over the size limit');
        continue;
      }
      if (!(await safeParent(target, entry))) {
        refuse(entry, 'its folder is a symbolic link in the workspace');
        continue;
      }
      const to = await createInside(target, entry, mode & 0o777);
      try {
        await to.writeFile(await from.readFile());
      } finally {
        await to.close();
      }
      budget -= size;
      result.copied.push(entry);
    } catch (error) {
      refuse(entry, (error as NodeJS.ErrnoException).code ?? (error as Error).message);
    } finally {
      await from?.close();
    }
  }
  return result;
}

/** A literal relative path: no traversal, no `.git`, no pathspec magic. */
function isLiteralInside(entry: string): boolean {
  return (
    !/^[:~]|\\|\p{Cc}/u.test(entry) &&
    entry.split('/').every((part) => part && !/^(\.{1,2}|\.git)$/i.test(part))
  );
}

/** Stat `entry` one component at a time so no symbolic link is followed. */
async function plainFile(root: string, entry: string): Promise<{ size: number } | string> {
  const parts = entry.split('/');
  for (let depth = 1; ; depth++) {
    let stats;
    try {
      stats = await lstat(join(root, ...parts.slice(0, depth)));
    } catch {
      return 'missing';
    }
    if (stats.isSymbolicLink()) return 'a symbolic link';
    if (depth === parts.length) return stats.isFile() ? stats : 'not a regular file';
  }
}

/**
 * Open a file that `plainFile` accepted. A command running in the repository can
 * swap a folder for a link after that check, so the open itself must not follow
 * one: macOS has a flag for it, Linux tells afterwards which file was opened.
 * `root` is resolved.
 */
export async function openInside(root: string, entry: string): Promise<FileHandle> {
  const path = join(root, entry);
  const noFollow = process.platform === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  // Without O_NONBLOCK, a pipe put in its place would wait for a writer.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
  const elsewhere =
    process.platform === 'linux' && (await readlink(`/proc/self/fd/${file.fd}`)) !== path;
  if (!elsewhere && (await file.stat()).isFile()) return file;
  await file.close();
  throw new Error('it changed while being copied');
}

/** Create a file whose folders `safeParent` accepted, on the same terms. */
export async function createInside(root: string, entry: string, mode: number): Promise<FileHandle> {
  const path = join(root, entry);
  const create = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  if (process.platform !== 'linux')
    return open(path, process.platform === 'darwin' ? create | O_NOFOLLOW_ANY : create, mode);
  // Afterwards would be too late here, so hold on to the folder and name the file through it.
  const folder = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const held = `/proc/self/fd/${folder.fd}`;
    if ((await readlink(held)) !== dirname(path)) throw new Error('it changed while being copied');
    return await open(`${held}/${basename(path)}`, create, mode);
  } finally {
    await folder.close();
  }
}

/** Create the parent folders of `entry`, refusing any that is a link. */
async function safeParent(root: string, entry: string): Promise<boolean> {
  const parts = dirname(entry).split('/');
  if (parts[0] === '.') return true;
  for (let depth = 1; depth <= parts.length; depth++) {
    const folder = join(root, ...parts.slice(0, depth));
    await mkdir(folder).catch(() => undefined);
    if (!(await lstat(folder)).isDirectory()) return false;
  }
  return true;
}

async function ignored(cwd: string, entries: string[]): Promise<Set<string>> {
  if (!entries.length) return new Set();
  // Exit 1 means none are ignored; any other failure also copies nothing.
  const output = await git(cwd, ['check-ignore', '-z', '--stdin'], {
    input: entries.join('\0'),
  }).catch(() => '');
  return new Set(output.split('\0'));
}
