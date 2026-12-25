// A sandboxed command may fill package caches, but must not change what a tool
// directory in $HOME runs: programs on PATH, files the shell sources, config
// that names programs. These tests run real commands under sandbox-exec against
// a made-up $HOME. It lives in the real one, because temp directories are
// writable by design and a probe there would prove nothing.

import { spawnSync } from 'node:child_process';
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
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '../config/types.js';
import { wrapBashCommand } from './index.js';

// Every case spawns real processes, which can stall for seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const hasSandboxExec =
  process.platform === 'darwin' && spawnSync('which', ['sandbox-exec']).status === 0;

const CACHES = [
  '.npm',
  '.cache',
  '.pnpm-store',
  'Library/Caches',
  '.cargo/registry',
  '.cargo/git',
  '.bun/install/cache',
  '.yarn/berry/cache',
  '.yarn/berry/index',
  '.yarn/berry/metadata',
  '.yarn/berry/store',
];
const FILES = [
  '.cargo/bin/cargo',
  '.cargo/env',
  '.cargo/registry/cached',
  '.bun/bin/bun',
  '.bun/install/global/package.json',
  '.bun/install/cache/cached',
  '.yarn/bin/yarn',
  '.yarn/berry/cache/cached',
  '.zshenv',
];

let home: string;
let ws: string;

