import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import {
  DirectoryTrustStore,
  gitSpawnEnv,
  writeSettings,
  type WorkspaceRecord,
} from '@deepcode/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseArgs } from './parse-args.js';
import { runWorkspaceCommand } from './workspace-cmd.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
let directory: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitSpawnEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function sink() {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
}

async function run(argv: string[], cwd = repo) {
  const out = sink();
  const err = sink();
  const code = await runWorkspaceCommand(argv, {
    cwd,
    directory,
    output: out.stream,
    errOutput: err.stream,
  });
  return { code, out: out.text(), err: err.text() };
}

async function create(...argv: string[]): Promise<WorkspaceRecord> {
  const { code, out, err } = await run(['create', ...argv, '--json']);
  expect(err).toBe('');
  expect(code).toBe(0);
  return JSON.parse(out) as WorkspaceRecord;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-workspace-cmd-')));
  directory = join(root, 'data');
  repo = join(root, 'repo');
  await mkdir(directory);
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'one');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('deepcode workspace', () => {
  it('creates, lists, reports and archives, as text and as JSON', async () => {
    const made = await run(['create', 'Fix login']);
    expect(made.code).toBe(0);
    expect(made.out).toMatch(/^Fix login \(ws-[0-9a-f]{16}\) — ready\n/);
    expect(made.out).toMatch(/ports {4}20000-20009/);
    const other = await create('--from', 'main', '--branch', 'feature/other');
    expect(other).toMatchObject({ branch: 'feature/other', baseRef: 'main', state: 'ready' });

    const listed = JSON.parse((await run(['list', '--json'])).out) as WorkspaceRecord[];
    expect(listed.map(({ name }) => name).sort()).toEqual(['Fix login', other.name].sort());
    expect((await run([])).out).toContain('2 workspace(s).');

    await writeFile(join(other.path, 'new.txt'), 'x');
    // Without a name: the workspace you are standing in.
    const status = await run(['status', '--json'], other.path);
    expect(JSON.parse(status.out)).toMatchObject({ id: other.id, dirtyFiles: 1, ahead: 0 });

    const refused = await run(['archive', other.id]);
    expect(refused).toMatchObject({ code: 1, out: '' });
    expect(refused.err).toMatch(/uncommitted or untracked/);
    expect(await readFile(join(other.path, 'new.txt'), 'utf8')).toBe('x');

    const archived = await run(['archive', 'Fix login', '--json']);
    expect(JSON.parse(archived.out)).toMatchObject({ archived: true });
    expect(git(repo, 'branch', '--list', 'dc/fix-login-*')).not.toBe('');
    expect((await run(['list'])).out).toContain('1 archived (--all shows them)');
    expect(JSON.parse((await run(['list', '--all', '--json'])).out)).toHaveLength(2);
  });

  it('shows a setup script, and runs it only after that exact text is approved', async () => {
    const settings = join(repo, '.deepcode', 'settings.json');
    await writeSettings(settings, {
      workspaces: { setup: 'touch prepared # \u202e\u001b[2K harmless' },
    });
    const made = await run(['create', 'one']);
    expect(made.code).toBe(0);
    expect(made.err).toMatch(/has not run: it needs your approval/);
    const [{ id, path }] = JSON.parse((await run(['list', '--json'])).out) as [WorkspaceRecord];

    const shown = await run(['setup']);
    // Text that would redraw the terminal or reverse itself is spelled out.
    expect(shown.out).toContain('touch prepared # \\u{202e}\\u{1b}[2K harmless');
    const hash = /--trust ([0-9a-f]{64})/.exec(shown.out)![1]!;
    expect((await run(['setup', '--trust', 'f'.repeat(64)])).code).toBe(2);
    // Approving a script does not trust the repository, nor the reverse.
    const untrusted = await run(['setup', '--trust', hash]);
    expect(untrusted).toMatchObject({ code: 2 });
    expect(untrusted.err).toMatch(/deepcode trust/);
    await new DirectoryTrustStore({ directory }).trust(repo, 'full');
    expect((await run(['setup', id])).err).toMatch(/needs your approval/);
    expect(await exists(join(path, 'prepared'))).toBe(false);

    expect((await run(['setup', '--trust', hash])).out).toContain('(approved)');
    const ran = await run(['setup', 'one', '--json']);
    expect(ran.code).toBe(0);
    expect(JSON.parse(ran.out)).toMatchObject({ id, setup: 'succeeded' });
    expect(await exists(join(path, 'prepared'))).toBe(true);

    await writeSettings(settings, { workspaces: { setup: 'touch changed; exit 4' } });
    const second = await run(['create', 'two']);
    expect(second.err).toMatch(/needs your approval/);
    const next = /--trust ([0-9a-f]{64})/.exec((await run(['setup'])).out)![1]!;
    const failed = await run(['setup', 'two', '--trust', next]);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('setup-failed');
    expect(failed.err).toMatch(/workspace is usable\. Log: /);
  });

  it('refuses bad usage and ambiguous names', async () => {
    for (const argv of [
      ['nonsense'],
      ['constructor'],
      ['archive'],
      ['create', 'a', 'b'],
      ['create', '--force'],
      ['archive', 'x', '--branch', 'y'],
    ])
      expect(await run(argv), argv.join(' ')).toMatchObject({ code: 2, out: '' });
    expect((await run(['create', '--from', 'nowhere'])).err).toMatch(/No commit found/);
    expect((await run(['create'], root)).code).toBe(1);
    await create('same');
    await create('same');
    expect((await run(['archive', 'same'])).err).toMatch(/Several workspaces.*Use an ID: ws-/);
    expect((await run(['status'])).err).toMatch(/not in a workspace/);
    expect((await run(['--help'])).code).toBe(0);
  });
});

describe('parseArgs', () => {
  it('hands everything after `workspace` to the command, and nothing otherwise', () => {
    expect(parseArgs(['-C', '/repo', 'workspace', 'create', '--from', 'main'])).toMatchObject({
      cwd: '/repo',
      workspace: ['create', '--from', 'main'],
      unknownFlags: [],
    });
    expect(parseArgs(['-p', 'workspace']).workspace).toBeUndefined();
    expect(parseArgs(['skills', 'workspace']).positional).toEqual(['skills', 'workspace']);
    expect(parseArgs(['--from', 'main']).unknownFlags).toEqual(['--from']);
  });
});
