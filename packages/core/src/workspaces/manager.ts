// Creates, lists and archives workspaces. One instance serves an app-server;
// the CLI uses its own, and the registry keeps the two consistent.
//
// Slow work (checkout, setup, removal) never runs under the registry lock.
// Instead a row names its owner while the work lasts, and an owner whose
// process has died is treated as absent.

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type { DeepCodeSettings } from '../config/types.js';
import { withAdditionalWritableDirs } from '../sandbox/additional-dirs.js';
import { git, gitOr, registeredWorktrees, worktreeGitDirectory } from './git.js';
import { copyIncludedFiles, INCLUDE_FILE } from './include.js';
import { isDirectory, liveOwner, liveTurns, sameId, variablesOf } from './presence.js';
import { thisProcess } from '../process-lock.js';
import { WorkspaceRegistry } from './registry.js';
import { reviewSetup, runSetup } from './setup.js';
import { PORT_BLOCK, WorkspaceError, type WorkspaceRecord, type WorkspaceRow } from './types.js';
import { refuseLost, refuseUnsaved, unsavedFiles } from './unsaved.js';

// Below the ephemeral ranges of macOS (49152+) and Linux (32768+).
const FIRST_PORT = 20_000;
const LAST_PORT = 29_999;

export interface CreateWorkspaceOptions {
  /** Any directory inside the source repository. */
  source: string;
  name?: string;
  branch?: string;
  /** Default: `HEAD` of `source`. */
  baseRef?: string;
  attempt?: WorkspaceRecord['attempt'];
}

export class WorkspaceManager {
  private readonly registry: WorkspaceRegistry;
  private readonly controller = new AbortController();
  private readonly setups = new Map<string, { cancel: () => void; done: Promise<void> }>();
  /** Checkouts and removals, which `close` has to wait for. */
  private readonly working = new Set<Promise<unknown>>();

  /** `directory` is the DeepCode data directory. */
  constructor(private readonly directory: string) {
    this.registry = new WorkspaceRegistry(directory);
  }

