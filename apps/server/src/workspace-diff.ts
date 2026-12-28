import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

import { openCheckout, startingPoint, uncommittedFiles, type Checkout } from '@deepcode/core';
import type {
  WorkspaceDiffFile,
  WorkspaceDiffHunk,
  WorkspaceDiffParams,
  WorkspaceDiffResult,
  WorkspaceFileStatus,
} from '@deepcode/protocol';

/** Files listed, and files whose diff is read. The rest say `truncated`. */
const MAX_LISTED = 2_000;
const MAX_READ = 104;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_PATCH_BYTES = 256 * 1024;
const AT_ONCE = 8;

export interface DiffScope extends Pick<WorkspaceDiffParams, 'base' | 'paths'> {
  /** The DeepCode data directory, which knows the workspaces. */
  home?: string;
}

/**
 * What is different in the working tree from the last commit or, with `start`,
 * from where the work on this branch began.
 *
 * Read outside the sandbox and without being asked, so nothing the repository
 * brings may run: see `openCheckout`.
 */
export async function collectWorkspaceDiff(
  cwd: string,
  { base, paths, home = '' }: DiffScope = {},
): Promise<WorkspaceDiffResult> {
  const checkout = await openCheckout(home, resolve(cwd));
  if (!checkout) return { repository: false, base: null, files: [], truncated: false };
  const { root, ask } = checkout;
  // Before the diffs: a file that changes in between then has an older version
  // than the one on disk, and can't be committed unseen.
  const uncommitted = await uncommittedFiles(checkout);
  const head = await ask(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const start = base === 'start' && head ? await startingPoint(checkout) : undefined;
  const against = start?.commit ?? head;

  let entries: Entry[] = start ? await changedSince(checkout, start.commit) : uncommitted;
  if (start) {
    const conflicted = new Set(
      uncommitted.filter(({ status }) => status === 'conflicted').map(({ path }) => path),
    );
    entries = entries.map((entry) =>
      conflicted.has(entry.path) ? { ...entry, status: 'conflicted' } : entry,
    );
    const known = new Set(entries.map(({ path }) => path));
    entries.push(...uncommitted.filter(({ path, untracked }) => untracked && !known.has(path)));
    entries.sort((a, b) => a.path.localeCompare(b.path));
  }
  if (paths) entries = entries.filter(({ path }) => paths.includes(path));

  const counts = against ? await lineCounts(checkout, against) : new Map<string, LineCount>();
  const listed = entries.slice(0, MAX_LISTED);
  let remaining = MAX_PATCH_BYTES;
  const files: WorkspaceDiffFile[] = [];
  for (let index = 0; index < listed.length; index += AT_ONCE) {
    const batch = listed.slice(index, index + AT_ONCE);
    const readable = index < MAX_READ && remaining > 0;
    const patches = await Promise.all(
      batch.map((entry) =>
        !readable
          ? undefined
          : entry.untracked || !against
            ? addedFilePatch(root, entry.path)
            : trackedFilePatch(checkout, against, entry),
      ),
    );
    for (const [offset, entry] of batch.entries()) {
      const count = counts.get(entry.path);
      const read = patches[offset] ?? {
        patch: '',
        binary: count?.binary ?? false,
        truncated: true,
      };
      const { binary } = read;
      let { patch, truncated } = read;
      if (Buffer.byteLength(patch) > remaining) {
        patch = Buffer.from(patch).subarray(0, remaining).toString('utf8');
        truncated = true;
      }
      remaining -= Buffer.byteLength(patch);
      const hunks = binary ? [] : parseHunks(patch);
      const lines = hunks.flatMap((hunk) => hunk.lines);
      files.push({
        path: entry.path,
        previousPath: entry.previousPath,
        status: entry.status,
        additions: count?.additions ?? lines.filter(({ kind }) => kind === 'addition').length,
        deletions: count?.deletions ?? lines.filter(({ kind }) => kind === 'deletion').length,
        binary,
        truncated,
        hunks,
      });
    }
  }
  return {
    repository: true,
    base: start ? 'start' : head ? 'HEAD' : 'empty',
    files,
    truncated: entries.length > listed.length || files.some((file) => file.truncated),
    root,
    uncommitted: uncommitted.slice(0, MAX_LISTED).map(({ untracked: _untracked, ...file }) => file),
  };
}

interface Entry {
  path: string;
  previousPath?: string;
  status: WorkspaceFileStatus;
  untracked: boolean;
}
interface LineCount {
  additions: number;
  deletions: number;
  binary: boolean;
}
interface Patch {
  patch: string;
  binary: boolean;
  truncated: boolean;
}

// No program from anybody's configuration, no look into submodules, and paths
// from the top, whatever the user's own settings say.
const PLAIN = [
  ...['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative'],
  ...['--submodule=short', '--ignore-submodules=dirty', '--find-renames'],
];

/** Tracked files that differ from `commit`, whether or not that is committed yet. */
async function changedSince({ run }: Checkout, commit: string): Promise<Entry[]> {
  const fields = (await run([...PLAIN, '--name-status', '-z', commit, '--'])).split('\0');
  const entries: Entry[] = [];
  for (let index = 0; index + 1 < fields.length;) {
    const code = fields[index++]![0]!;
    const previousPath = code === 'R' || code === 'C' ? fields[index++] : undefined;
    const path = fields[index++]!;
    entries.push({
      path,
      ...(previousPath && { previousPath }),
      status: STATUS[code] ?? 'modified',
      untracked: false,
    });
  }
  return entries;
}
const STATUS: Record<string, WorkspaceFileStatus> = {
  A: 'added',
  C: 'added',
  D: 'deleted',
  R: 'renamed',
  U: 'conflicted',
};

/** Counted by Git, so that they are right for a diff that was cut short, too. */
async function lineCounts({ run }: Checkout, commit: string): Promise<Map<string, LineCount>> {
  const counts = new Map<string, LineCount>();
  const fields = (await run([...PLAIN, '--numstat', '-z', commit, '--'])).split('\0');
  for (let index = 0; index < fields.length; index++) {
    const [, added, removed, name] = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[index]!) ?? [];
    if (added === undefined) continue;
    // A renamed file: its two names follow.
    const path = name || fields[(index += 2)]!;
    const binary = added === '-';
    counts.set(path, {
      additions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(removed),
      binary,
    });
  }
  return counts;
}

