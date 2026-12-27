import { describe, it, expect, afterEach } from 'vitest';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PersistentShell } from './session.js';
import { ShellRegistry } from './registry.js';

const open = async (): Promise<PersistentShell> =>
  PersistentShell.open({ cwd: await mkdtemp(join(tmpdir(), 'dc-shell-')) });

describe('PersistentShell', () => {
  const opened: PersistentShell[] = [];
  const track = async (): Promise<PersistentShell> => {
    const shell = await open();
    opened.push(shell);
    return shell;
  };
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((s) => s.close()));
  });

  it('runs a command and reports its exit code', async () => {
    const shell = await track();
    const result = await shell.run('echo hello', 10_000);
    expect(result.output).toBe('hello');
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it('starts where it was asked to, whatever the name', async () => {
    const cwd = join(await mkdtemp(join(tmpdir(), 'dc-shell-')), `it's $HOME "here"`);
    await mkdir(cwd);
    const shell = await PersistentShell.open({ cwd });
    opened.push(shell);
    expect((await shell.run('pwd', 10_000)).output).toBe(cwd);
  });

  it('reports a non-zero exit code', async () => {
    const shell = await track();
    expect((await shell.run('bash -c "exit 3"', 10_000)).exitCode).toBe(3);
  });

  it('treats `exit` as closing the shell, because that is what it does', async () => {
    // Not a bug to paper over: `exit` in a real shell ends the session too. The
    // caller is told the shell is gone rather than being handed a dead id.
    const shell = await track();
    const out = await shell.run('exit 3', 10_000);
    expect(out.discarded).toBe(true);
    expect(shell.closed).toBe(true);
  });

  it('keeps the working directory between commands', async () => {
    // The entire point: `cd` in one call is still in effect in the next.
    const shell = await track();
    await shell.run('mkdir -p sub && cd sub', 10_000);
    expect((await shell.run('basename "$PWD"', 10_000)).output).toBe('sub');
  });

  it('keeps environment variables between commands', async () => {
    const shell = await track();
    await shell.run('export GREETING=hi', 10_000);
    expect((await shell.run('echo "$GREETING"', 10_000)).output).toBe('hi');
  });

  it('keeps shell functions between commands', async () => {
    const shell = await track();
    await shell.run('greet() { echo "hey $1"; }', 10_000);
    expect((await shell.run('greet there', 10_000)).output).toBe('hey there');
  });

  it('interleaves stderr with stdout', async () => {
    const shell = await track();
    const out = await shell.run('echo one; echo two >&2; echo three', 10_000);
    expect(out.output.split('\n')).toEqual(['one', 'two', 'three']);
  });

  it('runs multi-line commands', async () => {
    const shell = await track();
    const out = await shell.run('for i in 1 2 3; do\n  echo "n$i"\ndone', 10_000);
    expect(out.output).toBe('n1\nn2\nn3');
  });

  it('is not fooled by a command that prints something sentinel-shaped', async () => {
    // The sentinel is random per session, so this cannot collide by accident.
    const shell = await track();
    const out = await shell.run('echo "__DEEPCODE_deadbeef__ 0"; echo real', 10_000);
    expect(out.output).toContain('real');
    expect(out.exitCode).toBe(0);
  });

  it('does not let a command steal the sentinel through stdin', async () => {
    // `cat` with an inherited stdin would swallow the sentinel line and hang
    // until the deadline. Commands run with stdin closed for exactly this.
    const shell = await track();
    const out = await shell.run('cat', 10_000);
    expect(out.timedOut).toBe(false);
    expect(out.exitCode).toBe(0);
  });

  it('interrupts a command that overruns, and stays usable', async () => {
    const shell = await track();
    const out = await shell.run('sleep 30', 700);
    expect(out.timedOut).toBe(true);
    expect(out.discarded).toBe(false);
    // Still alive, and still holding the state it had.
    expect((await shell.run('echo alive', 10_000)).output).toBe('alive');
  });

  it('refuses to run two commands at once', async () => {
    const shell = await track();
    const first = shell.run('sleep 0.4', 10_000);
    await expect(shell.run('echo second', 10_000)).rejects.toThrow(/already running/);
    await first;
  });

  it('reports as discarded once closed', async () => {
    const shell = await track();
    await shell.close();
    const out = await shell.run('echo anything', 10_000);
    expect(out.discarded).toBe(true);
  });

  it('kills what it started when it closes', async () => {
    const shell = await track();
    const started = await shell.run('sleep 60 & echo "$!"', 10_000);
    const pid = Number(started.output.trim());
    expect(Number.isFinite(pid)).toBe(true);

    await shell.close();
    await new Promise((r) => setTimeout(r, 300));
    // A shell that leaves its children running is the leak this must not have.
    expect(alive(pid)).toBe(false);
  });
});

