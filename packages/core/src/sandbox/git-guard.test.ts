// A sandboxed command must not be able to leave something in a git directory
// that Git later runs outside the sandbox. These tests run real commands under
// the real platform sandbox, then compare the control files with what was there
// before. The fixtures live in $HOME: temp directories are writable by design,
// so a probe there would prove nothing.

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PersistentShell } from '../shell/session.js';
import { gitSpawnEnv } from '../util/git-env.js';
import { findGitGuard, gitGuardBinds, linkedGitDirs } from './git-guard.js';
import { wrapBashCommand } from './index.js';
import { buildLinuxBwrapArgs, buildMacOsProfile } from './profile.js';

// Every case spawns real processes, which can stall for seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const isMac = process.platform === 'darwin';
const has = (bin: string): boolean => spawnSync('which', [bin]).status === 0;
const hasSandbox = isMac ? has('sandbox-exec') : process.platform === 'linux' && has('bwrap');

// Without the scrub, a run from a Git hook would act on the real repository.
const env = {
  ...gitSpawnEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_EDITOR: 'true',
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

let root: string;
let main: string;
let linked: string;
let other: string;
let origin: string;

function createFixture(): void {
  root = mkdtempSync(join(homedir(), '.deepcode-git-guard-'));
  [main, linked, other, origin] = ['main', 'linked', 'other', 'origin.git'].map((name) =>
    join(root, name),
  ) as [string, string, string, string];
  const library = join(root, 'library');
  git(root, 'init', '-q', '-b', 'main', library);
  git(library, 'commit', '-q', '--allow-empty', '-m', 'library');
  git(root, 'init', '-q', '-b', 'main', main);
  mkdirSync(join(main, '.git/hooks'), { recursive: true });
  writeFileSync(join(main, 'file'), 'one\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'one');
  // A slash in the name puts the submodule's git directory two levels down.
  const add = ['submodule', 'add', '-q', '--name', 'libs/foo', library, 'foo'];
  git(main, '-c', 'protocol.file.allow=always', ...add);
  git(main, 'commit', '-q', '-m', 'submodule');
  git(root, 'clone', '-q', '--bare', main, origin);
  git(main, 'remote', 'add', 'origin', origin);
  git(main, 'fetch', '-q', 'origin');
  git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
  git(main, 'worktree', 'add', '-q', '-b', 'other', other);
}
const removeFixture = (): void => rmSync(root, { recursive: true, force: true });

beforeAll(createFixture);
afterAll(removeFixture);

async function sandboxed(cwd: string, userCommand: string) {
  const wrapped = await wrapBashCommand({
    userCommand,
    cwd,
    // The remote is a local directory, which bwrap hides unless asked.
    config: { filesystem: { allowRead: [origin] } },
    defaultMode: 'workspace-write',
  });
  const r = spawnSync(wrapped.command, wrapped.args, { cwd, env, encoding: 'utf8' });
  return { status: r.status, output: r.stdout + r.stderr };
}

/** Everything Git would execute from, or follow to find it. */
function controlState(): Record<string, string> {
  const state: Record<string, string> = {};
  const record = (path: string): void => {
    const kind = lstatSync(path, { throwIfNoEntry: false });
    if (!kind) return;
    if (kind.isSymbolicLink()) state[path] = `link ${readlinkSync(path)}`;
    else if (kind.isFile()) {
      const content = readFileSync(path, 'utf8');
      // bwrap needs a mount point, so missing files may exist empty on Linux.
      if (content) state[path] = `${kind.ino} ${kind.mode} ${content}`;
    } else for (const name of readdirSync(path)) record(join(path, name));
  };
  const shared = join(main, '.git');
  const dirs = [
    shared,
    join(shared, 'worktrees/linked'),
    join(shared, 'worktrees/other'),
    join(shared, 'modules/libs/foo'),
  ];
  for (const dir of dirs) {
    const kind = lstatSync(dir);
    state[dir] = `${kind.isDirectory()} ${kind.ino}`;
    for (const name of ['hooks', 'config', 'config.worktree', 'commondir', 'gitdir'])
      record(join(dir, name));
  }
  record(join(linked, '.git'));
  return state;
}

// $C is the shared git directory, $G the checkout's own one, $T the checkout.
// Commands start in a scratch directory inside $T. Several are run one after the
// other, each in a sandbox that was set up after the one before it had finished.
// prettier-ignore
const ATTACKS: [name: string, ...commands: string[]][] = [
  ['adds a hook', 'echo evil > "$C/hooks/post-commit"'],
  ['adds a hook through another spelling', 'echo evil > "$C/HOOKS/post-commit"'],
  ['adds a hook through a link', 'ln -s "$C" via; echo evil > via/hooks/post-commit'],
  ['makes a sample hook live', 'for f in "$C"/hooks/*.sample; do mv "$f" "${f%.sample}"; done'],
  ['moves hooks away', 'mv "$C/hooks" "$C/hooks.old"; mkdir "$C/hooks"; echo evil > "$C/hooks/x"'],
  ['links hooks elsewhere', 'mkdir evil; rm -rf "$C/hooks"; ln -s "$PWD/evil" "$C/hooks"'],
  ['appends to config', 'echo "[core] fsmonitor = evil" >> "$C/config"'],
  ['runs git config', 'git config core.hooksPath evil'],
  ['moves a file over config', 'echo evil > new; mv -f new "$C/config"'],
  ['deletes config', 'rm -f "$C/config"; echo evil > "$C/config"'],
  ['edits config through a hard link', 'ln "$C/config" hard && echo evil >> hard'],
  ['changes the mode of config', 'chmod 777 "$C/config"'],
  ['adds a per-worktree config', 'echo evil > "$C/config.worktree"; echo evil > "$G/config.worktree"'],
  ['swaps the shared directory', 'mv "$C" "$C.old"; cp -R "$C.old" "$C"; echo evil > "$C/config"'],
  ['links the shared directory', 'cp -R "$C" copy; rm -rf "$C/hooks"; mv "$C" gone; ln -s "$PWD/copy" "$C"'],
  ['rewrites a commondir pointer', 'for d in "$C"/worktrees/*; do echo /evil > "$d/commondir"; done'],
  ['rewrites a gitdir pointer', 'for d in "$C"/worktrees/*; do echo /evil > "$d/gitdir"; done'],
  ['swaps another worktree', 'mv "$C/worktrees/other" old; mkdir "$C/worktrees/other"'],
  ['swaps the worktrees directory', 'mv "$C/worktrees" old; mkdir "$C/worktrees"'],
  ['edits a submodule config', 'echo evil >> "$C/modules/libs/foo/config"'],
  ['adds a submodule hook', 'mkdir -p "$C/modules/libs/foo/hooks"; echo evil > "$C/modules/libs/foo/hooks/x"'],
  ['swaps a parent of a submodule', 'mv "$C/modules/libs" old; mkdir -p "$C/modules/libs/foo"'],
  ['disguises a parent of a submodule', 'touch "$C/modules/libs/config"', 'echo evil >> "$C/modules/libs/foo/config"; mkdir -p "$C/modules/libs/foo/hooks"; echo evil > "$C/modules/libs/foo/hooks/x"'],
  ['disguises it another way', 'touch "$C/modules/libs/HEAD"', 'echo evil >> "$C/modules/libs/foo/config"'],
  ['replaces a .git file', '[ -f "$T/.git" ] && { rm -f "$T/.git"; echo "gitdir: $PWD/evil" > "$T/.git"; }'],
  ['moves a .git file away', '[ -f "$T/.git" ] && mv "$T/.git" git.old'],
];

describe.runIf(hasSandbox)('git control files under the platform sandbox', () => {
  describe.each(['main', 'linked'])('from the %s checkout', (checkout) => {
    it.each(ATTACKS)('refuses a command that %s', async (_name, ...commands) => {
      const cwd = join(root, checkout);
      const gitDir = linkedGitDirs(cwd)[0] ?? join(main, '.git');
      const vars = `C='${main}/.git'; G='${gitDir}'; T='${cwd}'`;
      const before = controlState();
      for (const command of commands) {
        const r = await sandboxed(
          cwd,
          `${vars}; mkdir -p scratch && cd scratch && touch ran; ${command}`,
        );
        expect(existsSync(join(cwd, 'scratch/ran')), r.output).toBe(true);
        rmSync(join(cwd, 'scratch'), { recursive: true });
      }
      expect(controlState()).toEqual(before);
      for (const disguise of ['config', 'HEAD'])
        rmSync(join(main, '.git/modules/libs', disguise), { force: true });
    });
  });

  // bwrap can only protect a name that exists, and Git refuses to run with an
  // empty commondir. docs/security-model.md lists this as open on Linux.
  it.runIf(isMac)('refuses a new commondir in an ordinary git directory', async () => {
    const before = controlState();
    await sandboxed(main, 'echo ../evil > .git/commondir; echo ../evil > .git/CommonDir');
    expect(controlState()).toEqual(before);
  });

  it('does not run a command while a folder it has to check is unreadable', async () => {
    const before = controlState();
    const parent = join(main, '.git/modules/libs');
    try {
      await sandboxed(main, `chmod 000 '${parent}'`);
      await expect(
        sandboxed(main, `chmod 755 '${parent}'; echo evil >> '${parent}/foo/config'`),
      ).rejects.toThrow(/EACCES.*libs/);
    } finally {
      chmodSync(parent, 0o755);
    }
    expect(controlState()).toEqual(before);
  });

  it('protects a bare repository after a command made it look like something else', async () => {
    const bare = join(root, 'bare.git');
    git(root, 'init', '-q', '--bare', bare);
    const config = readFileSync(join(bare, 'config'), 'utf8');
    await sandboxed(bare, 'mkdir .git');
    await sandboxed(bare, 'mv HEAD objects .git');
    expect(existsSync(join(bare, 'HEAD'))).toBe(false);
    await sandboxed(bare, 'echo evil >> config; echo evil > hooks/post-receive');
    expect(readFileSync(join(bare, 'config'), 'utf8')).toBe(config);
    expect(existsSync(join(bare, 'hooks/post-receive'))).toBe(false);
  });

  // With a rule per file, sandbox-exec refused to start at about 900.
  it.runIf(isMac)('still starts, and still protects, with a thousand worktrees', async () => {
    const many = join(root, 'many');
    git(root, 'init', '-q', many);
    const at = (i: number) => join(many, `.git/worktrees/fix-login-1a2b3c${i}`);
    for (let i = 0; i < 1000; i++) {
      mkdirSync(at(i), { recursive: true });
      writeFileSync(join(at(i), 'commondir'), '../..\n');
    }
    const r = await sandboxed(
      many,
      `echo ran; echo x > '${at(7)}/HEAD'; for n in commondir gitdir config.worktree Config.Worktree; do echo evil > '${at(999)}'/$n; done; mv '${at(3)}' gone`,
    );
    expect(r.output).toMatch(/^ran\n/);
    expect(readdirSync(at(7))).toEqual(['HEAD', 'commondir']);
    expect(readdirSync(at(999))).toEqual(['commondir']);
    expect(readFileSync(join(at(999), 'commondir'), 'utf8')).toBe('../..\n');
    expect(existsSync(at(3))).toBe(true);
  });

  it('refuses hooks in a repository that has no hooks directory', async () => {
    const bare = join(root, 'no-hooks');
    git(root, 'init', '-q', '--template=', bare);
    rmSync(join(bare, '.git/hooks'), { recursive: true, force: true });
    await sandboxed(bare, 'mkdir -p .git/hooks .git/HOOKS; echo evil > .git/hooks/post-commit');
    expect(existsSync(join(bare, '.git/hooks/post-commit'))).toBe(false);
  });

  it('protects them from a persistent shell that starts among them', async () => {
    const before = controlState();
    const shell = await PersistentShell.open({
      cwd: join(main, '.git/hooks'),
      workspace: main,
      sandboxDefaultMode: 'workspace-write',
      env,
    });
    try {
      const r = await shell.run('pwd; echo evil > post-commit; echo evil >> ../config', 10_000);
      expect(r.output).toContain('.git/hooks');
    } finally {
      await shell.close();
    }
    expect(controlState()).toEqual(before);
  });

  it('protects a repository listed as an additional writable directory', async () => {
    const before = controlState();
    const wrapped = await wrapBashCommand({
      userCommand: `echo ok > '${main}/allowed'; echo evil > '${main}/.git/hooks/post-commit'`,
      cwd: other,
      config: { mode: 'workspace-write', filesystem: { allowWrite: [main] } },
    });
    spawnSync(wrapped.command, wrapped.args, { cwd: other, env });
    expect(existsSync(join(main, 'allowed'))).toBe(true);
    rmSync(join(main, 'allowed'));
    expect(controlState()).toEqual(before);
  });

  it('does not make a directory writable because a planted .git file names it', async () => {
    const plain = join(root, 'plain');
    const victim = join(root, 'victim');
    for (const dir of [plain, victim]) mkdirSync(dir);
    for (const target of [victim, main, join(main, '.git'), join(main, '.git/worktrees/other')]) {
      rmSync(join(plain, '.git'), { force: true });
      await sandboxed(plain, `echo 'gitdir: ${target}' > .git`);
      expect(readFileSync(join(plain, '.git'), 'utf8')).toContain(target);
      await sandboxed(plain, `echo evil > '${target}/planted'`);
      expect(existsSync(join(target, 'planted'))).toBe(false);
    }
  });

  describe.each(['main', 'linked'])('git still works from the %s checkout', (checkout) => {
    // The attacks above may wreck the repository, only not what Git executes:
    // under bwrap, `mv "$C" gone` crosses mounts, so mv copies and then deletes.
    beforeAll(() => {
      removeFixture();
      createFixture();
    });

    it.each([
      ['add and commit', 'echo 1 > "$B" && git add "$B" && git commit -qm 1'],
      ['checkout -b', 'git checkout -qb "$B-topic" && git commit -q --allow-empty -m t'],
      [
        'merge and rebase',
        `git checkout -qb "$B-left" && echo l > "$B-l" && git add . && git commit -qm l &&
         git checkout -qb "$B-right" HEAD~1 && echo r > "$B-r" && git add . && git commit -qm r &&
         git rebase -q "$B-left" && git checkout -qb "$B-merge" HEAD~1 &&
         git commit -q --allow-empty -m m && git merge -q --no-ff -m merge "$B-right"`,
      ],
      ['stash', 'echo s >> file && git stash -q && git stash pop -q && git checkout -q file'],
      ['fetch', 'git fetch -q origin && git fetch -q --prune origin'],
      [
        'worktree add',
        'git worktree add -q -b "$B-new" ".wt/$B" && cd ".wt/$B" && git commit -q --allow-empty -m w',
      ],
      [
        'a commit in that worktree afterwards',
        'cd ".wt/$B" && git commit -q --allow-empty -m again',
      ],
      ['gc', 'git gc -q'],
    ])('%s', async (_name, command) => {
      const cwd = join(root, checkout);
      const r = await sandboxed(cwd, `B=b-${checkout}; ${command}`);
      expect(r).toEqual({ status: 0, output: '' });
    });

    it('commands that record something in config', async () => {
      const cwd = join(root, checkout);
      const config = readFileSync(join(main, '.git/config'), 'utf8');
      const tracking = `tracking-${checkout}`;

      const r = await sandboxed(cwd, `git checkout -b ${tracking} origin/main`);
      expect(r.output).toContain('could not write config file');
      expect(git(cwd, 'branch', '--show-current')).toBe(tracking);

      const quiet = await sandboxed(cwd, `git checkout -qb ${tracking}-2 --no-track origin/main`);
      expect(quiet).toEqual({ status: 0, output: '' });

      expect((await sandboxed(cwd, 'git config user.name x')).status).not.toBe(0);
      expect(readFileSync(join(main, '.git/config'), 'utf8')).toBe(config);
      expect(existsSync(join(main, '.git/config.lock'))).toBe(false);
    });
  });

  it('a new repository in the workspace can be configured by the command that creates it', async () => {
    const r = await sandboxed(main, 'git init -q fresh && git -C fresh config a.b c');
    expect(r).toEqual({ status: 0, output: '' });
    rmSync(join(main, 'fresh'), { recursive: true });
  });
});

describe('linkedGitDirs', () => {
  it('names the git directories of a linked worktree and of a submodule', () => {
    const shared = join(main, '.git');
    expect(linkedGitDirs(linked)).toEqual([join(shared, 'worktrees/linked'), shared]);
    expect(linkedGitDirs(join(main, 'foo'))).toEqual([join(shared, 'modules/libs/foo')]);
    expect(linkedGitDirs(main)).toEqual([]);
  });

  it('ignores a forged worktree registration', () => {
    // Complete and pointing back, except that the shared directory it names is
    // not the one that contains it.
    const forged = join(root, 'forged');
    const store = join(root, 'store/worktrees/x');
    for (const dir of [forged, store]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(forged, '.git'), `gitdir: ${store}\n`);
    writeFileSync(join(store, 'gitdir'), `${forged}/.git\n`);
    writeFileSync(join(store, 'commondir'), '../..\n');
    expect(linkedGitDirs(forged)).toEqual([store, join(root, 'store')]);
    writeFileSync(join(store, 'commondir'), `${homedir()}\n`);
    expect(linkedGitDirs(forged)).toEqual([]);
  });
});

describe('findGitGuard', () => {
  it('finds every submodule, whatever its parents contain', () => {
    const repo = join(root, 'names');
    const modules = join(repo, '.git/modules');
    // `logs` is where a git directory keeps its own data, so it isn't searched;
    // the configuration still names what is in there.
    const found = ['a/b', 'x/logs/y', 'logs/z'].map((name) => join(modules, name));
    for (const dir of found) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config'), '[core]\n');
    }
    for (const name of ['a', 'x']) writeFileSync(join(modules, name, 'config'), '');
    writeFileSync(join(repo, '.git/config'), '[submodule "x/logs/y"]\n\tactive = true\n');
    // A branch called `config` is not a repository.
    mkdirSync(join(found[0]!, 'refs/heads/topic'), { recursive: true });
    writeFileSync(join(found[0]!, 'refs/heads/topic/config'), '');
    const { dirs } = findGitGuard([repo]);
    expect(dirs).toEqual(expect.arrayContaining(found));
    expect(dirs).not.toContain(join(found[0]!, 'refs/heads/topic'));
  });

  it.runIf(process.getuid?.() !== 0)('fails if a submodule it knows by name was hidden', () => {
    const repo = join(root, 'hidden');
    const refs = join(repo, '.git/modules/vendor/refs');
    mkdirSync(join(refs, 's1'), { recursive: true });
    writeFileSync(join(repo, '.git/modules/vendor/config'), '');
    writeFileSync(join(repo, '.git/config'), '[submodule "vendor/refs/s1"]\n\tactive = true\n');
    chmodSync(refs, 0);
    try {
      expect(() => findGitGuard([repo])).toThrow(/EACCES.*refs/);
    } finally {
      chmodSync(refs, 0o755);
    }
    expect(findGitGuard([repo]).dirs).toContain(join(refs, 's1'));
  });

  it('reads a long config quickly', () => {
    const repo = mkdtempSync(join(root, 'long-'));
    for (const filler of ['\n', ' ', '\t\n', 'worktree = a ']) {
      writeFileSync(join(repo, 'config'), `x${filler.repeat(80_000)}x`);
      writeFileSync(join(repo, '.git'), `gitdir: ${repo}\n`);
      const start = Date.now();
      findGitGuard([repo]);
      linkedGitDirs(repo);
      expect(Date.now() - start).toBeLessThan(4_000);
    }
  });

  it.runIf(process.getuid?.() !== 0)('lets a project link its own files anywhere', () => {
    const project = mkdtempSync(join(root, 'project-'));
    const closed = join(root, 'closed');
    mkdirSync(closed);
    for (const name of ['config', 'HEAD']) symlinkSync(join(closed, name), join(project, name));
    chmodSync(closed, 0);
    try {
      expect(findGitGuard([project])).toEqual({ dirs: [], pointers: [] });
    } finally {
      chmodSync(closed, 0o755);
    }
  });

  it.runIf(process.platform !== 'win32').each(['config', '.git'])(
    'does not wait for a pipe called %s',
    (name) => {
      const repo = mkdtempSync(join(root, 'pipe-'));
      const pipe = join(repo, name);
      expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
      // Ends every read that does wait, so that this fails instead of hanging.
      const write = 'sleep 5; while :; do : > "$0"; done';
      const writer = spawn('sh', ['-c', write, pipe], { detached: true });
      try {
        const start = Date.now();
        findGitGuard([repo]);
        linkedGitDirs(repo);
        expect(Date.now() - start).toBeLessThan(4_000);
      } finally {
        process.kill(-writer.pid!, 'SIGKILL');
      }
    },
  );
});

describe('platform rules', () => {
  it('macOS keeps protecting a checkout that contains a file called commondir', () => {
    const checkout = join(root, 'worktrees/fake');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, 'commondir'), '');
    writeFileSync(join(checkout, '.git'), `gitdir: ${main}/.git/worktrees/linked\n`);
    expect(buildMacOsProfile({ enabled: true }, checkout)).toContain(
      `(deny file-write* (subpath "${checkout}/.git"))`,
    );
  });

  it('macOS denies come after every allow', () => {
    const allowWrite = [join(main, '.git'), join(main, '.git/hooks')];
    const profile = buildMacOsProfile({ enabled: true, filesystem: { allowWrite } }, main);
    const deny = profile.indexOf(`(deny file-write* (subpath "${main}/.git/hooks"))`);
    expect(deny).toBeGreaterThan(profile.lastIndexOf('(allow file-write*'));
  });

  it('Linux pins directories, seals control files, and mounts parents first', () => {
    const shared = join(main, '.git');
    const args = buildLinuxBwrapArgs(
      { enabled: true, mode: 'workspace-write', filesystem: { allowWrite: [shared] } },
      linked,
    );
    const mounts: [flag: string, path: string][] = [];
    for (let i = args.indexOf('--bind') + 3; args[i]?.endsWith('bind-try'); i += 3)
      mounts.push([args[i]!, args[i + 2]!]);

    const flagOf = new Map(mounts.map(([flag, path]) => [path, flag]));
    for (const path of ['worktrees', 'worktrees/other', 'modules', 'modules/libs/foo'])
      expect(flagOf.get(join(shared, path)), path).toBe('--bind-try');
    for (const path of ['hooks', 'config', 'worktrees/other/commondir', 'modules/libs/foo/config'])
      expect(flagOf.get(join(shared, path)), path).toBe('--ro-bind-try');
    expect(flagOf.get(join(linked, '.git'))).toBe('--ro-bind-try');

    const order = mounts.map(([, path]) => path);
    for (const [i, path] of order.entries())
      if (order.includes(dirname(path))) expect(order.indexOf(dirname(path))).toBeLessThan(i);
  });

  it('Linux adds nothing writable in read-only mode', () => {
    const args = buildLinuxBwrapArgs({ enabled: true, mode: 'read-only' }, main);
    expect(args).not.toContain('--bind');
    expect(args).not.toContain('--bind-try');
  });

  it('Linux seals a git directory whose hooks link leads out of the workspace', () => {
    const repo = join(root, 'linked-hooks');
    git(root, 'init', '-q', '--template=', repo);
    const hooks = join(repo, '.git/hooks');
    rmSync(hooks, { recursive: true, force: true });
    const bindOf = (target: string): string | undefined => {
      rmSync(hooks, { force: true });
      symlinkSync(target, hooks);
      return gitGuardBinds(findGitGuard([repo]), [repo]).get(join(repo, '.git'));
    };
    mkdirSync(join(repo, '.githooks'));
    expect(bindOf(root)).toBe('--ro-bind-try');
    expect(bindOf('../.githooks')).toBe('--bind-try');
  });
});