async function trackedFilePatch(
  { run }: Checkout,
  commit: string,
  { path, previousPath }: Entry,
): Promise<Patch> {
  const paths = previousPath ? [previousPath, path] : [path];
  const patch = await run(
    // An empty line of context must keep its leading space to be counted.
    [
      ...['-c', 'diff.suppressBlankEmpty=false', '--literal-pathspecs', ...PLAIN],
      ...['--unified=3', commit, '--', ...paths],
    ],
    { limit: MAX_PATCH_BYTES + 1 },
  );
  const binary = /^(?:Binary files .* differ|GIT binary patch)$/m.test(patch.split('\n@@ ')[0]!);
  return { patch, binary, truncated: false };
}

async function addedFilePatch(cwd: string, path: string): Promise<Patch> {
  const absolute = resolve(cwd, path);
  const relativePath = relative(cwd, absolute);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return { patch: '', binary: true, truncated: true };
  }
  try {
    if (!(await lstat(absolute)).isFile()) return { patch: '', binary: true, truncated: false };
    const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    let contents: Buffer;
    try {
      // One byte more than is shown tells whether there is more.
      const { buffer, bytesRead } = await file.read(Buffer.alloc(MAX_FILE_BYTES + 1), 0);
      contents = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
    if (contents.includes(0)) return { patch: '', binary: true, truncated: false };
    const truncated = contents.length > MAX_FILE_BYTES;
    const text = contents.subarray(0, MAX_FILE_BYTES).toString('utf8');
    if (!text) return { patch: '', binary: false, truncated: false };
    const lines = text.replace(/\n$/, '').split('\n');
    return {
      patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`,
      binary: false,
      truncated,
    };
  } catch {
    return { patch: '', binary: true, truncated: false };
  }
}

function parseHunks(patch: string): WorkspaceDiffHunk[] {
  const hunks: WorkspaceDiffHunk[] = [];
  let current: WorkspaceDiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const rawLine of patch.split('\n')) {
    // Where a hunk ends is only known by counting: `--- a/x`, the head of a second
    // patch, would otherwise be a deleted line.
    const within =
      current &&
      (oldLine < current.oldStart + current.oldLines ||
        newLine < current.newStart + current.newLines);
    if (!current || !within) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!header) continue;
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      current = {
        oldStart: oldLine,
        oldLines: Number(header[2] ?? 1),
        newStart: newLine,
        newLines: Number(header[4] ?? 1),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    const text = rawLine.slice(1);
    if (rawLine.startsWith('+')) {
      current.lines.push({ kind: 'addition', newLine: newLine++, text });
    } else if (rawLine.startsWith('-')) {
      current.lines.push({ kind: 'deletion', oldLine: oldLine++, text });
    } else if (rawLine.startsWith(' ')) {
      current.lines.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text });
    }
  }
  return hunks;
}