  /** Every workspace on record, archived ones included, newest first. */
  async list(): Promise<WorkspaceRecord[]> {
    const rows = await this.registry.read();
    const records = await Promise.all(rows.map(current));
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicRecord);
  }

  /**
   * Create a worktree on a new branch. Resolves once the checkout is usable; an
   * approved setup script keeps running after that (see `settled`).
   */
  async create(options: CreateWorkspaceOptions): Promise<WorkspaceRecord> {
    const { signal } = this.controller;
    const { source, checkout } = await findRepository(options.source);
    const name = options.name
      ?.replace(/\p{C}+/gu, ' ')
      .trim()
      .slice(0, 80);
    const baseRef = options.baseRef ?? 'HEAD';
    const baseCommit = await resolveCommit(checkout, baseRef);
    const { settings } = await reviewSetup(this.directory, source);
    const root = await this.root(settings, source);

    const suffix = randomBytes(4).toString('hex');
    const label = `${slug(name ?? '') || 'task'}-${suffix}`;
    const branch = options.branch ?? `dc/${label}`;
    if (branch.startsWith('-')) throw new WorkspaceError('Invalid branch name');
    await git(source, ['check-ref-format', `refs/heads/${branch}`]).catch(() => {
      throw new WorkspaceError('Invalid branch name');
    });

    const now = new Date().toISOString();
    const row: WorkspaceRow = {
      id: `ws-${suffix}${randomBytes(4).toString('hex')}`,
      name: name || label,
      source,
      path: join(root, slug(basename(source)) || 'repo', label),
      branch,
      baseRef,
      baseCommit,
      state: 'creating',
      setup: 'none',
      ...(options.attempt && { attempt: options.attempt }),
      createdAt: now,
      updatedAt: now,
      owner: { ...thisProcess(), action: 'create' },
    };
    await this.registry.update((rows) => {
      row.port = freePort(rows);
      rows.push(row);
    });
    const checkedOut = checkOut(row, signal).catch(async (error: unknown) => {
      await this.registry.update((rows) => {
        const index = rows.findIndex(sameId(row.id));
        if (index >= 0) rows.splice(index, 1);
      });
      throw error;
    });
    await this.track(checkedOut);
    const { refused } = await copyIncludedFiles(source, row.path).catch(() => ({
      refused: [{ path: INCLUDE_FILE, reason: 'could not be processed' }],
    }));
    await this.patch(row.id, {
      state: 'ready',
      owner: undefined,
      error: refused.length
        ? `Not copied from ${INCLUDE_FILE}: ${refused
            .slice(0, 5)
            .map(({ path, reason }) => `${path.slice(0, 100)} (${reason})`)
            .join(', ')}${refused.length > 5 ? ` and ${refused.length - 5} more` : ''}`
        : undefined,
    });
    return this.setup(row.id);
  }

  /**
   * Run the configured setup script if its exact text is approved, otherwise
   * record that it is waiting. Resolves when the script has started.
   */
  async setup(id: string): Promise<WorkspaceRecord> {
    const { source, state } = await this.find(id);
    const { script, approved, settings } = await reviewSetup(this.directory, source);
    const row = await this.patch(
      id,
      script && approved
        ? {
            setup: 'running',
            state: 'ready',
            ...(state === 'setup-failed' ? { error: undefined } : {}),
          }
        : { setup: script ? 'awaiting-trust' : 'none', owner: undefined },
      'setup',
    );
    if (!script || !approved) return publicRecord(row);
    const controller = new AbortController();
    const done = runSetup({
      script: script.text,
      cwd: row.path,
      env: variablesOf(row),
      keyNames: Object.values(settings.providers ?? {}).flatMap((p) => p?.apiKeyEnv ?? []),
      sandbox: withAdditionalWritableDirs(
        settings.sandbox,
        settings.permissions?.additionalDirectories,
        row.path,
      ),
      logPath: this.setupLog(id),
      signal: AbortSignal.any([controller.signal, this.controller.signal]),
    })
      .catch(() => 'Setup could not run')
      .then((failure) =>
        this.patch(id, {
          owner: undefined,
          ...(failure
            ? { setup: 'failed', state: 'setup-failed', error: failure }
            : { setup: 'succeeded' }),
        }),
      )
      // Nothing left to tell: the row keeps its owner, which dies with us.
      .catch(() => undefined)
      .then(() => void this.setups.delete(id));
    this.setups.set(id, { cancel: () => controller.abort(), done });
    return publicRecord(row);
  }

  /** Resolves when a setup script started by this instance has finished. */
  async settled(id: string): Promise<WorkspaceRecord> {
    await this.setups.get(id)?.done;
    return publicRecord(await this.find(id));
  }

  setupLog(id: string): string {
    return join(this.directory, 'workspaces', 'logs', `${id}.log`);
  }

  async status(id: string) {
    const row = await this.find(id);
    const present = await isDirectory(row.path);
    const dir = present ? await worktreeGitDirectory(row.source, row.path) : undefined;
    if (present && !dir) throw new WorkspaceError(leftBehind(row));
    // The branch may have been renamed, so count what is checked out.
    const count = await gitOr('0', row.source, [
      ...(dir ? [`--git-dir=${dir}`] : []),
      'rev-list',
      '--count',
      `${row.baseCommit}..${dir ? 'HEAD' : `refs/heads/${row.branch}`}`,
    ]);
    return {
      workspaceId: id,
      dirtyFiles: dir ? (await unsavedFiles(dir, row.path)).files.length : 0,
      ahead: Number(count),
    };
  }

  /** Remove a clean worktree. Never forces, and never touches a branch. */
  /** `release` stops what still runs in the folder. Not called if it can't be archived anyway. */
  async archive(id: string, release?: (folder: string) => Promise<void>) {
    const found = await this.find(id);
    let { branch } = found;
    if (found.state !== 'archived') {
      const setup = this.setups.get(id);
      if (setup ?? release) {
        // Anything else that stands in the way must not cost the user these.
        refuseInUse(found);
        await inspect(found);
        setup?.cancel();
        await Promise.all([setup?.done, release?.(found.path)]);
      }
      branch = await this.track(this.remove(await this.patch(id, {}, 'archive')));
    }
    return { workspaceId: id, archived: true as const, keptBranch: branch };
  }

  /** Cancel checkouts and setup scripts; let a removal in progress finish. */
  async close(): Promise<void> {
    this.controller.abort();
    await Promise.allSettled([
      ...[...this.setups.values()].map(({ done }) => done),
      ...this.working,
    ]);
  }

  private async track<T>(work: Promise<T>): Promise<T> {
    this.working.add(work);
    try {
      return await work;
    } finally {
      this.working.delete(work);
    }
  }

  private async remove(row: WorkspaceRow): Promise<string> {
    try {
      const { dir, branch } = await inspect(row);
      if (dir) await git(row.source, ['worktree', 'remove', '--', row.path]);
      await this.patch(row.id, { state: 'archived', owner: undefined, port: undefined, branch });
      return branch;
    } catch (error) {
      // Git forgets a worktree before it deletes the files, and stops at the
      // first one it may not delete.
      const stuck =
        (await isDirectory(row.path)) &&
        !(await worktreeGitDirectory(row.source, row.path).catch(() => 'unknown'));
      const problem = stuck ? leftBehind(row) : undefined;
      await this.patch(row.id, { owner: undefined, ...(problem ? { error: problem } : {}) }).catch(
        () => undefined,
      );
      throw problem ? new WorkspaceError(problem, { cause: error }) : error;
    }
  }

  private async find(id: string): Promise<WorkspaceRow> {
    const row = (await this.registry.read()).find(sameId(id));
    if (!row) throw new WorkspaceError(`Workspace not found: ${id}`);
    return current(row);
  }

  /**
   * Change a row. With `claim`, first take ownership: refused while another
   * operation holds the row, and for archiving while anything runs inside it.
   */
  private async patch(
    id: string,
    change: Partial<WorkspaceRow>,
    claim?: 'setup' | 'archive',
  ): Promise<WorkspaceRow> {
    const seen = claim ? await this.find(id) : undefined;
    return this.registry.update((rows) => {
      const row = rows.find(sameId(id));
      if (!row) throw new WorkspaceError(`Workspace not found: ${id}`);
      if (seen) {
        const owner = liveOwner(row);
        if (owner)
          throw new WorkspaceError(
            `Workspace "${row.name}" is busy: ${owner} is running in process ${row.owner!.pid}`,
          );
        if (row.state === 'archived')
          throw new WorkspaceError(`Workspace "${row.name}" is archived`);
        if (claim === 'setup' && seen.state === 'missing')
          throw new WorkspaceError(`The folder of workspace "${row.name}" is gone`);
        if (claim === 'archive') refuseInUse(row);
        // What an interrupted owner left behind is settled now, not lost.
        Object.assign(row, interrupted(row), { owner: { ...thisProcess(), action: claim } });
      }
      return Object.assign(row, change, { updatedAt: new Date().toISOString() });
    });
  }

  private async root(settings: DeepCodeSettings, source: string): Promise<string> {
    const configured = settings.workspaces?.root;
    const root =
      typeof configured === 'string' && configured
        ? resolve(source, configured.replace(/^~(?=\/|$)/, homedir()))
        : join(this.directory, 'worktrees');
    await mkdir(root, { recursive: true, mode: 0o700 });
    // Threads match on the path, and Git reports resolved ones.
    return realpath(root);
  }
}