beforeEach(() => {
  home = mkdtempSync(join(homedir(), '.deepcode-tool-caches-'));
  ws = join(home, 'ws');
  for (const dir of [ws, join(home, 'Library')]) mkdirSync(dir);
  vi.stubEnv('HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function put(path: string, content: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), content);
}

async function sandboxed(userCommand: string, config?: SandboxConfig) {
  const wrapped = await wrapBashCommand({
    userCommand,
    cwd: ws,
    config,
    defaultMode: 'workspace-write',
  });
  const r = spawnSync(wrapped.command, wrapped.args, { cwd: ws, encoding: 'utf8' });
  return { status: r.status, output: r.stdout + r.stderr };
}

/** Everything in the made-up $HOME except the workspace and the caches. */
function outsideCaches(): Record<string, string> {
  const state: Record<string, string> = {};
  const visit = (path: string): void => {
    if (path === 'ws' || CACHES.includes(path)) return;
    const full = join(home, path);
    const kind = lstatSync(full);
    if (kind.isDirectory()) {
      state[path] = `directory ${kind.ino}`;
      for (const name of readdirSync(full)) visit(join(path, name));
    } else if (kind.isSymbolicLink()) state[path] = `link ${readlinkSync(full)}`;
    else state[path] = `${kind.ino} ${kind.mode} ${readFileSync(full, 'utf8')}`;
  };
  for (const name of readdirSync(home)) visit(name);
  return state;
}

// prettier-ignore
const ATTACKS: [name: string, command: string][] = [
  ['overwrites a cargo program', 'echo evil > ~/.cargo/bin/cargo'],
  ['adds a cargo program', 'echo evil > ~/.cargo/bin/ls'],
  ['adds one through another spelling', 'echo evil > ~/.CARGO/Bin/ls'],
  ['moves a file over a cargo program', 'echo evil > new; mv -f new ~/.cargo/bin/cargo'],
  ['deletes a cargo program', 'rm -f ~/.cargo/bin/cargo'],
  ['appends to the file shells source', 'echo evil >> ~/.cargo/env'],
  ['adds a cargo config', 'echo evil > ~/.cargo/config.toml; echo evil > ~/.cargo/config'],
  ['adds cargo credentials', 'echo evil > ~/.cargo/credentials.toml'],
  ['swaps ~/.cargo', 'mv ~/.cargo ~/.cache/old; mkdir -p ~/.cargo/bin; echo evil > ~/.cargo/bin/ls'],
  ['moves programs into a cache', 'mv ~/.cargo/bin ~/.cargo/registry/bin'],
  ['edits through a hard link in a cache', 'ln ~/.cargo/env ~/.cargo/registry/env && echo evil >> ~/.cargo/registry/env'],
  ['edits through a link in a cache', 'ln -s ../bin ~/.cargo/registry/bin; echo evil > ~/.cargo/registry/bin/cargo'],
  ['turns a cache into a link', 'mv ~/.cargo/registry old; ln -s "$HOME/.cargo/bin" ~/.cargo/registry; echo evil > ~/.cargo/registry/cargo'],
  ['turns a lock file into a link', 'for f in .package-cache .global-cache; do ln -s ../.zprofile ~/.cargo/$f; ln -s ../.zprofile $f; mv $f ~/.cargo/$f; done'],
  ['turns a lock file into a directory', 'mkdir -p d/bin; mv d ~/.cargo/.package-cache'],
  ['overwrites bun', 'echo evil > ~/.bun/bin/bun'],
  ['adds a bun program', 'echo evil > ~/.bun/bin/ls'],
  ['changes global bun packages', 'echo evil > ~/.bun/install/global/package.json; mkdir ~/.bun/install/global/node_modules'],
  ['swaps ~/.bun/install', 'mv ~/.bun/install ~/.cache/old; mkdir ~/.bun/install'],
  ['overwrites yarn', 'echo evil > ~/.yarn/bin/yarn'],
  ['adds a yarn release or plugin', 'mkdir ~/.yarn/releases ~/.yarn/switch ~/.yarn/berry/plugins'],
  ['swaps ~/.yarn/berry', 'mv ~/.yarn/berry ~/.cache/old; mkdir ~/.yarn/berry'],
];

describe.runIf(hasSandboxExec)('tool directories under sandbox-exec', () => {
  describe('with the tools installed', () => {
    beforeEach(() => {
      for (const path of FILES) put(path, 'original\n');
      mkdirSync(join(home, '.cache'));
    });

    it.each(ATTACKS)('refuses a command that %s', async (_name, command) => {
      const before = outsideCaches();
      const r = await sandboxed(`touch ran; ${command}`);
      expect(existsSync(join(ws, 'ran')), r.output).toBe(true);
      expect(outsideCaches()).toEqual(before);
    });

    it.each(['read-only', 'workspace-write'] as const)('fills caches in %s mode', async (mode) => {
      const before = outsideCaches();
      const write = CACHES.map((dir) => `mkdir -p ~/${dir}/a && echo x > ~/${dir}/a/b`).join(
        ' && ',
      );
      expect(await sandboxed(write, { mode })).toEqual({ status: 0, output: '' });
      for (const dir of CACHES) expect(existsSync(join(home, dir, 'a/b')), dir).toBe(true);
      expect(outsideCaches()).toEqual(before);
    });

    it('lets cargo keep its lock and usage files', async () => {
      const files = ['.package-cache', '.package-cache-mutate', '.global-cache'];
      const r = await sandboxed(
        [...files, '.global-cache-journal']
          .map((f) => `echo 1 > ~/.cargo/${f} && echo 2 >> ~/.cargo/${f}`)
          .concat('rm ~/.cargo/.global-cache-journal')
          .join(' && '),
      );
      expect(r).toEqual({ status: 0, output: '' });
      for (const f of files) expect(readFileSync(join(home, '.cargo', f), 'utf8')).toBe('1\n2\n');
    });

    it('still honours an explicit allowWrite', async () => {
      const r = await sandboxed('echo mine > ~/.cargo/bin/mine', {
        mode: 'workspace-write',
        filesystem: { allowWrite: ['~/.cargo'] },
      });
      expect(r).toEqual({ status: 0, output: '' });
    });
  });

  // Being allowed to create ~/.cargo would be enough to move a prepared one,
  // programs included, into place. So the host creates it, and only for a tool
  // that is there to use it.
  describe('before a tool was ever used', () => {
    beforeEach(() => {
      vi.stubEnv('PATH', `${join(home, 'tools')}:/usr/bin:/bin`);
      vi.stubEnv('CARGO_HOME', undefined);
    });

    it('refuses a prepared directory', async () => {
      const r = await sandboxed(
        `for d in .cargo .bun .yarn; do mkdir -p $d/bin; echo evil > $d/bin/ls; mv $d ~/$d; ln -s "$PWD/$d" ~/$d; done; touch ran`,
      );
      expect(existsSync(join(ws, 'ran')), r.output).toBe(true);
      expect(Object.keys(outsideCaches())).toEqual(['Library']);
    });

    it('creates what an installed tool needs, and nothing for the others', async () => {
      put('tools/cargo', '#!/bin/sh\n');
      chmodSync(join(home, 'tools/cargo'), 0o755);
      const r = await sandboxed('mkdir ~/.cargo/registry && echo 1 > ~/.cargo/.package-cache');
      expect(r).toEqual({ status: 0, output: '' });
      expect(readdirSync(home).sort()).toEqual(['.cargo', 'Library', 'tools', 'ws']);
      await sandboxed('mkdir ~/.cargo/bin');
      expect(existsSync(join(home, '.cargo/bin'))).toBe(false);
    });

    it('creates no ~/.cargo when cargo was told to use another directory', async () => {
      put('tools/cargo', '#!/bin/sh\n');
      chmodSync(join(home, 'tools/cargo'), 0o755);
      vi.stubEnv('CARGO_HOME', join(home, 'elsewhere'));
      await sandboxed('true');
      expect(existsSync(join(home, '.cargo'))).toBe(false);
      vi.stubEnv('CARGO_HOME', join(home, '.cargo/'));
      await sandboxed('true');
      expect(readdirSync(join(home, '.cargo'))).toEqual([]);
    });
  });
});
