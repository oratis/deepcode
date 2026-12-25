// Turns filesystem.denyRead and filesystem.denyWrite into bwrap mounts.
//
// bwrap has no deny rules: a path is readable or writable because something
// mounted it. A denial is therefore one more mount on top, either the path bound
// read-only onto itself or something empty in its place. It holds only if
//
//   · nothing mounted afterwards covers it again, and
//   · no directory above it can be renamed, which would leave the denied path
//     free for a replacement. A mount point can't be renamed, so the directories
//     in between are "pinned": bound onto themselves.
//
// Both callers add to one set of binds, because separate lists would hide each
// other: a pin mounted after a read-only bind below it makes that writable again.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

export type BindFlag = '--bind-try' | '--ro-bind-try' | '--ro-bind';

/** Mount point → how it is bound onto itself. */
export type Binds = Map<string, BindFlag>;

export interface Denial {
  /** Absolute, with links resolved. */
  path: string;
  /** Written with a trailing slash. Only matters if the path doesn't exist. */
  directory: boolean;
  /** Built in, not configured: an allow for something inside it still counts. */
  builtin?: boolean;
  /** A folder on the way couldn't be entered, so `path` may not be all of it. */
  locked?: boolean;
}

/** `entry` is a path as written in settings; `toPath` makes it absolute. */
export function denial(entry: string, toPath: (entry: string) => string): Denial {
  const path = toPath(entry);
  return {
    path: followLinks(path),
    directory: entry.endsWith('/'),
    locked: errorAt(path) === 'EACCES',
  };
}

/** Keep `path`, and every directory between it and a writable root, in place. */
export function pin(binds: Binds, path: string, writable: string[]): void {
  for (let p = path; writable.some((root) => p !== root && contains(root, p)); p = dirname(p))
    if (!binds.has(p) && !isLink(p)) binds.set(p, '--bind-try');
}

/**
 * Make `denials` read-only wherever a writable root exposes them.
 *
 * Only there: a bind also makes its path visible, so a denial for something the
 * command can't see anyway would reveal it.
 */
export function addDenyWrite(binds: Binds, denials: Denial[], writable: string[]): void {
  for (const denied of denials) {
    const { path, directory } = denied;
    for (const root of writable) {
      const at = real(root);
      if (!at) continue;
      if (contains(path, at)) {
        binds.set(root, '--ro-bind');
      } else if (contains(at, path)) {
        isPresent(denied, writable);
        const held = join(root, relative(at, ensureExists(path, directory)));
        pin(binds, dirname(held), writable);
        binds.set(held, '--ro-bind');
      }
    }
  }
}

/**
 * Arguments that hide `denials` wherever a mount exposes them, for use after
 * every other mount. Adds the pins they need to `binds`.
 */
export function denyReadArgs(
  binds: Binds,
  denials: Denial[],
  visible: string[],
  writable: string[],
): string[] {
  const hidden = new Set<string>();
  for (const denied of denials) {
    const { path, builtin } = denied;
    for (const root of visible) {
      const at = real(root);
      if (!at) continue;
      if (contains(path, at)) {
        if (!builtin) hidden.add(root);
      } else if (contains(at, path) && isPresent(denied, writable)) {
        const mountPoint = join(root, relative(at, path));
        pin(binds, dirname(mountPoint), writable);
        hidden.add(mountPoint);
      }
    }
  }
  return (
    [...hidden]
      .sort()
      // The empty directory is read-only, so nothing can be mounted inside it.
      .filter((path, i, all) => !all.slice(0, i).some((above) => contains(above, path)))
      .flatMap((path) =>
        isDirectory(path)
          ? ['--tmpfs', path, '--remount-ro', path]
          : // bwrap mounts without device access, so opening this is refused.
            ['--ro-bind', '/dev/null', path],
      )
  );
}

/** Parents first: a bind hides whatever was mounted below it earlier. */
export function bindArgs(binds: Binds): string[] {
  const sealed = [...binds].filter(([, flag]) => flag !== '--bind-try').map(([path]) => path);
  return (
    [...binds]
      // A pin inside something read-only would make that part writable again.
      .filter(([path, flag]) => flag !== '--bind-try' || !sealed.some((p) => contains(p, path)))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([path, flag]) => [flag, path, path])
  );
}

export function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

export function real(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether there is anything to deny yet.
 *
 * Throws if a command may be hiding it: one that takes away access to a folder
 * makes everything in it look missing, and the next one can give access back.
 */
function isPresent({ path, locked }: Denial, writable: string[]): boolean {
  const error = errorAt(path);
  if (!locked && error !== 'EACCES') return error === undefined;
  let folder = dirname(path);
  while (errorAt(folder)) folder = dirname(folder);
  // Only its owner can give access back, and only through a writable mount.
  const canUnlock =
    statSync(folder).uid === process.getuid?.() &&
    writable.some((root) => contains(real(root) ?? root, folder));
  if (canUnlock)
    throw new Error(
      `EACCES: the sandbox can't protect '${path}' because '${folder}' can't be entered. Restore access to that folder, for example with chmod u+rwx.`,
    );
  return false;
}

/** Why there is nothing to be found at `path`, or undefined if there is. */
function errorAt(path: string): string | undefined {
  try {
    statSync(path);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unknown';
  }
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** Where `path` leads, whether or not there is anything there yet. */
function followLinks(path: string, hops = 40): string {
  const existing = real(path);
  if (existing) return existing;
  const parent = dirname(path);
  if (parent === path) return path;
  const entry = join(followLinks(parent, hops), basename(path));
  return hops > 0 && isLink(entry)
    ? followLinks(resolve(dirname(entry), readlinkSync(entry)), hops - 1)
    : entry;
}

/**
 * bwrap can only protect what exists, so a missing path is created empty. If
 * that fails, the nearest thing above it that does exist is returned instead:
 * whatever stopped us here might not stop the command.
 */
function ensureExists(path: string, directory: boolean): string {
  if (!existsSync(path)) {
    try {
      mkdirSync(directory ? path : dirname(path), { recursive: true });
      if (!directory) writeFileSync(path, '', { flag: 'wx' });
    } catch {
      // Handled below.
    }
  }
  let nearest = path;
  while (!existsSync(nearest)) nearest = dirname(nearest);
  return nearest;
}
