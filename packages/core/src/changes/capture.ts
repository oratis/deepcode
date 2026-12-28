// Which files a command changed, and what was in them before and after.
// Decision: docs/adr/0008-exact-change-records.md
//
// Nobody knows in advance what a command will touch, so Git is asked twice: once
// before it runs and once after, both times against a private copy of the index
// as it was before. For files that match the index, Git already has the old
// content. The others, uncommitted or untracked, are read beforehand.

import { mkdir, open, rm, utimes, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import process from 'node:process';

import { openCheckout, type Checkout } from './checkout.js';
import {
  known,
  MAX_FILE_BYTES,
  readState,
  same,
  statPath,
  unknown,
  type FileState,
} from './file-state.js';

export interface CapturedFile {
  /** From the workspace folder. */
  path: string;
  before: FileState;
  after: FileState;
}

export interface Captured {
  files: CapturedFile[];
  /** The command also changed what is checked out: a commit, another branch. */
  moved: boolean;
}

/** What was read of uncommitted files, so that the next command needn't again. */
export type CaptureCache = Map<string, Held>;

interface Held {
  /** Different once the file is. */
  mark: string;
  /** Not touched in the last moment before reading: a later change shows in `mark`. */
  settled: boolean;
  state: FileState;
}

export interface CaptureOptions {
  /** The DeepCode data directory. */
  directory: string;
  /** A private folder for the copy of the index. */
  temporary: string;
  /** A real path. */
  cwd: string;
  cache: CaptureCache;
  signal?: AbortSignal;
}

/** More uncommitted files than this are not watched. */
const MAX_FILES = 10_000;
/** What is kept of uncommitted files while a command runs, and of its changes. */
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_CHANGED = 2_000;
const MAX_LISTING = 32 * 1024 * 1024;
const MAX_INDEX = 512 * 1024 * 1024;
/** Time stamps of files are not finer than this everywhere. */
const SETTLED_MS = 50;
const PATHS_PER_CALL = 400;

/** Settings of the repository that could keep a change from being noticed. */
const STRICT = ['core.trustctime=true', 'core.checkStat=default', 'core.ignoreStat=false'];
const PRIVATE = ['core.splitIndex=false', 'core.untrackedCache=false'];
const CONFIG = [...STRICT, ...PRIVATE].flatMap((entry) => ['-c', entry]);

interface Status {
  /** Files that differ from the index, with what the index says about them. */
  changed: Map<string, { mode: string; oid: string } | undefined>;
  untracked: string[];
  ignored: Set<string>;
  head: string;
}

interface Place {
  root: string;
  gitDirectory: string;
}

export class Capture {
  private constructor(
    private readonly options: CaptureOptions,
    private readonly place: Place,
    private readonly index: string,
    private readonly before: Status,
    private readonly held: Map<string, Held>,
    private readonly startedAt: number,
  ) {}

  /** Before the command. Throws if this folder can't be watched, with the reason. */
  static async start(options: CaptureOptions): Promise<Capture> {
    const { cwd, temporary, cache } = options;
    const startedAt = Date.now();
    const checkout = await openCheckout(options.directory, cwd, options.signal);
    if (!checkout) throw new Error('this folder is not in a Git repository');
    const place = await placeOf(checkout, cwd);
    await mkdir(temporary, { recursive: true, mode: 0o700 });
    const index = join(temporary, `index-${randomUUID()}`);
    try {
      await copyIndex(checkout, index);
      const before = await status(checkout, cwd, index, true);
      const held = new Map<string, Held>();
      const paths = [...before.changed.keys(), ...before.untracked];
      if (paths.length > MAX_FILES)
        throw new Error(`there are more than ${MAX_FILES} uncommitted files`);
      let kept = 0;
      for (const path of paths) {
        options.signal?.throwIfAborted();
        const entry = await hold(cwd, path, cache.get(path), kept < MAX_BYTES);
        if ('bytes' in entry.state) kept += entry.state.bytes.length;
        held.set(path, entry);
      }
      cache.clear();
      for (const [path, entry] of held) cache.set(path, entry);
      return new Capture(options, place, index, before, held, startedAt);
    } catch (error) {
      await rm(index, { force: true });
      throw error;
    }
  }

  /** After the command, once. Throws if nobody can say what changed, with the reason. */
  async finish(signal?: AbortSignal): Promise<Captured> {
    try {
      return await this.compare(signal);
    } finally {
      await this.discard();
    }
  }

  async discard(): Promise<void> {
    await rm(this.index, { force: true });
  }

  private async compare(signal?: AbortSignal): Promise<Captured> {
    const { cwd, directory } = this.options;
    const checkout = await openCheckout(directory, cwd, signal);
    const place = checkout && (await placeOf(checkout, cwd));
    if (place?.root !== this.place.root || place.gitDirectory !== this.place.gitDirectory)
      throw new Error('the folder belongs to another Git repository since');
    const after = await status(checkout!, cwd, this.index, false);

    const candidates = new Set([...this.held.keys(), ...after.changed.keys(), ...after.untracked]);
    const changed: string[] = [];
    for (const path of candidates) {
      signal?.throwIfAborted();
      const held = this.held.get(path);
      if (held?.settled && held.mark === (await markOf(cwd, path)).mark) continue;
      changed.push(path);
    }
    const stored = await this.stored(
      checkout!,
      changed.filter((path) => !this.held.has(path) && after.changed.get(path)),
      after,
    );

    const files: CapturedFile[] = [];
    let kept = 0;
    for (const path of changed) {
      signal?.throwIfAborted();
      const before =
        this.held.get(path)?.state ??
        stored.get(path) ??
        (after.changed.has(path) ? unknown(CONFLICTED) : await this.unlisted(path));
      if (!before) continue;
      const now = path.endsWith('/') ? unknown(NESTED) : await readState(cwd, path);
      if (same(before, now)) continue;
      if (files.length === MAX_CHANGED)
        throw new Error(`it changed more than ${MAX_CHANGED} files`);
      for (const state of [before, now]) if ('bytes' in state) kept += state.bytes.length;
      if (kept > MAX_BYTES) throw new Error('it changed more than 64 MB of files');
      files.push({ path, before, after: now });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { files, moved: after.head !== this.before.head };
  }

  /**
   * The state before of a file that Git didn't mention then: usually there was
   * none. But it may have been there all along, ignored or in another repository,
   * and taking it for new would let a rollback delete it.
   */
  private async unlisted(path: string): Promise<FileState | undefined> {
    const { ignored } = this.before;
    const folders = path.split('/').map((_, index, parts) => `${parts.slice(0, index).join('/')}/`);
    const hidden =
      ignored.has(path) || folders.some((folder) => ignored.has(folder) || this.held.has(folder));
    if (!hidden) return { type: 'absent' };
    // The command only changed what Git ignores, or it changed this file as well.
    const { changedAt } = await markOf(this.options.cwd, path);
    if (changedAt !== undefined && changedAt < this.startedAt - SETTLED_MS) return undefined;
    return unknown('Git did not watch it until then');
  }

  /** The old content of files that matched the index. */
  private async stored(
    checkout: Checkout,
    paths: string[],
    { changed }: Status,
  ): Promise<Map<string, FileState>> {
    const states = new Map<string, FileState>();
    if (!paths.length) return states;
    if (paths.length > MAX_CHANGED) throw new Error(`it changed more than ${MAX_CHANGED} files`);
    const prefix = prefixOf(checkout.root, this.options.cwd);
    const env = { GIT_INDEX_FILE: this.index };
    const converted = await convertedFiles(checkout, paths, prefix, env);
    const sizes = await indexedSizes(checkout, paths, prefix, env);
    const wanted = [...new Set(paths.map((path) => changed.get(path)!.oid))];
    const blobs = await readBlobs(checkout, wanted);
    for (const path of paths) {
      const { mode, oid } = changed.get(path)!;
      const blob = blobs.get(oid);
      let state: FileState;
      if (mode === '160000') state = unknown(NESTED);
      else if (!blob) state = unknown('Git no longer has its old content');
      else if (typeof blob === 'string') state = unknown(blob);
      else if (mode === '120000') state = known('link', 0o777, blob);
      // What was in the file and what Git stores can differ, in line ends for
      // example. The size of the file is known, which tells.
      else if (converted.has(path) || sizes.get(path) !== blob.length)
        state = unknown('Git stores it in another form');
      else state = known('file', mode === '100755' ? 0o755 : 0o644, blob);
      states.set(path, state);
    }
    return states;
  }
}

const NESTED = 'it is a Git repository of its own';
const CONFLICTED = 'it was in the middle of a merge';

function prefixOf(root: string, cwd: string): string {
  const path = relative(root, cwd);
  if (path.startsWith('..') || isAbsolute(path))
    throw new Error('the Git repository of this folder says it is somewhere else');
  // On macOS, Git prints accented letters composed, whatever the disk says.
  const name = process.platform === 'darwin' ? path.normalize('NFC') : path;
  return name && `${name.split(sep).join('/')}/`;
}

async function placeOf(checkout: Checkout, cwd: string): Promise<Place> {
  prefixOf(checkout.root, cwd);
  const gitDirectory = await checkout.run(['rev-parse', '--absolute-git-dir']);
  return { root: checkout.root, gitDirectory };
}

/**
 * Git takes a file that was changed in the same moment as the index for a
 * possible change, so the copy keeps the time of the original.
 */
async function copyIndex(checkout: Checkout, target: string): Promise<void> {
  const printed = await checkout.run(['rev-parse', '--git-path', 'index']);
  const name = printed.replace(/\n$/, '');
  let file;
  try {
    file = await open(
      isAbsolute(name) ? name : join(checkout.root, name),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
  } catch (error) {
    // Nothing was ever added.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_INDEX) throw new Error("Git's index can't be read");
    await writeFile(target, await file.readFile(), { mode: 0o600 });
    const seconds = Math.floor(stats.mtimeMs) / 1000;
    await utimes(target, seconds, seconds);
  } finally {
    await file.close();
  }
}

async function status(
  checkout: Checkout,
  cwd: string,
  index: string,
  first: boolean,
): Promise<Status> {
  const prefix = prefixOf(checkout.root, cwd);
  const listing = await checkout.bytes(
    [
      ...CONFIG,
      '--literal-pathspecs',
      ...['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--no-renames'],
      ...['--untracked-files=all', `--ignored=${first ? 'matching' : 'no'}`],
      '--ignore-submodules=all',
      ...(prefix ? ['--', prefix] : []),
    ],
    {
      // What the first call finds out about unchanged files goes to the copy.
      env: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: first ? '1' : '0' },
      limit: MAX_LISTING,
    },
  );
  if (listing.length >= MAX_LISTING) throw new Error('there are too many files');
  const result: Status = { changed: new Map(), untracked: [], ignored: new Set(), head: '' };
  for (const line of listing.toString('utf8').split('\0')) {
    if (/^# branch\.(oid|head) /.test(line)) result.head += `${line}\n`;
    const [, kind, rest = ''] = /^([12u?!]) (.*)$/s.exec(line) ?? [];
    if (!kind) continue;
    const listed = kind === '?' || kind === '!';
    // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
    // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
    const fields = rest.split(' ');
    const full = listed ? rest : fields.slice(kind === 'u' ? 9 : 7).join(' ');
    if (kind === '!' && full.endsWith('/') && prefix.startsWith(full))
      throw new Error('Git ignores this folder');
    // Names that are not UTF-8 can't be told apart.
    if (full.includes('\uFFFD')) continue;
    if (!full.startsWith(prefix)) throw new Error('Git spells the name of this folder differently');
    const path = full.slice(prefix.length);
    if (kind === '?') result.untracked.push(path);
    else if (kind === '!') result.ignored.add(path);
    else if (kind === 'u') result.changed.set(path, undefined);
    else if (fields[0]![1] !== '.') result.changed.set(path, { mode: fields[3]!, oid: fields[6]! });
  }
  return result;
}

async function markOf(cwd: string, path: string): Promise<{ mark: string; changedAt?: number }> {
  const stats = await statPath(cwd, path.replace(/\/$/, ''));
  if (!stats) return { mark: 'absent' };
  // Another repository. What happens inside it is not looked at.
  if (path.endsWith('/')) return { mark: 'folder' };
  const { mode, size, mtimeNs, ctimeNs, ino } = stats;
  return { mark: [mode, size, mtimeNs, ctimeNs, ino].join(), changedAt: Number(stats.ctimeMs) };
}

async function hold(
  cwd: string,
  path: string,
  cached: Held | undefined,
  room: boolean,
): Promise<Held> {
  const { mark, changedAt } = await markOf(cwd, path);
  if (cached?.settled && cached.mark === mark) return cached;
  const settled = changedAt === undefined || Date.now() - changedAt > SETTLED_MS;
  let state: FileState;
  if (path.endsWith('/')) state = unknown(NESTED);
  else if (!room) state = unknown('too much was uncommitted to keep it');
  else state = await readState(cwd, path);
  return { mark, settled, state };
}

/** Files that a filter or an encoding turns into something else for Git. */
async function convertedFiles(
  checkout: Checkout,
  paths: string[],
  prefix: string,
  env: NodeJS.ProcessEnv,
): Promise<Set<string>> {
  const input = paths.map((path) => `${prefix}${path}\0`).join('');
  const found = new Set<string>();
  // The command may have changed the attributes, so the old ones count as well.
  for (const source of [[], ['--cached']]) {
    const output = await checkout.run(
      ['check-attr', ...source, '-z', '--stdin', 'filter', 'working-tree-encoding'],
      { input, env },
    );
    const fields = output.split('\0');
    for (let at = 0; at + 2 < fields.length; at += 3)
      if (!['unspecified', 'unset'].includes(fields[at + 2]!))
        found.add(fields[at]!.slice(prefix.length));
  }
  return found;
}

/** The size each file had on disk when it last matched the index. */
async function indexedSizes(
  checkout: Checkout,
  paths: string[],
  prefix: string,
  env: NodeJS.ProcessEnv,
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (let at = 0; at < paths.length; at += PATHS_PER_CALL) {
    const some = paths.slice(at, at + PATHS_PER_CALL).map((path) => `${prefix}${path}`);
    const output = await checkout.run(
      [...CONFIG, '--literal-pathspecs', 'ls-files', '--debug', '-z', '--', ...some],
      { env },
    );
    for (const [, path, size] of output.matchAll(
      /([^\0]+)\0 {2}ctime: [^\0]*?\n {2}size: (\d+)\tflags: [0-9a-f]+\n/g,
    ))
      sizes.set(path!.slice(prefix.length), Number(size));
  }
  return sizes;
}

/** A string is the reason why the content is not here. */
async function readBlobs(
  checkout: Checkout,
  oids: string[],
): Promise<Map<string, Buffer | string>> {
  const blobs = new Map<string, Buffer | string>();
  const listed = await checkout.run(['cat-file', '--batch-check'], {
    input: oids.join('\n') + '\n',
  });
  const small: string[] = [];
  let total = 0;
  for (const line of listed.split('\n')) {
    const [oid = '', type, size] = line.split(' ');
    if (type !== 'blob') continue;
    if (Number(size) > MAX_FILE_BYTES) blobs.set(oid, 'it was larger than 16 MB');
    else {
      small.push(oid);
      total += Number(size);
    }
  }
  if (total > MAX_BYTES) throw new Error('it changed more than 64 MB of files');
  if (!small.length) return blobs;
  const output = await checkout.bytes(['cat-file', '--batch'], { input: small.join('\n') + '\n' });
  for (let at = 0; at < output.length;) {
    const end = output.indexOf(10, at);
    if (end < 0) break;
    const [oid = '', type, size] = output.toString('utf8', at, end).split(' ');
    at = end + 1;
    if (type !== 'blob') continue;
    blobs.set(oid, Buffer.from(output.subarray(at, at + Number(size))));
    at += Number(size) + 1;
  }
  return blobs;
}