describe('ShellRegistry', () => {
  it('hands back the same shell for an id', async () => {
    const registry = new ShellRegistry();
    const id = await registry.open({ cwd: tmpdir() });
    await registry.get(id)?.run('export MARK=kept', 10_000);
    expect((await registry.get(id)?.run('echo "$MARK"', 10_000))?.output).toBe('kept');
    await registry.closeAll();
  });

  it('lists what is open and forgets what is closed', async () => {
    const registry = new ShellRegistry();
    const id = await registry.open({ cwd: tmpdir() });
    expect(registry.list().map((s) => s.id)).toEqual([id]);

    expect(await registry.close(id)).toBe(true);
    expect(registry.list()).toEqual([]);
    expect(registry.get(id)).toBeUndefined();
    expect(await registry.close(id)).toBe(false);
  });

  it('refuses to open past the cap rather than accumulating shells', async () => {
    const registry = new ShellRegistry({ maxShells: 2 });
    await registry.open({ cwd: tmpdir() });
    await registry.open({ cwd: tmpdir() });
    await expect(registry.open({ cwd: tmpdir() })).rejects.toThrow(/Too many shells/);
    await registry.closeAll();
  });

  it('closes an idle shell on its own', async () => {
    const registry = new ShellRegistry({ idleTimeoutMs: 150 });
    const id = await registry.open({ cwd: tmpdir() });
    await new Promise((r) => setTimeout(r, 400));
    expect(registry.get(id)).toBeUndefined();
    await registry.closeAll();
  });

  it('restarts the idle countdown when a shell is used', async () => {
    const registry = new ShellRegistry({ idleTimeoutMs: 300 });
    const id = await registry.open({ cwd: tmpdir() });
    await new Promise((r) => setTimeout(r, 200));
    registry.touch(id);
    await new Promise((r) => setTimeout(r, 200));
    expect(registry.get(id)).toBeDefined();
    await registry.closeAll();
  });

  it('closeAll leaves nothing open', async () => {
    const registry = new ShellRegistry();
    await registry.open({ cwd: tmpdir() });
    await registry.open({ cwd: tmpdir() });
    await registry.closeAll();
    expect(registry.list()).toEqual([]);
  });
});

const run = promisify(execFile);
/** Not counting one that has ended but that the system hasn't collected yet. */
const alive = (pid: number): boolean => {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return /^[^ZE]+$/.test(stdout.trim());
};
const gone = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
};