function publicRecord({ owner: _owner, turns: _turns, ...record }: WorkspaceRow): WorkspaceRecord {
  return record;
}

/** What to report when the process creating or preparing a workspace died. */
function interrupted(row: WorkspaceRow): Partial<WorkspaceRow> {
  if (!row.owner || row.owner.action === 'archive' || liveOwner(row)) return {};
  return {
    state: 'setup-failed',
    ...(row.owner.action === 'setup' ? { setup: 'failed' as const } : {}),
    error: `DeepCode stopped during ${row.owner.action}; files may be incomplete`,
  };
}

/** The row as it really is: dead owners settled, deleted folders missing. */
async function current(row: WorkspaceRow): Promise<WorkspaceRow> {
  const seen = { ...row, ...interrupted(row) };
  if (seen.state !== 'archived' && seen.state !== 'creating' && !(await isDirectory(row.path)))
    seen.state = 'missing';
  return seen;
}

function slug(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
}

function freePort(rows: WorkspaceRow[]): number | undefined {
  const taken = new Set(rows.map((row) => row.port));
  for (let port = FIRST_PORT; port < LAST_PORT; port += PORT_BLOCK)
    if (!taken.has(port)) return port;
  return undefined;
}

/**
 * The main checkout, so workspaces made from inside another workspace belong
 * to the same repository, and the checkout the caller was in.
 */
export async function findRepository(
  folder: string,
): Promise<{ source: string; checkout: string }> {
  // Resolved first: git answers relative to the real folder, not to a link.
  const cwd = await realpath(folder).catch(() => {
    throw new WorkspaceError(`Folder not found: ${folder}`);
  });
  const [top, common] = (
    await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir'])
  ).split('\n');
  const shared = resolve(cwd, common!);
  return {
    source: await realpath(basename(shared) === '.git' ? dirname(shared) : top!),
    checkout: top!,
  };
}

