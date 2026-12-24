import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** Far above any file Git keeps for itself, far below what would hurt. */
const LIMIT = 16 * 1024 * 1024;

/**
 * The text of a regular file, or nothing if it can't be read or is something else.
 *
 * For files a repository or a sandboxed command may have put there: opening a
 * pipe waits for a writer, and a link to `/dev/zero` never ends. Synchronous, and
 * still safe with a file that is replaced or grows meanwhile.
 */
export function readPlainFile(path: string): string | undefined {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.size > LIMIT) return undefined;
    const buffer = Buffer.alloc(stats.size);
    return buffer.toString('utf8', 0, readSync(file, buffer, 0, stats.size, 0));
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
