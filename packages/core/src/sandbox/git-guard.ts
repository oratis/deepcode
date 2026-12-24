// Keeps a sandboxed command from planting something Git later runs outside the
// sandbox.
//
// A workspace needs a writable git directory or `git commit` fails, but a few
// names in it decide what Git executes: `hooks`, `config` (core.fsmonitor,
// core.hooksPath, filters, aliases) and the pointers that say where those two
// are looked up. Those names stay read-only while the rest stays writable.
//
// Synchronous on purpose: the profile builders call this themselves, so no
// caller has to remember to pass the result in.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const CONTROL_NAMES = ['hooks', 'config', 'config.worktree', 'commondir', 'gitdir'];

export interface GitGuard {
  /** Git directories in which CONTROL_NAMES must not change. */
  dirs: string[];
  /** `<checkout>/.git` entries that are files or links, not directories. */
  pointers: string[];
}

/** Every git directory reachable from the writable `roots`. */
export function findGitGuard(roots: string[]): GitGuard {
  const dirs = new Set<string>();
  const pointers = new Set<string>();

  const visit = (dir: string): void => {
    if (dirs.has(dir)) return;
    dirs.add(dir);
    const linked = subdirectories(join(dir, 'worktrees')).map((name) =>
      join(dir, 'worktrees', name),
    );
    linked.forEach(visit);
    // `config` can't be changed by a command, so nothing can hide the names in it.
    for (const [, name] of (read(join(dir, 'config')) ?? '').matchAll(/^\[submodule "(.+)"\]/gm))
      for (const module of [dir, ...linked].map((d) => join(d, 'modules', name!)))
        if (isDirectory(module)) visit(module);
    visitModules(join(dir, 'modules'));
  };
  // Submodule names may contain slashes, so a directory here is a git directory,
  // a path component, or a component a command disguised as a git directory by
  // creating `config` in it. Only descending into all of them finds every one.
  const visitModules = (base: string, skip: string[] = []): void => {
    for (const name of subdirectories(base)) {
      if (skip.includes(name)) continue;
      const dir = join(base, name);
      const marked = isFile(join(dir, 'config')) || isFile(join(dir, 'HEAD'));
      if (marked) visit(dir);
      // Large, and a branch may be called `config`.
      visitModules(dir, marked ? ['objects', 'refs', 'logs'] : skip);
    }
  };

  for (const root of roots) {
    // A bare repository, also after a command has created `.git` in it or moved
    // HEAD away: `config` is the part it can't touch.
    if (
      /^\s*repositoryformatversion\b/m.test(read(join(root, 'config')) ?? '') ||
      (isFile(join(root, 'HEAD')) && isDirectory(join(root, 'objects')))
    )
      visit(root);
    const entry = join(root, '.git');
    const kind = entryAt(entry);
    if (!kind) continue;
    if (kind.isDirectory()) {
      visit(entry);
      continue;
    }
    pointers.add(entry);
    if (isDirectory(entry)) visit(realpathSync.native(entry));
    else for (const dir of pointedGitDirs(root)) visit(dir);
  }
  return { dirs: [...dirs], pointers: [...pointers] };
}

/**
 * The git directories a linked checkout needs but doesn't contain.
 *
 * In a linked worktree `.git` is a file naming `<main>/.git/worktrees/<name>`,
 * and the shared object store lives two levels up — both outside cwd. Without
 * them every git command fails in the worktrees EnterWorktree creates.
 *
 * The result becomes writable, and a sandboxed command can write a `.git` file
 * where there was none. So the target has to name this checkout in return,
 * which only something that could already write there can arrange. Directories
 * inside cwd are writable anyway; leaving them out means a link there can't be
 * swapped between this check and the mount.
 */
export function linkedGitDirs(cwd: string): string[] {
  const [gitDir, common] = pointedGitDirs(cwd);
  if (!gitDir || contains(cwd, gitDir)) return [];
  const checkout = real(cwd);
  if (common) {
    const back = read(join(gitDir, 'gitdir'));
    if (!back || real(join(real(common) ?? '', 'worktrees', basename(gitDir))) !== real(gitDir))
      return [];
    const entry = resolve(gitDir, back);
    return basename(entry) === '.git' && real(dirname(entry)) === checkout ? [gitDir, common] : [];
  }
  // A submodule records its checkout as core.worktree.
  for (const file of ['config.worktree', 'config']) {
    const worktree = /^\s*worktree\s*=\s*"?(.+?)"?\s*$/m.exec(read(join(gitDir, file)) ?? '');
    if (worktree) return real(resolve(gitDir, worktree[1]!)) === checkout ? [gitDir] : [];
  }
  return [];
}

/** The resolved control paths, whether or not they exist yet. */
function controlPaths(guard: GitGuard): string[] {
  const paths = new Set<string>();
  for (const path of guard.dirs) {
    const dir = real(path);
    if (dir) for (const name of CONTROL_NAMES) paths.add(join(dir, name));
  }
  for (const path of guard.pointers) {
    const dir = real(dirname(path));
    if (dir) paths.add(join(dir, basename(path)));
  }
  return [...paths];
}

/**
 * The same boundary for tools that write files from the host process. `target`
 * must be resolved. A name that doesn't exist yet is still spelled as given, so
 * spellings a case-insensitive volume treats as equal are compared as equal.
 */
export function isGitControlPath(target: string, roots: string[]): boolean {
  const fold = (path: string): string => path.normalize('NFKC').toLowerCase();
  return controlPaths(findGitGuard(roots)).some((path) => contains(fold(path), fold(target)));
}

