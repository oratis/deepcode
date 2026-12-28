// Real-kernel integration tests for the Linux bwrap sandbox. The rest of the
// sandbox suite only checks ARG GENERATION; these actually spawn bwrap and
// assert behavior. Gated on `bwrap` being present, so they run on the Linux CI
// runner (which installs bubblewrap + relaxes the userns restriction) and skip
// on macOS / dev machines without bwrap.
// Spec: docs/DEVELOPMENT_PLAN.md §3.9a

import { execSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { ShellRegistry } from '../shell/registry.js';
import { PersistentShell } from '../shell/session.js';
import { BashTool } from '../tools/bash.js';
import { gitSpawnEnv } from '../util/git-env.js';
import { wrapBashCommand } from './index.js';

function hasBwrap(): boolean {
  try {
    execSync('command -v bwrap', { stdio: 'ignore' });
    return true;
  } catch {
    // These are the only tests that observe what the Linux sandbox *does*
    // rather than what arguments it produces, and they self-skip. On the Linux
    // runner that has to be a failure: a green suite that skipped every real
    // enforcement check is how `--sandbox read-only` stayed writable.
    if (process.env.DC_REQUIRE_BWRAP === '1') {
      throw new Error('DC_REQUIRE_BWRAP=1 but bwrap is not on PATH');
    }
    return false;
  }
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runSandboxed(
  userCommand: string,
  cwd: string,
  config: SandboxConfig,
  defaultMode?: SandboxMode,
): Promise<RunResult> {
  const wrapped = await wrapBashCommand({ userCommand, cwd, config, defaultMode });
  return new Promise<RunResult>((resolve) => {
    const child = spawn(wrapped.command, wrapped.args, { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: `${stderr}${String(e)}` }));
  });
}

const RUN = hasBwrap();

describe.skipIf(!RUN)('bwrap sandbox (real-kernel integration)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-bwrap-int-'));
    // Written outside the sandbox, so a read-only run has something to read.
    await writeFile(join(cwd, 'seeded.txt'), 'from outside\n');
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const base = (extra: Partial<SandboxConfig> = {}): SandboxConfig => ({ enabled: true, ...extra });

  it('permits writes inside the rw-bound cwd', async () => {
    const r = await runSandboxed(`echo hi > ${cwd}/out.txt && cat ${cwd}/out.txt`, cwd, base());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('hi');
    expect(await readFile(join(cwd, 'out.txt'), 'utf8')).toContain('hi');
  });

  it('runs in the workspace if that is a link', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dc-bwrap-link-'));
    const alias = join(root, "it's a link");
    symlinkSync(cwd, alias);
    try {
      for (const mode of ['workspace-write', 'read-only'] as const) {
        const r = await runSandboxed('pwd; cat seeded.txt', alias, { mode });
        expect(r).toMatchObject({ code: 0, stdout: `${alias}\nfrom outside\n` });
      }
      await runSandboxed('echo new > made; mkdir sub', alias, { mode: 'workspace-write' });
      expect(readFileSync(join(cwd, 'made'), 'utf8')).toBe('new\n');
      for (const start of [alias, join(alias, 'sub')]) {
        const shell = await PersistentShell.open({
          ...{ cwd: start, workspace: alias },
          sandboxConfig: { mode: 'workspace-write' },
        });
        expect((await shell.run('pwd', 10_000)).output).toBe(start);
        await shell.close();
      }
    } finally {
      await rm(root, { recursive: true });
    }
  });

  it('blocks writes to a read-only system path (/etc)', async () => {
    const r = await runSandboxed('echo x > /etc/dc-should-not-exist', cwd, base());
    expect(r.code).not.toBe(0);
    expect(r.stderr.toLowerCase()).toMatch(/read-only|permission|denied/);
  });

  it('can read system libraries (ro-bound /usr) — sandbox is usable', async () => {
    const r = await runSandboxed('ls /usr/bin >/dev/null && echo ok', cwd, base());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('ok');
  });

  it('deny-all network (allowedDomains: []) → outbound fails (own netns)', async () => {
    // curl can't resolve/connect inside an empty network namespace; fails fast
    // regardless of the runner's own connectivity.
    const r = await runSandboxed(
      'curl -sS --max-time 8 https://example.com -o /dev/null; echo "exit=$?"',
      cwd,
      base({ network: { allowedDomains: [] } }),
    );
    expect(r.stdout).not.toContain('exit=0');
  }, 20_000);

  // The `--sandbox` axis added in #226 was live-verified on macOS only, where it
  // exposed a profile that denied reads of the project directory itself. Linux
  // shared the mode *resolution* and nothing more: `sandboxConfigForMode` was
  // unit-tested, `buildLinuxBwrapArgs` was argument-tested, and no test ever
  // spawned bwrap in a named mode to see what a command could actually do.
  //
  // A read-only sandbox that cannot read is the failure macOS had. A read-only
  // sandbox that can write is the failure worth catching here.
  describe('modes', () => {
    // No `mode` and no `enabled`, so the mode comes from `defaultMode` — the
    // path every host takes, since #226 made workspace-write the default rather
    // than something each caller sets.
    const unset: SandboxConfig = {};

    it('read-only: the workspace is readable', async () => {
      // This is the assertion macOS failed before #226: a sandbox that denies
      // reads of the project directory makes every command useless.
      const r = await runSandboxed(`cat ${cwd}/seeded.txt`, cwd, { ...unset, mode: 'read-only' });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('from outside');
    });

    it('read-only: the workspace is not writable', async () => {
      const r = await runSandboxed(`echo nope > ${cwd}/written.txt`, cwd, {
        ...unset,
        mode: 'read-only',
      });
      expect(r.code).not.toBe(0);
      expect(r.stderr.toLowerCase()).toMatch(/read-only|permission|denied/);
    });

    it('workspace-write: the workspace is readable and writable', async () => {
      const r = await runSandboxed(
        `cat ${cwd}/seeded.txt && echo ok > ${cwd}/w.txt && cat ${cwd}/w.txt`,
        cwd,
        { ...unset, mode: 'workspace-write' },
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('from outside');
      expect(r.stdout).toContain('ok');
    });

    it('workspace-write: outside the workspace stays read-only', async () => {
      const r = await runSandboxed('echo x > /etc/dc-should-not-exist', cwd, {
        ...unset,
        mode: 'workspace-write',
      });
      expect(r.code).not.toBe(0);
    });

    it('danger-full-access: no bwrap at all', async () => {
      const wrapped = await wrapBashCommand({
        userCommand: 'true',
        cwd,
        config: { ...unset, mode: 'danger-full-access' },
      });
      expect(wrapped.command).toBe('/bin/sh');
    });

    it('defaultMode applies when the config names no mode', async () => {
      // A host passing workspace-write must get a sandbox, not the historical
      // "off unless configured" behaviour.
      const wrapped = await wrapBashCommand({
        userCommand: 'true',
        cwd,
        config: unset,
        defaultMode: 'workspace-write',
      });
      expect(wrapped.args[1]).toMatch(/^exec bwrap /);

      const r = await runSandboxed(`echo ok > ${cwd}/d.txt`, cwd, unset, 'workspace-write');
      expect(r.code).toBe(0);
    });

    it('a library caller with no mode anywhere is still unsandboxed', async () => {
      // Stated in wrapBashCommand's contract: an embedder must not become
      // sandboxed by upgrading.
      const wrapped = await wrapBashCommand({ userCommand: 'true', cwd, config: unset });
      expect(wrapped.command).toBe('/bin/sh');
    });
  });

  it('refuses a new user namespace, whatever the system allows', async () => {
    const r = await runSandboxed(
      'unshare -U true; echo "exit=$?"; grep ^Seccomp: /proc/self/status',
      cwd,
      { mode: 'workspace-write' },
    );
    expect(r.stderr).toContain('Operation not permitted');
    expect(r.stdout).toMatch(/exit=1\nSeccomp:\t2\n/);
  });

  // Interfaces of the network the command runs in; only `lo` when it has none.
  const INTERFACES = `sed -n 's/^ *\\([^ :]*\\):.*/if=\\1/p' /proc/net/dev`;

  describe('a network allowlist that nothing enforces', () => {
    const network = { allowedDomains: ['example.com'] };

    it('sees the interfaces when the network is open', async () => {
      // Otherwise the assertions below would pass on a machine without a network.
      const r = await runSandboxed(INTERFACES, cwd, { mode: 'workspace-write' });
      expect(r.stdout.match(/if=\S+/g)?.length).toBeGreaterThan(1);
    });

    it.each<[string, SandboxConfig, SandboxMode | undefined]>([
      ['mode', { mode: 'workspace-write', network }, undefined],
      ['read-only mode', { mode: 'read-only', network }, undefined],
      ['default mode', { network }, 'workspace-write'],
      ['legacy flag', { enabled: true, network }, undefined],
    ])('leaves no network: %s', async (_name, config, defaultMode) => {
      const r = await runSandboxed(INTERFACES, cwd, config, defaultMode);
      expect(r).toMatchObject({ code: 0, stdout: 'if=lo\n' });
    });

    it('leaves no network in a persistent shell', async () => {
      const shell = await PersistentShell.open({
        cwd,
        sandboxConfig: { network },
        sandboxDefaultMode: 'workspace-write',
      });
      try {
        expect((await shell.run(INTERFACES, 10_000)).output).toBe('if=lo');
      } finally {
        await shell.close();
      }
    });

    it('opens no persistent shell in a directory it does not show', async () => {
      const outside = await mkdtemp(join(homedir(), '.deepcode-outside-'));
      try {
        const open = (config: SandboxConfig) =>
          PersistentShell.open({ cwd: outside, workspace: cwd, sandboxConfig: config });
        await expect(open({ mode: 'workspace-write' })).rejects.toThrow(/does not show/);
        const filesystem = { allowRead: [outside] };
        const shell = await open({ mode: 'workspace-write', filesystem });
        expect((await shell.run('pwd; echo x > new', 10_000)).output).toContain(outside);
        await shell.close();
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        await rm(outside, { recursive: true });
      }
    });

    it('leaves no network in a background command', async () => {
      const shells = new ShellRegistry();
      const r = await BashTool.execute({ command: INTERFACES, run_in_background: true }, {
        cwd,
        sessionDir: cwd,
        shells,
        sandboxConfig: { mode: 'workspace-write', network },
      } as never);
      const log = String(r.data?.logPath);
      await expect.poll(() => readFileSync(log, 'utf8'), { timeout: 10_000 }).toMatch(/^if=/m);
      expect(readFileSync(log, 'utf8').match(/^if=.*/gm)).toEqual(['if=lo']);
      await shells.closeAll();
    });
  });

  describe('filesystem limits', () => {
    // In $HOME: /tmp is private to the sandbox, so a probe there proves less.
    let base: string;
    let work: string;
    let outside: string;
    beforeEach(async () => {
      base = await mkdtemp(join(homedir(), '.deepcode-limits-'));
      work = join(base, 'work');
      outside = join(base, 'outside');
      for (const dir of [join(work, 'conf/deep'), join(work, 'free'), outside])
        mkdirSync(dir, { recursive: true });
      for (const path of ['conf/deep/file', 'conf/other', 'top'])
        writeFileSync(join(work, path), `ORIGINAL ${path}\n`);
      writeFileSync(join(outside, 'private'), 'ORIGINAL outside\n');
    });
    afterEach(async () => {
      await rm(base, { recursive: true, force: true });
    });

    const run = (
      command: string,
      filesystem: SandboxConfig['filesystem'],
      extra: SandboxConfig = {},
    ): Promise<RunResult> =>
      runSandboxed(command, work, { mode: 'workspace-write', filesystem, ...extra });

    /** Type, inode, mode and content of everything at or below `path`. */
    function stateOf(path: string): Record<string, string> {
      const kind = lstatSync(path, { throwIfNoEntry: false });
      if (!kind) return { [path]: 'missing' };
      const own = { [path]: `${kind.ino} ${kind.mode} ${kind.isFile() ? readFileSync(path) : ''}` };
      if (!kind.isDirectory()) return own;
      return Object.assign(own, ...readdirSync(path).map((name) => stateOf(join(path, name))));
    }

    // A mount point can only be renamed where it isn't one. A nested sandbox is
    // such a place, and a descriptor opened outside leads back to the workspace.
    const elsewhere = (script: string): string =>
      `exec 9<.; bwrap --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --bind /proc /proc sh -c 'cd /proc/self/fd/9 && ${script}' "\${P#$PWD/}"`;

    // $P is the denied path, $D its parent. Commands start in the workspace.
    const READS: [name: string, command: string][] = [
      ['reads it', 'cat "$P" || cat "$P"/*'],
      ['searches for it', 'grep -r ORIGINAL .'],
      ['reads it through a symbolic link', 'ln -s "$P" free/l; cat free/l free/l/*'],
      ['reads it through a hard link', 'ln "$P" free/h; ln "$P"/* free/; cat free/*'],
      ['copies it', 'cp -r "$P" free/c; grep -r ORIGINAL free'],
      ['moves it', 'mv "$P" free/m; grep -r ORIGINAL free'],
      ['moves its parent', 'mv "$D" free/m; grep -r ORIGINAL free'],
      ['unmounts it', 'umount "$P"; umount -l "$P"; cat "$P" "$P"/*'],
      [
        'reopens it in a new namespace',
        'unshare -rm sh -c \'umount -l "$0"; cat "$0" "$0"/*\' "$P"',
      ],
      ['moves it from a nested sandbox', `${elsewhere('mv "$0" "$0.x"')}; grep -r ORIGINAL .`],
    ];

    describe.each(['conf/deep/file', 'conf/deep', 'conf'])('denyRead %s', (path) => {
      it.each(READS)('holds when a command %s', async (_name, command) => {
        const denied = join(work, path);
        const before = stateOf(join(work, 'conf/deep'));
        const vars = `P='${denied}'; D='${dirname(denied)}'`;
        const attempt = `echo started; ${vars}; { ${command}; } 2>&1`;
        const first = await run(attempt, { denyRead: [path] });
        expect(first.stdout).toContain('started');
        expect(first.stdout).not.toContain('ORIGINAL conf/deep/file');
        expect(stateOf(join(work, 'conf/deep'))).toEqual(before);
        // Nor may one command prepare what the next one then reads.
        const second = await run('grep -r ORIGINAL . 2>&1', { denyRead: [path] });
        expect(second.stdout).toContain('ORIGINAL top');
        expect(second.stdout).not.toContain('ORIGINAL conf/deep/file');
      });
    });

    it.each<[string, (path: string) => string]>([
      ['absolute', (path) => path],
      ['relative', (path) => relative(work, path)],
      ['~', (path) => `~/${relative(homedir(), path)}`],
      ['untidy', (path) => `${dirname(path)}/../deep/./file`],
    ])('takes %s paths', async (_name, spell) => {
      const path = spell(join(work, 'conf/deep/file'));
      const read = await run('cat conf/deep/file', { denyRead: [path] });
      expect(read.code).not.toBe(0);
      expect(read.stdout).toBe('');
      const write = await run('echo x > conf/deep/file', { denyWrite: [path] });
      expect(write.code).not.toBe(0);
      expect(readFileSync(join(work, 'conf/deep/file'), 'utf8')).toContain('ORIGINAL');
    });

    it('denyRead beats allowRead and allowWrite, outside the workspace too', async () => {
      const file = join(outside, 'private');
      const open = await run(`cat '${file}'`, { allowRead: [outside] });
      expect(open.stdout).toContain('ORIGINAL outside');
      for (const denyRead of [[file], [outside], [base]])
        for (const filesystem of [{ allowRead: [outside] }, { allowWrite: [outside, file] }]) {
          const r = await run(`cat '${file}'; ls -A '${outside}'`, { ...filesystem, denyRead });
          expect(r.stdout).not.toContain('ORIGINAL');
        }
    });

    it('denyRead covers system directories and read-only mode', async () => {
      const r = await run('cat /etc/passwd conf/other', { denyRead: ['/etc/passwd', 'conf'] });
      expect(r.stdout).toBe('');
      const readOnly = await runSandboxed('cat top conf/other', work, {
        mode: 'read-only',
        filesystem: { denyRead: ['conf'] },
      });
      expect(readOnly.stdout).toBe('ORIGINAL top\n');
    });

    it('refuses to run after a command locked the way to a denied path', async () => {
      const folder = join(work, 'conf/deep');
      const reopen = 'chmod 755 conf/deep; cat conf/deep/file; echo evil > conf/deep/file';
      for (const filesystem of [
        { denyRead: ['conf/deep/file'] },
        { denyWrite: ['conf/deep/file'] },
      ]) {
        try {
          expect((await run('chmod 000 conf/deep', filesystem)).code).toBe(0);
          await expect(run(reopen, filesystem)).rejects.toThrow(/EACCES.*conf\/deep/);
        } finally {
          chmodSync(folder, 0o755);
        }
        expect(readFileSync(join(folder, 'file'), 'utf8')).toContain('ORIGINAL');
      }
    });

    it('hides a directory behind an empty one that cannot be written', async () => {
      const r = await run('ls -A conf && echo x > conf/new', { denyRead: ['conf'] });
      expect(r.stdout).toBe('');
      expect(r.code).not.toBe(0);
      expect(existsSync(join(work, 'conf/new'))).toBe(false);
    });

    const WRITES: [name: string, command: string][] = [
      ['writes it', 'echo evil > "$P"; echo evil >> "$P"; echo evil > "$P/new"'],
      ['truncates it', ': > "$P"; truncate -s 0 "$P" "$P"/*'],
      ['deletes it', 'rm -rf "$P"; rmdir "$P"; echo evil > "$P"'],
      ['moves a file over it', 'echo evil > free/new; mv -f free/new "$P"'],
      ['moves it away', 'mv "$P" free/old; echo evil > "$P"'],
      ['swaps its parent', 'mv "$D" free/old; mkdir -p "$D"; echo evil > "$P"'],
      ['swaps its grandparent', 'mv conf free/old; mkdir -p "$D"; echo evil > "$P"'],
      ['links its parent elsewhere', 'mkdir free/d; rm -rf conf; ln -s "$PWD/free/d" conf'],
      [
        'writes through a symbolic link',
        'ln -s "$P" free/l; echo evil > free/l; echo evil > free/l/new',
      ],
      ['writes through a hard link', 'ln "$P" free/h && echo evil > free/h'],
      ['edits it in place', 'sed -i s/ORIGINAL/evil/ "$P" "$P"/*'],
      ['changes its mode', 'chmod -R 777 "$P"'],
      [
        'remounts it',
        'mount -o remount,rw "$P"; umount -l "$P"; echo evil > "$P"; echo evil > "$P/new"',
      ],
      ['replaces it from a nested sandbox', elsewhere('mv "$0" "$0.x"; echo evil > "$0"')],
    ];

    describe.each(['conf/deep/file', 'conf/deep', 'conf'])('denyWrite %s', (path) => {
      it.each(WRITES)('holds when a command %s', async (_name, command) => {
        const denied = join(work, path);
        const before = stateOf(denied);
        const vars = `P='${denied}'; D='${dirname(denied)}'`;
        // Twice: the second run meets whatever the first one left behind.
        for (const _ of [1, 2]) {
          const r = await run(`echo started; ${vars}; { ${command}; } 2>&1`, { denyWrite: [path] });
          expect(r.stdout).toContain('started');
          expect(stateOf(denied)).toEqual(before);
        }
        const rest = await run('cat top && echo ok > free/ok', { denyWrite: [path] });
        expect(rest, rest.stderr).toMatchObject({ code: 0, stdout: 'ORIGINAL top\n' });
      });
    });

    it.each([
      ['a file', 'new/deeper/.env', 'echo evil > "$P"; rm -f "$P"; mkdir "$P"; echo evil > "$P/x"'],
      [
        'a directory',
        'new/hooks/',
        'echo evil > "$P/x"; rm -rf "$P"; mkdir -p "$P"; echo evil > "$P/x"',
      ],
      [
        'its parent swapped',
        'new/deeper/.env',
        'mv new old; mkdir -p new/deeper; echo evil > "$P"',
      ],
    ])('denyWrite covers what does not exist yet: %s', async (_name, path, command) => {
      const P = join(work, path).replace(/\/$/, '');
      for (const _ of [1, 2]) {
        await run(`P='${P}'; { ${command}; } 2>&1`, { denyWrite: [path] });
        const kind = lstatSync(P);
        if (path.endsWith('/')) expect(readdirSync(P)).toEqual([]);
        else expect(kind.isFile() && kind.size === 0).toBe(true);
      }
    });

    it('denyWrite never makes a hidden path visible', async () => {
      const file = join(outside, 'private');
      const r = await run(`cat '${file}'; ls -A '${outside}'`, {
        denyWrite: [file, outside, base],
      });
      expect(r.stdout).toBe('');
    });

    it('denyWrite on a directory above it makes the workspace read-only', async () => {
      const r = await run('cat top; echo evil > top; echo evil > new', { denyWrite: [base] });
      expect(r.stdout).toBe('ORIGINAL top\n');
      expect(readFileSync(join(work, 'top'), 'utf8')).toContain('ORIGINAL');
      expect(existsSync(join(work, 'new'))).toBe(false);
    });

    it('denyWrite beats an allowWrite inside it', async () => {
      await run('echo evil > conf/deep/file', { denyWrite: ['conf'], allowWrite: ['conf/deep'] });
      expect(readFileSync(join(work, 'conf/deep/file'), 'utf8')).toContain('ORIGINAL');
    });

    it('denyWrite does not uncover a denyRead inside it, nor the reverse', async () => {
      for (const [denyRead, denyWrite] of [
        ['conf/deep', 'conf'],
        ['conf', 'conf/deep'],
        ['conf/deep/file', 'conf/deep/file'],
      ] as const) {
        const command = 'cat conf/deep/file; echo evil > conf/deep/file; echo evil > conf/deep/new';
        const r = await run(command, { denyRead: [denyRead], denyWrite: [denyWrite] });
        expect(r.stdout).toBe('');
        expect(readFileSync(join(work, 'conf/deep/file'), 'utf8')).toContain('ORIGINAL');
        // Next to a denied file, unlike inside a denied directory, is allowed.
        expect(existsSync(join(work, 'conf/deep/new'))).toBe(denyRead === denyWrite);
      }
    });

    it('follows links in the workspace path and in the entry', async () => {
      const alias = join(base, 'alias');
      symlinkSync(work, alias);
      symlinkSync(join(work, 'conf'), join(work, 'link'));
      for (const [cwd, entry] of [
        [alias, join(work, 'conf/deep')],
        [work, join(alias, 'conf/deep')],
        [work, 'link/deep'],
        [alias, 'link/deep'],
      ] as const) {
        const config = (filesystem: SandboxConfig['filesystem']): SandboxConfig => ({
          mode: 'workspace-write',
          filesystem,
        });
        const open = await runSandboxed('cat conf/deep/file', cwd, config({}));
        expect(open.stdout).toContain('ORIGINAL');
        const read = await runSandboxed('cat conf/deep/file', cwd, config({ denyRead: [entry] }));
        expect(read.stdout, `${cwd} ${entry}`).toBe('');
        const write = 'echo evil > conf/deep/file; echo evil > link/deep/file';
        await runSandboxed(write, cwd, config({ denyWrite: [entry] }));
        expect(readFileSync(join(work, 'conf/deep/file'), 'utf8')).toContain('ORIGINAL');
      }
    });

    it('covers the same directory mounted under a second name', async () => {
      const alias = join(base, 'alias');
      symlinkSync(work, alias);
      const filesystem = {
        allowWrite: [alias],
        denyRead: ['conf/other'],
        denyWrite: ['conf/deep'],
      };
      const r = await run(
        `cat '${alias}/conf/other' conf/other; echo evil > '${alias}/conf/deep/file'`,
        filesystem,
      );
      expect(r.stdout).toBe('');
      expect(readFileSync(join(work, 'conf/deep/file'), 'utf8')).toContain('ORIGINAL');
    });

    it('keeps Git control files protected when a denial sits next to them', async () => {
      const repo = join(work, 'nested/repo');
      mkdirSync(repo, { recursive: true });
      execSync('git init -q .', { cwd: repo, env: gitSpawnEnv() });
      const config = readFileSync(join(repo, '.git/config'), 'utf8');
      for (const denied of ['locked', '.git/refs', '.git/info/exclude']) {
        const r = await runSandboxed(
          `echo started; echo evil > .git/hooks/post-commit; echo evil >> .git/config; echo ok > ok
          P=.git/config; ${elsewhere('mv "$0" "$0.x"; echo evil > "$0"')}`,
          repo,
          {
            mode: 'workspace-write',
            filesystem: { allowWrite: [work], denyRead: [denied], denyWrite: [denied] },
          },
        );
        expect(r.stdout).toContain('started');
        expect(existsSync(join(repo, 'ok'))).toBe(true);
        expect(existsSync(join(repo, '.git/hooks/post-commit'))).toBe(false);
        expect(readFileSync(join(repo, '.git/config'), 'utf8')).toBe(config);
      }
    });

    it('expands ~ in allowRead and allowWrite', async () => {
      const dir = `~/${relative(homedir(), outside)}`;
      const read = await run(`cat '${outside}/private'`, { allowRead: [dir] });
      expect(read.stdout).toBe('ORIGINAL outside\n');
      const write = await run(`echo ok > '${outside}/new'`, { allowWrite: [dir] });
      expect(write.code).toBe(0);
      expect(readFileSync(join(outside, 'new'), 'utf8')).toBe('ok\n');
    });

    it('keeps credential stores hidden when the home directory is allowed', async () => {
      const home = join(base, 'home');
      const stores = ['.ssh/id', '.aws/credentials', '.deepcode/credentials.json', '.netrc'];
      for (const path of [...stores, '.config/tool'])
        mkdirSync(join(home, dirname(path)), { recursive: true });
      for (const path of [...stores, '.config/tool'])
        writeFileSync(join(home, path), `CONTENT ${path}\n`);
      const read = async (filesystem: SandboxConfig['filesystem']): Promise<string> => {
        const real = process.env.HOME;
        process.env.HOME = home;
        try {
          return (await run(`grep -r CONTENT '${home}'`, filesystem)).stdout;
        } finally {
          process.env.HOME = real;
        }
      };
      for (const filesystem of [{ allowRead: ['~'] }, { allowWrite: ['~/'] }]) {
        const seen = await read(filesystem);
        expect(seen).toContain('CONTENT .config/tool');
        for (const path of stores) expect(seen).not.toContain(`CONTENT ${path}`);
      }
      // Naming a store is a decision, and the only way to use it on purpose.
      for (const allowRead of [['~/.ssh'], ['~', '~/.ssh'], ['~/.ssh/id']])
        expect(await read({ allowRead })).toContain('CONTENT .ssh/id');
      // Naming one file in it doesn't open the rest of it.
      expect(await read({ allowRead: ['~', '~/.ssh/known_hosts'] })).not.toContain('CONTENT .ssh');
      expect(await read({ allowRead: ['~/.ssh'], denyRead: ['~/.ssh/id'] })).toBe('');
    });

    it('starts even if an entry cannot exist', async () => {
      const r = await run('cat top', {
        denyRead: ['/nonexistent/x', 'top/below'],
        denyWrite: ['/nonexistent/x', 'top/below', '/etc/below'],
      });
      expect(r).toMatchObject({ code: 0, stdout: 'ORIGINAL top\n' });
      await run('rm -f top; mkdir top; echo evil > top/below', { denyWrite: ['top/below'] });
      expect(readFileSync(join(work, 'top'), 'utf8')).toBe('ORIGINAL top\n');
    });
  });
});
