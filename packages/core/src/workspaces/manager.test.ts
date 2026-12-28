import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DirectoryTrustStore } from '../config/trust-store.js';
import { gitSpawnEnv } from '../util/git-env.js';
import { copyIncludedFiles, createInside, openInside } from './include.js';
import { WorkspaceManager } from './manager.js';
import { enterWorkspace, workspaceVariables } from './presence.js';
import { withLock } from '../process-lock.js';
import { approveSetup, redactEnvironment, reviewSetup } from './setup.js';
import { PORT_BLOCK } from './types.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
let home: string;
let repo: string;
let manager: WorkspaceManager;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commit(cwd: string, file: string, body: string): Promise<string> {
  await writeFile(join(cwd, file), body);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

const registryPath = () => join(home, 'workspaces', 'registry.json');

async function editRegistry(change: (rows: Array<Record<string, unknown>>) => void) {
  const value = JSON.parse(await readFile(registryPath(), 'utf8'));
  change(value.workspaces);
  await writeFile(registryPath(), JSON.stringify(value));
}

/** A pid that is certainly not running any more. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-ws-')));
  home = join(root, 'home');
  repo = join(root, 'My Repo');
  await mkdir(home);
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, '.gitignore'), '.env\nlocal/\n');
  await commit(repo, 'a.txt', 'one');
  manager = new WorkspaceManager(home);
});

afterEach(async () => {
  await manager.close();
  await rm(root, { recursive: true, force: true });
});

describe('creating', () => {
  it('gives each task its own worktree, branch and ports, and leaves the checkout alone', async () => {
    const before = git(repo, 'status', '--porcelain', '--branch');
    const first = await manager.create({ source: repo, name: 'Fix login' });
    const second = await manager.create({ source: repo, name: 'Fix login' });
    const third = await manager.create({ source: repo, name: '修复登录' });

    expect(first).toMatchObject({ state: 'ready', setup: 'none', source: repo, baseRef: 'HEAD' });
    expect(first.path.startsWith(join(home, 'worktrees', 'my-repo', 'fix-login-'))).toBe(true);
    expect(first.branch).toMatch(/^dc\/fix-login-[0-9a-f]{8}$/);
    expect(third.name).toBe('修复登录');
    const all = [first, second, third];
    expect(new Set(all.map((w) => w.path)).size).toBe(3);
    expect(new Set(all.map((w) => w.branch)).size).toBe(3);
    const ports = all.map((w) => w.port!).sort((a, b) => a - b);
    expect(ports[1]! - ports[0]!).toBeGreaterThanOrEqual(PORT_BLOCK);
    expect(ports[2]! - ports[1]!).toBeGreaterThanOrEqual(PORT_BLOCK);
    for (const { path, branch } of all) {
      expect(git(path, 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
      expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('one');
    }
    expect(git(repo, 'status', '--porcelain', '--branch')).toBe(before);
    expect((await manager.list()).map((w) => w.id).sort()).toEqual(all.map((w) => w.id).sort());
    // Bookkeeping stays out of the public record.
    expect(Object.keys((await manager.list())[0]!)).not.toContain('owner');
  });

  it('pins the base commit when it is created', async () => {
    const old = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'branch', 'release');
    await commit(repo, 'b.txt', 'two');
    const workspace = await manager.create({ source: repo, baseRef: 'release' });
    expect(workspace).toMatchObject({ baseRef: 'release', baseCommit: old });
    git(repo, 'branch', '-f', 'release', 'main');
    expect((await manager.list())[0]!.baseCommit).toBe(old);
    expect(await exists(join(workspace.path, 'b.txt'))).toBe(false);
  });

  it('belongs to the main checkout even when created from a folder or another workspace', async () => {
    await mkdir(join(repo, 'sub'));
    const first = await manager.create({ source: join(repo, 'sub') });
    expect(first.source).toBe(repo);
    const tip = await commit(first.path, 'c.txt', 'three');
    const second = await manager.create({ source: first.path });
    expect(second).toMatchObject({ source: repo, baseCommit: tip });
  });

  it('refuses bad input without leaving a record or a folder', async () => {
    git(repo, 'branch', 'taken');
    const attempts = [
      { source: join(root, 'nowhere') },
      { source: home },
      { source: repo, baseRef: 'nope' },
      { source: repo, baseRef: '--output=/tmp/x' },
      { source: repo, branch: '--force' },
      { source: repo, branch: 'a..b' },
      { source: repo, branch: 'taken' },
    ];
    for (const attempt of attempts)
      await expect(manager.create(attempt), JSON.stringify(attempt)).rejects.toMatchObject({
        name: 'WorkspaceError',
      });
    expect(await manager.list()).toEqual([]);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    // Undoing a failed attempt must not take the user's branch of that name.
    expect(git(repo, 'branch', '--list', 'taken')).not.toBe('');
  });

  it.runIf(process.platform !== 'win32')('leaves nothing behind when cancelled', async () => {
    // Checking out runs in a child of git, which outlives it if only git is stopped.
    await writeFile(join(repo, '.gitattributes'), '*.slow filter=slow\n');
    await commit(repo, 'a.slow', 'x');
    const [pid, late] = [join(root, 'pid'), join(root, 'late')];
    git(repo, 'config', 'filter.slow.smudge', `echo $$ > "${pid}"; sleep 2; touch "${late}"; cat`);
    const creating = manager.create({ source: repo, branch: 'mine' });
    creating.catch(() => undefined);
    await vi.waitFor(() => readFile(pid), { timeout: 20_000 });
    const { path } = (await manager.list())[0]!;
    await manager.close();
    await expect(creating).rejects.toThrow('Cancelled');
    expect(await manager.list()).toEqual([]);
    expect(await exists(path)).toBe(false);
    expect(git(repo, 'branch', '--list', 'mine')).toBe('');
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 2_200));
    expect(await exists(late)).toBe(false);
    expect(await exists(path)).toBe(false);

    git(repo, 'config', 'filter.slow.smudge', 'cat');
    manager = new WorkspaceManager(home);
    expect(await manager.create({ source: repo, branch: 'mine' })).toMatchObject({
      state: 'ready',
    });
  });

  it('removes only its own record when a checkout fails', async () => {
    const other = await manager.create({ source: repo, name: 'other' });
    await writeFile(join(repo, '.gitattributes'), '*.bad filter=bad\n');
    await commit(repo, 'a.bad', 'x');
    // Someone clears the new record while the checkout runs.
    const clear = `const fs = require('fs'); const f = ${JSON.stringify(registryPath())}; const v = JSON.parse(fs.readFileSync(f)); v.workspaces = v.workspaces.filter((w) => w.id === '${other.id}'); fs.writeFileSync(f, JSON.stringify(v)); process.exit(1)`;
    await writeFile(join(root, 'clear.cjs'), clear);
    git(repo, 'config', 'filter.bad.required', 'true');
    git(repo, 'config', 'filter.bad.smudge', `"${process.execPath}" "${join(root, 'clear.cjs')}"`);
    await expect(manager.create({ source: repo, name: 'new' })).rejects.toThrow();
    expect((await manager.list()).map(({ id }) => id)).toEqual([other.id]);
    expect(git(repo, 'branch', '--list', 'dc/new-*')).toBe('');
  });

  it('keeps a hostile name out of the path, the branch and the terminal', async () => {
    const workspace = await manager.create({ source: repo, name: '../../etc\n\u001b[31mred' });
    expect(workspace.path.startsWith(join(home, 'worktrees') + '/')).toBe(true);
    expect(workspace.path).not.toContain('..');
    expect(workspace.name).not.toMatch(/\p{C}/u);
  });

  it('does not run repository hooks', async () => {
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    await writeFile(hook, `#!/bin/sh\ntouch "${join(root, 'hook-ran')}"\n`);
    await chmod(hook, 0o755);
    await manager.create({ source: repo });
    expect(await exists(join(root, 'hook-ran'))).toBe(false);
  });

  it('honours workspaces.root from user settings, and from a project only when trusted', async () => {
    await mkdir(join(repo, '.deepcode'));
    await writeFile(
      join(repo, '.deepcode', 'settings.json'),
      JSON.stringify({ workspaces: { root: join(root, 'project-root') } }),
    );
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ workspaces: { root: join(root, 'user-root') } }),
    );
    expect((await manager.create({ source: repo })).path).toContain('/user-root/');
    await new DirectoryTrustStore({ directory: home }).trust(repo, 'full');
    expect((await manager.create({ source: repo })).path).toContain('/project-root/');
  });
});

describe('the registry', () => {
  it('reports a deleted folder as missing and lets it be archived', async () => {
    const workspace = await manager.create({ source: repo });
    await rm(workspace.path, { recursive: true });
    expect((await manager.list())[0]!.state).toBe('missing');
    expect(await manager.status(workspace.id)).toEqual({
      workspaceId: workspace.id,
      dirtyFiles: 0,
      ahead: 0,
    });
    await expect(enterWorkspace(home, workspace.path)).rejects.toThrow(/lost its folder/);
    await manager.archive(workspace.id);
    expect((await manager.list())[0]!.state).toBe('archived');
    // Git has let go of the branch, so it can be checked out elsewhere.
    git(repo, 'switch', '-q', workspace.branch);
  });

  it('survives managers creating at the same time', async () => {
    const other = new WorkspaceManager(home);
    const made = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? manager : other).create({ source: repo, name: `t${i}` }),
      ),
    );
    expect(await manager.list()).toHaveLength(6);
    expect(new Set(made.map((w) => w.port)).size).toBe(6);
    expect(await readdir(join(home, 'workspaces', 'lock'))).toEqual([]);
  });

  it('never runs two lock holders at once, and clears a dead one', async () => {
    const lock = join(root, 'lock');
    await mkdir(lock);
    await writeFile(join(lock, `${deadPid()}-${randomUUID()}`), '');
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withLock(lock, async () => {
          most = Math.max(most, ++inside);
          await new Promise((done) => setTimeout(done, 2));
          inside--;
        }),
      ),
    );
    expect(most).toBe(1);
    await writeFile(join(lock, `${process.pid}-${randomUUID()}`), '');
    await expect(withLock(lock, async () => 1, { timeoutMs: 30 })).rejects.toThrow(
      /Locked by process/,
    );
  });

  it('refuses to overwrite a registry it cannot read', async () => {
    await manager.create({ source: repo });
    for (const body of ['{', '{"version":2,"workspaces":[]}', '{"version":1,"workspaces":[{}]}']) {
      await writeFile(registryPath(), body);
      await expect(manager.list()).rejects.toThrow(/Unreadable/);
      await expect(manager.create({ source: repo })).rejects.toThrow(/Unreadable/);
      expect(await readFile(registryPath(), 'utf8')).toBe(body);
    }
  });

  it('does not leave a workspace busy forever when its process died', async () => {
    const workspace = await manager.create({ source: repo });
    await editRegistry(([row]) =>
      Object.assign(row!, { setup: 'running', owner: { pid: deadPid(), action: 'setup' } }),
    );
    expect((await manager.list())[0]).toMatchObject({ state: 'setup-failed', setup: 'failed' });
    await manager.archive(workspace.id);
    expect((await manager.list())[0]!.state).toBe('archived');
  });
});

describe('archiving', () => {
  it('removes a clean worktree and keeps its branch and commits', async () => {
    const workspace = await manager.create({ source: repo });
    const tip = await commit(workspace.path, 'work.txt', 'done');
    expect(await manager.status(workspace.id)).toMatchObject({ dirtyFiles: 0, ahead: 1 });
    expect(await manager.archive(workspace.id)).toEqual({
      workspaceId: workspace.id,
      archived: true,
      keptBranch: workspace.branch,
    });
    expect(await exists(workspace.path)).toBe(false);
    expect(git(repo, 'rev-parse', workspace.branch)).toBe(tip);
    expect(await manager.status(workspace.id)).toMatchObject({ dirtyFiles: 0, ahead: 1 });
    // Repeating it is harmless, and its ports are free again.
    await manager.archive(workspace.id);
    expect((await manager.create({ source: repo })).port).toBe(workspace.port);
  });

  it.each([
    ['a modified file', (path: string) => writeFile(join(path, 'a.txt'), 'edited')],
    ['a deleted file', (path: string) => rm(join(path, 'a.txt'))],
    [
      'a staged file',
      async (path: string) => {
        await writeFile(join(path, 'new.txt'), 'x');
        git(path, 'add', 'new.txt');
      },
    ],
    ['an untracked file', (path: string) => writeFile(join(path, 'new.txt'), 'x')],
    [
      'an untracked file the user configured Git not to show',
      async (path: string) => {
        git(path, 'config', 'status.showUntrackedFiles', 'no');
        await writeFile(join(path, 'new.txt'), 'x');
      },
    ],
  ])('refuses while there is %s', async (_, change) => {
    const workspace = await manager.create({ source: repo });
    await change(workspace.path);
    expect(await manager.status(workspace.id)).toMatchObject({ dirtyFiles: 1 });
    await expect(manager.archive(workspace.id)).rejects.toThrow(/1 uncommitted or untracked/);
    expect(await exists(workspace.path)).toBe(true);
    // The refusal does not leave the workspace claimed.
    expect((await manager.list())[0]!.state).toBe('ready');
    await (await enterWorkspace(home, workspace.path))!();
  });

  it('refuses when commits would be left on no branch', async () => {
    const workspace = await manager.create({ source: repo });
    git(workspace.path, 'switch', '-q', '--detach');
    const orphan = await commit(workspace.path, 'work.txt', 'done');
    await expect(manager.archive(workspace.id)).rejects.toThrow(orphan.slice(0, 12));
    git(workspace.path, 'branch', 'saved');
    await manager.archive(workspace.id);
    expect(git(repo, 'rev-parse', 'saved')).toBe(orphan);
  });

  it.each(['--skip-worktree', '--assume-unchanged'])(
    'refuses while a file marked %s is edited, which `git status` hides',
    async (mark) => {
      const { id, path } = await manager.create({ source: repo });
      git(path, 'update-index', mark, 'a.txt');
      expect(await manager.status(id)).toMatchObject({ dirtyFiles: 0 });
      await writeFile(join(path, 'a.txt'), 'local settings');
      expect(git(path, 'status', '--porcelain')).toBe('');
      expect(await manager.status(id)).toMatchObject({ dirtyFiles: 1 });
      await expect(manager.archive(id)).rejects.toThrow(/does not show.*a\.txt/);
      expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('local settings');
      // The mark is the user's, and a marked file without edits is no obstacle.
      await writeFile(join(path, 'a.txt'), 'one');
      expect(git(path, 'ls-files', '-v', 'a.txt')).not.toMatch(/^H/);
      await manager.archive(id);
    },
  );

  it('refuses in the middle of a rebase, which may hold changes put aside', async () => {
    const { id, path } = await manager.create({ source: repo });
    await commit(path, 'b.txt', 'two');
    await writeFile(join(path, 'a.txt'), 'not committed');
    const editor = `"${process.execPath}" -e "const fs=require('fs'),f=process.argv[1];fs.writeFileSync(f,'break\\n'+fs.readFileSync(f))"`;
    git(path, '-c', `sequence.editor=${editor}`, 'rebase', '-q', '-i', '--autostash', 'HEAD~1');
    expect(git(path, 'status', '--porcelain')).toBe('');
    await expect(manager.archive(id)).rejects.toThrow(/rebase is unfinished/);
    // The changes are not in the folder, so they outlive it.
    await rename(path, `${path}-away`);
    await expect(manager.archive(id)).rejects.toThrow(
      /only recorded in .*autostash.*git stash store/,
    );
    await rename(`${path}-away`, path);
    git(path, 'rebase', '--continue');
    expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('not committed');
    git(path, 'checkout', '-q', 'a.txt');
    await manager.archive(id);
  });

  it('refuses to follow a link that took the place of the folder', async () => {
    const { id, path } = await manager.create({ source: repo });
    git(path, 'update-index', '--skip-worktree', 'a.txt');
    await writeFile(join(path, 'a.txt'), 'local settings');
    const moved = join(root, 'bigger-disk');
    await rename(path, moved);
    await symlink(moved, path);
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(manager.archive(id)).rejects.toThrow(/not a folder but a link/);
    expect(await readFile(join(moved, 'a.txt'), 'utf8')).toBe('local settings');
    await rm(path);
    await manager.archive(id);
    expect(await readFile(join(moved, 'a.txt'), 'utf8')).toBe('local settings');
  });

  it('keeps staged changes, also when the folder is gone', async () => {
    const { id, path } = await manager.create({ source: repo });
    await writeFile(join(path, 'new.txt'), 'staged');
    git(path, 'add', 'new.txt');
    const dir = git(path, 'rev-parse', '--absolute-git-dir');
    await rm(path, { recursive: true });
    await expect(manager.archive(id)).rejects.toThrow(/staged .*new\.txt/);
    // As the message says.
    git(repo, `--git-dir=${dir}`, 'commit', '-qm', 'saved');
    const { keptBranch } = await manager.archive(id);
    expect(git(repo, 'show', `${keptBranch}:new.txt`)).toBe('staged');
  });

  it('archives a deleted folder that has nothing staged, on any branch', async () => {
    const marked = await manager.create({ source: repo });
    await writeFile(join(marked.path, 'new.txt'), 'x');
    git(marked.path, 'add', '-N', 'new.txt');
    const unborn = await manager.create({ source: repo });
    git(unborn.path, 'switch', '-q', '--orphan', 'fresh');
    for (const { id, path } of [marked, unborn]) {
      await rm(path, { recursive: true });
      expect(await manager.archive(id)).toMatchObject({ archived: true });
    }

    const { id, path } = await manager.create({ source: repo });
    git(path, 'switch', '-q', '--orphan', 'fresh2');
    await writeFile(join(path, 'first.txt'), 'x');
    git(path, 'add', 'first.txt');
    await rm(path, { recursive: true });
    await expect(manager.archive(id)).rejects.toThrow(/staged .*first\.txt/);
  });

  it.runIf(process.platform !== 'win32').each(['gitdir', 'commondir', 'HEAD'])(
    'does not wait for a pipe registered as the %s of a worktree',
    async (name) => {
      const { id } = await manager.create({ source: repo });
      const evil = join(repo, '.git', 'worktrees', '0evil');
      await mkdir(evil);
      if (name !== 'gitdir') await writeFile(join(evil, 'gitdir'), join(root, 'evil', '.git'));
      expect(spawnSync('mkfifo', [join(evil, name)]).status).toBe(0);
      await expect(manager.status(id)).rejects.toThrow(/not a regular file.*Delete/);
      await expect(manager.archive(id)).rejects.toThrow(/not a regular file/);
      await expect(manager.create({ source: repo })).rejects.toThrow(/not a regular file/);
      await rm(evil, { recursive: true });
      expect(await manager.archive(id)).toMatchObject({ archived: true });
    },
  );

  it('keeps commits made in a submodule, also when the folder is gone', async () => {
    const library = join(root, 'library');
    git(repo, 'clone', '-q', repo, library);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'lib');
    git(repo, 'commit', '-qm', 'submodule');
    const { id, path } = await manager.create({ source: repo });
    git(path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
    const lib = join(path, 'lib');
    git(lib, 'config', 'user.email', 't@t');
    git(lib, 'config', 'user.name', 't');
    const tip = await commit(lib, 'fix.txt', 'fix');
    const modules = git(lib, 'rev-parse', '--absolute-git-dir').replace(/\/lib$/, '');

    const refused = (): Promise<string> =>
      manager.archive(id).then(
        () => 'archived',
        (error: Error) => error.message,
      );
    expect(await refused()).toContain(`delete ${path} and ${modules}, then`);
    await rm(path, { recursive: true });
    expect(await refused()).toContain(`delete ${modules}, then`);
    const object = join(modules, 'lib', 'objects', tip.slice(0, 2), tip.slice(2));
    expect(await exists(object)).toBe(true);
    await rm(modules, { recursive: true });
    expect(await refused()).toBe('archived');
  });

  it('does not take a stash for a branch that keeps a commit', async () => {
    const { id, path } = await manager.create({ source: repo });
    git(path, 'switch', '-q', '--detach');
    const orphan = await commit(path, 'work.txt', 'done');
    await writeFile(join(path, 'work.txt'), 'more');
    git(path, 'stash', '-q');
    await expect(manager.archive(id)).rejects.toThrow(orphan.slice(0, 12));
  });

  it('names the branch that is kept after it was renamed', async () => {
    const { id, path } = await manager.create({ source: repo });
    git(path, 'branch', '-m', 'renamed');
    await commit(path, 'work.txt', 'done');
    expect(await manager.status(id)).toMatchObject({ ahead: 1 });
    expect(await manager.archive(id)).toMatchObject({ keptBranch: 'renamed' });
    expect(await manager.archive(id)).toMatchObject({ keptBranch: 'renamed' });
    expect(await manager.status(id)).toMatchObject({ ahead: 1 });
  });

  it('does not run programs a command in the workspace configured', async () => {
    const ran = join(root, 'ran');
    const plant = (config: string, attributes: string) => {
      git(repo, 'config', '-f', config, 'filter.x.clean', `touch "${ran}"; cat`);
      return writeFile(attributes, '* filter=x\n');
    };
    // A repository of its own, in the index. Archiving can't look into it either.
    const { id, path } = await manager.create({ source: repo });
    const inner = join(path, 'inner');
    git(path, 'init', '-q', inner);
    git(inner, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty');
    await writeFile(join(inner, 'f'), 'x');
    git(inner, 'add', 'f');
    git(path, 'add', 'inner');
    git(path, 'commit', '-qm', 'inner');
    await plant(join(inner, '.git', 'config'), join(inner, '.git', 'info', 'attributes'));
    await writeFile(join(inner, 'f'), 'y');
    expect(await manager.status(id)).toMatchObject({ dirtyFiles: 0 });
    await expect(manager.archive(id)).rejects.toThrow(/other repositories: inner/);
    expect(await exists(ran)).toBe(false);
    // Without its git directory, Git would call the worktree clean and delete `f`.
    await rm(join(inner, '.git'), { recursive: true });
    await expect(manager.archive(id)).rejects.toThrow(/inner/);
    expect(await exists(join(inner, 'f'))).toBe(true);

    // A `.git` file that names another repository.
    const second = await manager.create({ source: repo });
    const fake = join(root, 'fake');
    git(repo, 'clone', '-q', '--bare', repo, fake);
    git(repo, 'config', '-f', join(fake, 'config'), 'core.bare', 'false');
    await mkdir(join(fake, 'info'), { recursive: true });
    await plant(join(fake, 'config'), join(fake, 'info', 'attributes'));
    git(fake, `--work-tree=${second.path}`, 'read-tree', 'HEAD');
    await writeFile(join(second.path, '.git'), `gitdir: ${fake}\n`);
    expect(await manager.status(second.id)).toMatchObject({ dirtyFiles: 0 });
    await expect(manager.archive(second.id)).rejects.toThrow();
    expect(await exists(ran)).toBe(false);
    expect(await exists(second.path)).toBe(true);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'can finish after Git could not delete every file',
    async () => {
      const { id, path } = await manager.create({ source: repo });
      const locked = join(path, 'local', 'cache');
      await mkdir(locked, { recursive: true });
      await writeFile(join(locked, 'file'), 'x');
      await chmod(locked, 0o555);
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(manager.archive(id)).rejects.toThrow(/delete it, then archive again/);
      expect((await manager.list())[0]!.error).toContain('delete it, then archive again');
      await chmod(locked, 0o755);
      await rm(path, { recursive: true });
      expect(await manager.archive(id)).toMatchObject({ archived: true });
    },
  );

  it('works below a folder whose name is stored decomposed', async () => {
    const root_ = join(root, 're\u0301pertoire');
    await mkdir(root_);
    await writeFile(join(home, 'settings.json'), JSON.stringify({ workspaces: { root: root_ } }));
    git(repo, 'config', 'core.precomposeunicode', 'true');
    const { id } = await manager.create({ source: repo });
    expect(await manager.status(id)).toMatchObject({ dirtyFiles: 0 });
    expect(await manager.archive(id)).toMatchObject({ archived: true });
  });

  it('refuses while a turn runs there, whichever process runs it', async () => {
    const workspace = await manager.create({ source: repo });
    await mkdir(join(workspace.path, 'src'));
    const leave = await enterWorkspace(home, join(workspace.path, 'src'));
    await expect(manager.archive(workspace.id)).rejects.toThrow(/in use by a running turn/);
    await leave!();
    // A turn whose process is gone does not count, even when its pid is taken again.
    const turns = [
      { pid: deadPid(), id: 'x' },
      { pid: process.pid, start: 'another time', id: 'y' },
    ];
    await editRegistry(([row]) => Object.assign(row!, { turns: [{ pid: process.pid, id: 'z' }] }));
    await expect(manager.archive(workspace.id)).rejects.toThrow(`(process ${process.pid})`);
    await editRegistry(([row]) => Object.assign(row!, { turns }));
    await manager.archive(workspace.id);
    await expect(enterWorkspace(home, workspace.path)).rejects.toThrow(/archived/);
    expect(await enterWorkspace(home, repo)).toBeUndefined();
  });

  it('knows a turn whose folder was opened through a link', async () => {
    const workspace = await manager.create({ source: repo });
    const link = join(root, 'link');
    await symlink(join(home, 'worktrees'), link);
    const leave = await enterWorkspace(home, workspace.path.replace(join(home, 'worktrees'), link));
    await expect(manager.archive(workspace.id)).rejects.toThrow(/in use by/);
    await leave!();
  });

  it('will not remove a folder Git does not list as a worktree', async () => {
    const workspace = await manager.create({ source: repo });
    const precious = join(root, 'precious');
    await mkdir(precious);
    await writeFile(join(precious, 'keep.txt'), 'keep');
    await editRegistry(([row]) => Object.assign(row!, { path: precious }));
    await expect(manager.archive(workspace.id)).rejects.toThrow(/no longer a worktree/);
    expect(await readFile(join(precious, 'keep.txt'), 'utf8')).toBe('keep');
  });
});

describe('.worktreeinclude', () => {
  it('copies ignored files with their permissions, and nothing else', async () => {
    await mkdir(join(repo, 'local'));
    await writeFile(join(repo, '.env'), 'TOKEN=1', { mode: 0o600 });
    await writeFile(join(repo, 'local', 'dev key.json'), '{}');
    await writeFile(join(repo, 'untracked.txt'), 'x');
    await writeFile(
      join(repo, '.worktreeinclude'),
      '# comment\n\n.env\r\nlocal/dev key.json\nabsent.txt\na.txt\nuntracked.txt\nlocal\n',
    );
    const workspace = await manager.create({ source: repo });
    expect(await readFile(join(workspace.path, '.env'), 'utf8')).toBe('TOKEN=1');
    expect((await stat(join(workspace.path, '.env'))).mode & 0o777).toBe(0o600);
    expect(await exists(join(workspace.path, 'local', 'dev key.json'))).toBe(true);
    expect(await exists(join(workspace.path, 'untracked.txt'))).toBe(false);
    expect(workspace.state).toBe('ready');
    expect(workspace.error).toContain('untracked.txt (not ignored by Git)');
    expect(workspace.error).toContain('local (not a regular file)');
    expect(workspace.error).not.toContain('absent.txt');
  });

  it('refuses every way out of the repository', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'secret'), 'secret');
    await symlink(join(outside, 'secret'), join(repo, '.env'));
    await mkdir(join(repo, 'local'));
    await symlink(outside, join(repo, 'local', 'link'));
    const hostile = [
      '../outside/secret',
      join(outside, 'secret'),
      'local/../../outside/secret',
      '.env',
      'local/link/secret',
      '.git/config',
      '.GIT/config',
      ':(top).env',
      '~/.ssh/id_rsa',
      'local\\..\\secret',
      './.env',
    ];
    await writeFile(join(repo, '.worktreeinclude'), hostile.join('\n'));
    const target = join(root, 'target');
    git(repo, 'worktree', 'add', '-q', '--detach', target);
    const result = await copyIncludedFiles(repo, target);
    expect(result.copied).toEqual([]);
    expect(result.refused.map(({ path }) => path)).toEqual(hostile);
    expect(git(target, 'status', '--porcelain', '--ignored')).toBe('');
  });

  it('does not follow a link in the new workspace', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    // `local` is ignored here, but a link out of the repository at the base.
    await symlink(outside, join(repo, 'conf'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'link');
    git(repo, 'tag', 'trap');
    git(repo, 'rm', '-q', 'conf');
    await writeFile(join(repo, '.gitignore'), 'conf/\nconf\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'folder');
    await mkdir(join(repo, 'conf'));
    await writeFile(join(repo, 'conf', 'key'), 'k');
    await writeFile(join(repo, '.worktreeinclude'), 'conf/key\n');
    const workspace = await manager.create({ source: repo, baseRef: 'trap' });
    expect(workspace.error).toContain('conf/key');
    expect(await readdir(outside)).toEqual([]);
  });

  it('does not copy a file the base commit would let you commit', async () => {
    git(repo, 'tag', 'before');
    await writeFile(join(repo, '.gitignore'), 'later.key\n');
    git(repo, 'commit', '-qam', 'ignore');
    await writeFile(join(repo, 'later.key'), 'k');
    await writeFile(join(repo, '.worktreeinclude'), 'later.key\n');
    const workspace = await manager.create({ source: repo, baseRef: 'before' });
    expect(await exists(join(workspace.path, 'later.key'))).toBe(false);
  });

  it('copies the rest when one file cannot be read, and says which', async () => {
    await mkdir(join(repo, 'local'));
    await writeFile(join(repo, 'local', 'closed'), 'x', { mode: 0 });
    await writeFile(join(repo, '.env'), 'TOKEN=1');
    await writeFile(join(repo, '.worktreeinclude'), 'local/closed\n.env\n');
    const workspace = await manager.create({ source: repo });
    expect(await exists(join(workspace.path, '.env'))).toBe(true);
    if (process.getuid?.() !== 0) expect(workspace.error).toContain('local/closed (EACCES)');
  });

  it('does not open a file through a link that appeared after the check', async () => {
    await mkdir(join(root, 'outside'));
    await writeFile(join(root, 'outside', 'key'), 'secret');
    await symlink(join(root, 'outside'), join(repo, 'local'));
    await expect(openInside(repo, 'local/key')).rejects.toThrow();
    await rm(join(repo, 'local'));
    await mkdir(join(repo, 'local'));
    await writeFile(join(repo, 'local', 'key'), 'ours');
    const file = await openInside(repo, 'local/key');
    expect(await file.readFile('utf8')).toBe('ours');
    await file.close();
  });

  it('does not create a file through a link that appeared after the check', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(repo, 'local'));
    await expect(createInside(repo, 'local/key', 0o600)).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
    await rm(join(repo, 'local'));
    await mkdir(join(repo, 'local'));
    const file = await createInside(repo, 'local/key', 0o600);
    await file.writeFile('ours');
    await file.close();
    expect(await readFile(join(repo, 'local', 'key'), 'utf8')).toBe('ours');
    await expect(createInside(repo, 'local/key', 0o600)).rejects.toThrow(/EEXIST/);
  });

  it('stops at the entry and size limits, and ignores a linked list', async () => {
    await mkdir(join(repo, 'local'));
    for (const name of ['1', '2', '3']) await writeFile(join(repo, 'local', name), 'xxxx');
    await writeFile(join(repo, '.worktreeinclude'), 'local/1\nlocal/2\nlocal/3\n');
    const target = join(root, 'target');
    git(repo, 'worktree', 'add', '-q', '--detach', target);
    const result = await copyIncludedFiles(repo, target, { entries: 2, totalBytes: 6 });
    expect(result.copied).toEqual(['local/1']);
    expect(result.refused.map(({ reason }) => reason)).toEqual([
      'only the first 2 entries are used',
      'over the size limit',
    ]);
    await rm(join(repo, '.worktreeinclude'));
    await symlink('/etc/passwd', join(repo, '.worktreeinclude'));
    expect((await copyIncludedFiles(repo, target)).refused).toHaveLength(1);
  });
});

describe('the setup script', () => {
  const script = (text: string) =>
    writeFile(
      join(repo, '.deepcode', 'settings.json'),
      JSON.stringify({ workspaces: { setup: text } }),
    );
  const approve = async () => approveSetup(home, repo, await reviewSetup(home, repo));
  const trust = () => new DirectoryTrustStore({ directory: home }).trust(repo, 'full');

  beforeEach(async () => {
    await mkdir(join(repo, '.deepcode'));
    // Most cases are about approval, not confinement; that has its own test.
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ sandbox: { mode: 'danger-full-access' } }),
    );
  });

  it('runs only after its exact text is approved in a trusted folder', async () => {
    await script('touch ran');
    const ran = async (path: string) => exists(join(path, 'ran'));

    // Unfamiliar repository: even an approval on file is not enough.
    await approve();
    const stranger = await manager.create({ source: repo });
    expect(stranger).toMatchObject({ state: 'ready', setup: 'awaiting-trust' });
    await rm(join(home, 'hook-trust.json'));

    // Trusting the folder is not approving the script.
    await trust();
    const unapproved = await manager.create({ source: repo });
    expect(unapproved).toMatchObject({ state: 'ready', setup: 'awaiting-trust' });
    expect(await ran(stranger.path)).toBe(false);
    expect(await ran(unapproved.path)).toBe(false);

    await approve();
    expect(await manager.setup(unapproved.id)).toMatchObject({ setup: 'running' });
    expect(await manager.settled(unapproved.id)).toMatchObject({
      state: 'ready',
      setup: 'succeeded',
    });
    expect(await ran(unapproved.path)).toBe(true);

    // One changed character needs a new approval, also where it already ran.
    await script('touch ran ');
    expect(await manager.create({ source: repo })).toMatchObject({ setup: 'awaiting-trust' });
    expect(await manager.setup(unapproved.id)).toMatchObject({ setup: 'awaiting-trust' });
  });

  it('asks for approval of a script from user settings too', async () => {
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ workspaces: { setup: 'touch ran' } }),
    );
    expect(await manager.create({ source: repo })).toMatchObject({ setup: 'awaiting-trust' });
  });

  it('gets the workspace variables, not the model key, and logs no environment value', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-model-key-value');
    vi.stubEnv('MY_GATEWAY_KEY', 'gateway-key-value');
    vi.stubEnv('REGISTRY_TOKEN', 'first-line-secret\nsecond-line-secret');
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({
        sandbox: { mode: 'danger-full-access' },
        providers: { deepseek: { apiKeyEnv: 'MY_GATEWAY_KEY' } },
      }),
    );
    try {
      await trust();
      await script(
        'printf "%s\\n" "$DEEPCODE_PORT" "$DEEPCODE_ROOT_PATH" "$DEEPCODE_WORKSPACE_PATH" "$DEEPCODE_WORKSPACE_NAME" > local-env; printf "%s" "$DEEPSEEK_API_KEY$MY_GATEWAY_KEY" > key; env; printf "%s" "$REGISTRY_TOKEN" >&2; exit 3',
      );
      await approve();
      const { id } = await manager.create({ source: repo, name: "it's mine" });
      const workspace = await manager.settled(id);
      expect(workspace).toMatchObject({
        state: 'setup-failed',
        setup: 'failed',
        error: 'Setup exited with code 3',
      });
      expect(
        (await readFile(join(workspace.path, 'local-env'), 'utf8')).trim().split('\n'),
      ).toEqual([String(workspace.port), repo, workspace.path, "it's mine"]);
      expect(await readFile(join(workspace.path, 'key'), 'utf8')).toBe('');
      const log = await readFile(manager.setupLog(id), 'utf8');
      const registry = await readFile(registryPath(), 'utf8');
      expect(log).toContain('REGISTRY_TOKEN=$REGISTRY_TOKEN');
      for (const secret of ['sk-model-key-value', 'first-line-secret', 'second-line-secret']) {
        expect(log).not.toContain(secret);
        expect(registry).not.toContain(secret);
      }
      expect((await stat(manager.setupLog(id))).mode & 0o777).toBe(0o600);
      // Failed setup leaves a working checkout behind.
      expect(git(workspace.path, 'symbolic-ref', '--short', 'HEAD')).toBe(workspace.branch);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stops with its children when cancelled, and archiving cancels it', async () => {
    await trust();
    await script('(sleep 2; touch "$DEEPCODE_ROOT_PATH/late") & sleep 30');
    await approve();
    const { id, setup } = await manager.create({ source: repo });
    expect(setup).toBe('running');
    // Another process may not archive underneath it.
    await expect(new WorkspaceManager(home).archive(id)).rejects.toThrow(/setup is running/);
    await manager.archive(id);
    expect((await manager.list())[0]!.state).toBe('archived');

    const second = await manager.create({ source: repo });
    await manager.close();
    expect((await manager.list()).find((w) => w.id === second.id)).toMatchObject({
      state: 'setup-failed',
      error: 'Setup was cancelled',
    });
    await new Promise((done) => setTimeout(done, 2_200));
    expect(await exists(join(repo, 'late'))).toBe(false);
  });

  it('keeps running when archiving is refused for another reason', async () => {
    await trust();
    await script('sleep 30');
    await approve();
    const { id, path } = await manager.create({ source: repo });
    const leave = await enterWorkspace(home, path);
    await expect(manager.archive(id)).rejects.toThrow(/in use by/);
    await leave!();
    await writeFile(join(path, 'a.txt'), 'edited');
    await expect(manager.archive(id)).rejects.toThrow(/uncommitted/);
    expect((await manager.list())[0]).toMatchObject({ state: 'ready', setup: 'running' });
  });

  it.runIf(process.platform === 'darwin')('is confined by the sandbox by default', async () => {
    const escape = join(homedir(), `.dc-setup-escape-${randomUUID()}`);
    await writeFile(join(home, 'settings.json'), '{}');
    await trust();
    await script(`touch inside; touch "${escape}"`);
    await approve();
    const { id, path } = await manager.create({ source: repo });
    try {
      expect(await manager.settled(id)).toMatchObject({ setup: 'failed' });
      expect(await exists(join(path, 'inside'))).toBe(true);
      expect(await exists(escape)).toBe(false);
    } finally {
      await rm(escape, { force: true });
    }
  });

  it('removes the start of truncated output, which may be half a value', () => {
    const env = { TOKEN: 'abcdefghij' };
    const cut = redactEnvironment('fghij and the rest abcdefghij', env, true);
    expect(cut).toBe('[earlier output dropped]\nthe rest $TOKEN');
    expect(redactEnvironment('A=1 abcdefghij', { ...env, A: '1' })).toBe('A=1 $TOKEN');
  });
});

describe('commands in a workspace', () => {
  it('get its variables, and only there', async () => {
    const workspace = await manager.create({ source: repo, name: 'api' });
    expect(await workspaceVariables(home, join(workspace.path, 'src'))).toEqual({
      DEEPCODE_ROOT_PATH: repo,
      DEEPCODE_WORKSPACE_PATH: workspace.path,
      DEEPCODE_WORKSPACE_NAME: 'api',
      DEEPCODE_PORT: String(workspace.port),
    });
    expect(await workspaceVariables(home, repo)).toBeUndefined();
    expect(await workspaceVariables(home, `${workspace.path}-other`)).toBeUndefined();
  });
});