/**
 * Every checkout of the repository that `folder` is in. Just the folder itself
 * if it is in none.
 */
export async function repositoryFolders(folder: string): Promise<string[]> {
  const cwd = await realpath(folder).catch(() => resolve(folder));
  const list = await gitOr('', cwd, ['worktree', 'list', '--porcelain']);
  const folders = list
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  return folders.length ? folders : [cwd];
}

async function resolveCommit(cwd: string, ref: string): Promise<string> {
  const commit = ref.startsWith('-')
    ? ''
    : await gitOr('', cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!commit) throw new WorkspaceError(`No commit found for "${ref.slice(0, 100)}"`);
  return commit;
}

function refuseInUse(row: WorkspaceRow): void {
  const [turn] = liveTurns(row);
  if (turn)
    throw new WorkspaceError(
      `Workspace "${row.name}" is in use by a running turn or an open CLI session (process ${turn.pid}). Stop it, then archive.`,
    );
}

/** Make the branch and the worktree, or neither. */
async function checkOut(row: WorkspaceRow, signal: AbortSignal): Promise<void> {
  await registeredWorktrees(row.source);
  await mkdir(dirname(row.path), { recursive: true, mode: 0o700 });
  // Apart from the checkout, and refused if the branch exists: what is undone
  // below is certainly ours. --no-track: a new branch must not push to the one
  // it started from.
  await git(row.source, ['branch', '--no-track', '--', row.branch, row.baseCommit]);
  try {
    await git(row.source, ['worktree', 'add', '--', row.path, row.branch], { signal });
  } catch (error) {
    // Nobody has been told about this folder, so there is no work in it. Git
    // removes it only after some failures.
    await rm(row.path, { recursive: true, force: true }).catch(() => undefined);
    const undo = [
      ['worktree', 'remove', '--force', '--force', '--', row.path],
      ['update-ref', '-d', `refs/heads/${row.branch}`, row.baseCommit],
    ];
    for (const args of undo) await git(row.source, args).catch(() => undefined);
    throw error;
  }
}

function leftBehind(row: WorkspaceRow): string {
  return `${row.path} is no longer a worktree of ${row.source}, so DeepCode will not delete it. Keep what you need from the folder, delete it, then archive again.`;
}

/**
 * Refuse if removing the worktree would lose work. Resolves to its git directory,
 * unless nothing is left to remove, and to the branch that is kept.
 */
async function inspect(row: WorkspaceRow): Promise<{ dir?: string; branch: string }> {
  const found = await lstat(row.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw new WorkspaceError(`Cannot look into ${row.path}: ${error.message}`, { cause: error });
  });
  // Git would follow a link, and delete the folder it leads to.
  if (found && !found.isDirectory())
    throw new WorkspaceError(
      `${row.path} is not a folder but a link or a file. Put the workspace's folder back, or delete the link to keep what it leads to, then archive.`,
    );
  const present = found !== undefined;
  if (!present && !(await isDirectory(row.source))) return { branch: row.branch };
  const dir = await worktreeGitDirectory(row.source, row.path);
  if (!dir) {
    if (present) throw new WorkspaceError(leftBehind(row));
    return { branch: row.branch };
  }
  const head = await gitOr('', row.source, [`--git-dir=${dir}`, 'symbolic-ref', '-q', 'HEAD']);
  if (!head) {
    const commit = await git(row.source, [`--git-dir=${dir}`, 'rev-parse', 'HEAD']);
    await refuseUnreferenced(row.source, commit.trim());
  }
  await (present ? refuseUnsaved(dir, row.path) : refuseLost(dir, row));
  return { dir, branch: head.replace(/^refs\/heads\//, '') || row.branch };
}

/** Only this worktree's reflog would remember such a commit. */
async function refuseUnreferenced(source: string, commit: string): Promise<void> {
  // Not every ref: a stash made on top of the commit goes away when it is applied.
  const kept = ['refs/heads', 'refs/remotes', 'refs/tags'];
  if (!(await git(source, ['for-each-ref', '--count=1', '--contains', commit, ...kept])))
    throw new WorkspaceError(
      `Commit ${commit.slice(0, 12)} is not on any branch. Create a branch for it, then archive.`,
    );
}
