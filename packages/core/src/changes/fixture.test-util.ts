// A repository with a remote "on GitHub", for the tests next to this file: the
// user's own Git configuration names an ssh that finds every host in a folder.

import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vi } from 'vitest';

import { gitSpawnEnv } from '../util/git-env.js';
import { openCheckout, uncommittedFiles } from './checkout.js';
import { ChangeManager } from './delivery.js';

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export interface Fixture {
  root: string;
  repo: string;
  /** The repository the remote leads to. */
  hosted: string;
  /** The DeepCode data directory. */
  data: string;
  changes: ChangeManager;
  /** What the desktop app would ask for after looking at the folder now. */
  seen(
    cwd: string,
    message?: string,
    only?: string[],
  ): Promise<Parameters<ChangeManager['commit']>[1]>;
  /** A program that leaves a trace if anything runs it. */
  trap(name: string): Promise<{ program: string; sprung: () => Promise<boolean> }>;
  remove(): Promise<void>;
}

export async function fixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dc-changes-')));
  const [data, repo, home] = [join(root, 'data'), join(root, 'repo'), join(root, 'home')];
  const hosted = join(root, 'hosted/octo/app.git');
  await Promise.all([repo, home, hosted].map((path) => mkdir(path, { recursive: true })));
  const ssh = join(root, 'ssh');
  await writeFile(ssh, `#!/bin/sh\nshift\ncd '${join(root, 'hosted')}' && eval "$1"\n`);
  await chmod(ssh, 0o755);
  await writeFile(
    join(home, '.gitconfig'),
    `[user]
 name = Tester
 email = tester@example.invalid
[core]
 sshCommand = ${ssh}
[ssh]
 variant = simple
[init]
 defaultBranch = main
`,
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', '');
  git(hosted, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\n');
  await writeFile(join(repo, 'b.txt'), 'b\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:octo/app.git');
  git(repo, 'push', '-q', 'origin', 'main');
  const changes = new ChangeManager(data);
  return {
    root,
    repo,
    hosted,
    data,
    changes,
    async seen(cwd, message = 'Change it', only) {
      const status = await changes.status(cwd);
      const files = await uncommittedFiles((await openCheckout(data, cwd))!);
      return {
        branch: status.branch!,
        head: status.head ?? '',
        message,
        files: files
          .filter(({ path }) => !only || only.includes(path))
          .map(({ path, version }) => ({ path, version: version! })),
      };
    },
    async trap(name) {
      const program = join(root, name);
      const trace = `${program}.ran`;
      await writeFile(program, `#!/bin/sh\ntouch '${trace}'\ncat\n`);
      await chmod(program, 0o755);
      return {
        program,
        sprung: () =>
          readFile(trace).then(
            () => true,
            () => false,
          ),
      };
    },
    async remove() {
      await changes.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
  };
}