describe('what a shell started', () => {
  it('goes with it when it exits by itself', async () => {
    const shell = await open();
    const pid = Number((await shell.run('sleep 60 >/dev/null 2>&1 & echo "$!"', 10_000)).output);
    expect(alive(pid)).toBe(true);
    await shell.run('exit', 10_000);
    expect(alive(pid)).toBe(false);
  });

  it('goes even if it does not want to', async () => {
    const shell = await open();
    const started = await shell.run(
      `bash -c 'trap "" TERM HUP INT; while :; do sleep 0.1; done' >/dev/null 2>&1 & echo "$!"`,
      10_000,
    );
    await shell.close();
    expect(alive(Number(started.output))).toBe(false);
  });

  it('goes when a command is cancelled, well before the call has to be over', async () => {
    const shell = await open();
    const pid = Number((await shell.run('sleep 60 >/dev/null 2>&1 & echo "$!"', 10_000)).output);
    const controller = new AbortController();
    const running = shell.run('trap "" TERM; sleep 60', 60_000, controller.signal);
    await new Promise((r) => setTimeout(r, 200));
    const started = performance.now();
    controller.abort();
    expect(await running).toMatchObject({ discarded: true, timedOut: false, exitCode: null });
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(alive(pid)).toBe(false);
  });

  it('does not include anything of ours', async () => {
    const shell = await open();
    expect((await shell.run('jobs; echo "[$!]"; wait; ls /dev/fd', 10_000)).output).toBe(
      (await run('/bin/bash', ['-c', 'echo "[]"; ls /dev/fd'])).stdout.trimEnd(),
    );
  });

  it('goes when DeepCode dies', async () => {
    // From the source: a build may be older than what is being tested.
    const hooks = `import { registerHooks } from 'node:module';
      registerHooks({ resolve(name, context, next) {
        try { return next(name, context); }
        catch { return next(name.replace(/\\.js$/, '.ts'), context); }
      } });`;
    const script = `
      const { PersistentShell } = await import(${JSON.stringify(new URL('./session.ts', import.meta.url).href)});
      const shell = await PersistentShell.open({ cwd: process.cwd() });
      const { output } = await shell.run('sleep 60 >/dev/null 2>&1 & echo "$!"', 10_000);
      // The shell itself is busy, so it does not see the end of its input.
      void shell.run('trap "" TERM; sleep 60', 60_000);
      setTimeout(() => process.stdout.write(output + '\\n'), 200);`;
    const load = `data:text/javascript,${encodeURIComponent(hooks)}`;
    const args = ['--experimental-transform-types', '--import', load, '--input-type=module'];
    const host = spawn(process.execPath, [...args, '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const pid = Number(await new Promise((r) => host.stdout.once('data', (d) => r(String(d)))));
    expect(alive(pid)).toBe(true);
    host.kill('SIGKILL');
    expect(await gone(pid)).toBe(true);
  });
});

describe('a registry shared by several runs', () => {
  const registry = new ShellRegistry();
  afterEach(() => registry.closeAll());

  it('closes what one of them used', async () => {
    const cwd = tmpdir();
    const [before, used] = [await registry.open({ cwd }), await registry.open({ cwd })];
    await new Promise((r) => setTimeout(r, 5));
    const start = Date.now();
    await registry.run(used, 'echo hi', 10_000);
    const opened = await registry.open({ cwd });
    await registry.closeUsedSince(start, 'the turn was stopped');
    expect(registry.list().map(({ id }) => id)).toEqual([before]);
    await expect(registry.run(opened, 'echo', 10_000)).rejects.toThrow(/the turn was stopped/);
  });

  it('closes what has another sandbox than there would be now', async () => {
    const cwd = tmpdir();
    const policy = { workspace: cwd, sandboxDefaultMode: 'danger-full-access' as const };
    const id = await registry.open({ cwd, ...policy });
    await registry.closeUnlike(policy);
    expect(registry.get(id)).toBeDefined();
    await registry.closeUnlike({ ...policy, sandboxConfig: { mode: 'read-only' } });
    await expect(registry.run(id, 'echo', 10_000)).rejects.toThrow(/sandbox settings changed/);
  });

  it('tells its host what is open', async () => {
    let changes = 0;
    const watched = new ShellRegistry({ onChange: () => changes++ });
    const id = await watched.open({ cwd: tmpdir() });
    await watched.run(id, '  echo one\necho two', 10_000);
    expect(watched.list()).toMatchObject([{ id, lastCommand: 'echo one', busy: false }]);
    const before = changes;
    await watched.get(id)!.run('exit', 10_000);
    expect(watched.list()).toEqual([]);
    expect(changes).toBe(before + 1);
    await expect(watched.run(id, 'echo', 10_000)).rejects.toThrow(/it exited/);
  });

  it('leaves no shell behind that was still starting', async () => {
    const opening = registry.open({ cwd: tmpdir() });
    const failed = expect(opening).rejects.toThrow(/closed/);
    await registry.closeAll();
    await failed;
    expect(registry.list()).toEqual([]);
  });
});