/** SBPL rules. They must come last: the last matching rule wins. */
export function gitGuardRules(guard: GitGuard, quote: (path: string) => string): string[] {
  // The kernel matches resolved paths. Rules also cover names that don't exist
  // yet, hard links, swaps, and case variants on a case-insensitive volume.
  const frozen = controlPaths(guard);
  const fixed = new Set<string>();
  for (const path of frozen)
    for (let p = dirname(path); p !== dirname(p); p = dirname(p)) fixed.add(p);
  // Linked worktrees share one rule: with a rule per file, sandbox-exec took
  // seconds for a few hundred of them and refused to start with more. The names
  // are not a pattern, because `git worktree add` has to create new ones.
  const linked = new Set(
    guard.dirs
      .filter((dir) => basename(dirname(dir)) === 'worktrees' && isFile(join(dir, 'commondir')))
      .flatMap((dir) => real(dir) ?? []),
  );
  const each = (kind: string, paths: Set<string>): string =>
    [...paths].map((path) => `(${kind} "${quote(path)}")`).join(' ');
  const names = CONTROL_NAMES.join('|').replaceAll('.', '\\.');
  return [
    ...frozen
      .filter((path) => !linked.has(dirname(path)))
      .map((path) => `(deny file-write* (subpath "${quote(path)}"))`),
    ...(linked.size
      ? [
          `(deny file-write* (require-all (regex #"/worktrees/[^/]+/(${names})$") (require-any ${each('subpath', linked)})))`,
        ]
      : []),
    // Renaming a parent would leave room for a replacement with other contents.
    ...(fixed.size ? [`(deny file-write-unlink ${each('literal', fixed)})`] : []),
  ];
}

/**
 * The same boundary as bwrap binds, for directories under `writable`.
 *
 * A mount point can't be renamed, removed or replaced from inside, so parents
 * are bound onto themselves and control names bound read-only. bwrap can only
 * bind what exists: missing `hooks` and `config` files are created empty, which
 * Git ignores. A missing `commondir` can't be, because Git refuses to run with
 * an empty one — see docs/security-model.md.
 */
export function gitGuardBinds(guard: GitGuard, writable: string[]): string[] {
  const binds = new Map<string, '--bind-try' | '--ro-bind-try'>();
  const isWritable = (path: string): boolean => writable.some((root) => contains(root, path));
  const pin = (path: string): void => {
    for (let p = path; writable.some((root) => p !== root && contains(root, p)); p = dirname(p))
      if (!binds.has(p) && !isLink(p)) binds.set(p, '--bind-try');
  };

  for (const dir of guard.dirs) {
    if (!isWritable(dir)) continue;
    pin(dir);
    const linked = isFile(join(dir, 'commondir'));
    for (const name of CONTROL_NAMES) {
      const path = join(dir, name);
      const kind = entryAt(path);
      if (kind?.isSymbolicLink()) {
        // A link can't be a mount point. If it leads out of the workspace,
        // replacing it would be the escape, so the whole directory is sealed.
        if (!isWritable(real(path) ?? '')) binds.set(dir, '--ro-bind-try');
        continue;
      }
      if (!kind && !createEmpty(path, name, linked)) continue;
      binds.set(path, '--ro-bind-try');
    }
  }
  for (const path of guard.pointers) {
    if (!isWritable(path) || isLink(path)) continue;
    pin(dirname(path));
    binds.set(path, '--ro-bind-try');
  }
  // Parents first: a bind hides whatever was mounted below it earlier.
  return [...binds]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([path, flag]) => [flag, path, path]);
}

function createEmpty(path: string, name: string, linked: boolean): boolean {
  try {
    if (name === 'config.worktree' || (name === 'config' && !linked))
      writeFileSync(path, '', { flag: 'wx' });
    else if (name === 'hooks' && !linked) mkdirSync(path);
    else return false;
    return true;
  } catch {
    return false;
  }
}

/** What `<root>/.git` points at, unverified: the git directory, then the shared one. */
function pointedGitDirs(root: string): string[] {
  const target = /^gitdir:\s*(.+)$/m.exec(read(join(root, '.git')) ?? '')?.[1];
  if (!target) return [];
  const gitDir = resolve(root, target.trim());
  const common = read(join(gitDir, 'commondir'));
  return common ? [gitDir, resolve(gitDir, common)] : [gitDir];
}

function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/**
 * The text of a regular file. A repository can contain a link to `/dev/zero`, which
 * never ends, and a command can put a pipe in a file's place at any moment, which
 * would wait for a writer. Either would stop the whole process.
 */
function read(path: string): string | undefined {
  if (!isFile(path)) return undefined;
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    return fstatSync(file).isFile() ? readFileSync(file, 'utf8').trim() : undefined;
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function real(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    return absent(error);
  }
}

function subdirectories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    return absent(error) ?? [];
  }
}

function isLink(path: string): boolean {
  return entryAt(path)?.isSymbolicLink() ?? false;
}

function isFile(path: string): boolean {
  return entryAt(real(path))?.isFile() ?? false;
}

function isDirectory(path: string): boolean {
  return entryAt(real(path))?.isDirectory() ?? false;
}

/** What is at `path` itself, links not followed. */
function entryAt(path: string | undefined) {
  try {
    return path === undefined ? undefined : lstatSync(path);
  } catch (error) {
    return absent(error);
  }
}

/** A command can `chmod` a folder to hide what is in it, so no access is an error. */
function absent(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === 'EACCES') throw error;
}
