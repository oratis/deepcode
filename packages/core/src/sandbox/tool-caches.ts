// Which parts of $HOME package managers fill with downloads, as opposed to the
// parts they or the user's shell run.
//
// Installs fail without a writable cache. But ~/.cargo, ~/.yarn and ~/.bun also
// hold programs on PATH, a file the shell sources and config that names
// programs. A command that could write those would get code run outside the
// sandbox, so only the caches inside them are writable.

import { accessSync, constants, mkdirSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

/** Nothing but caches, so writable as a whole. */
const CACHE_DIRS = ['.npm', '.cache', '.pnpm-store', 'Library/Caches'];

/** Directories that mix caches with other things. `dirs` and `files` are the caches. */
const TOOL_DIRS = [
  {
    tool: 'cargo',
    path: '.cargo',
    dirs: ['registry', 'git'],
    // Locks, and a database of when each download was last used.
    files: ['.package-cache', '.package-cache-mutate', '.global-cache', '.global-cache-journal'],
  },
  { tool: 'yarn', path: '.yarn/berry', dirs: ['cache', 'index', 'metadata', 'store'], files: [] },
  { tool: 'bun', path: '.bun/install', dirs: ['cache'], files: [] },
];

/** SBPL rules that make the caches writable, and nothing next to them. */
export function toolCacheRules(home: string, quote: (path: string) => string): string[] {
  const dirs = TOOL_DIRS.flatMap(({ path, dirs }) => dirs.map((name) => join(path, name)));
  const files = TOOL_DIRS.flatMap(({ path, files }) => files.map((name) => join(path, name)));
  return [
    ...[...CACHE_DIRS, ...dirs].map(
      (path) => `(allow file-write* (subpath "${quote(join(home, path))}"))`,
    ),
    // Regular files only. As a link, one of these would have cargo write to
    // whatever it names the next time it runs outside the sandbox.
    ...files.map(
      (path) =>
        `(allow file-write* (require-all (literal "${quote(join(home, path))}") (vnode-type REGULAR-FILE)))`,
    ),
  ];
}

/**
 * Create the directories that hold the caches, for tools that are installed but
 * were never used.
 *
 * The sandbox can't leave this to the command: a rule that allows creating
 * ~/.cargo also allows moving a prepared one, `bin` included, into its place.
 */
export function createToolDirs(home: string, env = process.env): void {
  for (const { tool, path } of TOOL_DIRS) {
    const dir = join(home, path);
    // Cargo doesn't use ~/.cargo then.
    if (tool === 'cargo' && env.CARGO_HOME && resolve(env.CARGO_HOME) !== dir) continue;
    if (isAccessible(dir, constants.F_OK)) continue;
    const bins = (env.PATH ?? '').split(delimiter).filter(Boolean);
    if (!bins.some((bin) => isAccessible(join(bin, tool), constants.X_OK))) continue;
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // The tool then reports that it can't create its cache.
    }
  }
}

function isAccessible(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}
