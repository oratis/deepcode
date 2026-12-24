// The entry point itself: which data directory a command uses, and what it leaves
// behind. Importing the file runs it, so each case loads a fresh copy.

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DirectoryTrustStore, gitSpawnEnv, WorkspaceManager } from '@deepcode/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const { argv } = process;
const start = process.cwd();
let root: string;
let data: string;
let repo: string;

async function deepcode(cwd: string, ...args: string[]): Promise<unknown> {
  process.chdir(cwd);
  process.argv = [argv[0]!, 'deepcode', ...args];
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, 'write').mockReturnValue(true);
  // A second spy on the same function is the first one, with its calls.
  exit.mockClear();
  vi.resetModules();
  await import('./cli.js');
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 20_000 });
  return exit.mock.calls[0]![0];
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-cli-entry-')));
  [data, repo] = [join(root, 'data'), join(root, 'repo')];
  for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_AUTH_TOKEN']) vi.stubEnv(name, '');
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('DEEPCODE_HOME', data);
  for (const folder of [data, repo, join(root, 'home')]) await mkdir(folder);
});
afterEach(async () => {
  process.chdir(start);
  process.argv = argv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('trusts a directory for the CLI and for what uses DEEPCODE_HOME', async () => {
  const status = () =>
    Promise.all(
      [data, join(root, 'home', '.deepcode')].map((directory) =>
        new DirectoryTrustStore({ directory }).statusFor(repo),
      ),
    );
  expect(await deepcode(repo, 'trust')).toBe(0);
  expect(await status()).toEqual(['trusted', 'trusted']);
  expect(await deepcode(repo, 'trust', '--remove')).toBe(0);
  expect(await status()).toEqual(['untrusted', 'untrusted']);
});

it('a finished session no longer counts as being in its workspace', async () => {
  const git = (...args: string[]) =>
    expect(spawnSync('git', args, { cwd: repo, env: gitSpawnEnv() }).status).toBe(0);
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty');
  const { path } = await new WorkspaceManager(data).create({ source: repo });
  // Fails for want of a key, after it has entered the workspace.
  await deepcode(path, '-p', 'hello');
  const registry = JSON.parse(await readFile(join(data, 'workspaces', 'registry.json'), 'utf8'));
  expect(registry.workspaces[0].turns).toEqual([]);
});
