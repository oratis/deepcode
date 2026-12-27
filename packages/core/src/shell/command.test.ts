import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BashTool } from '../tools/bash.js';
import { ShellCloseTool, ShellListTool } from '../tools/shell.js';
import { ShellRegistry } from './registry.js';

let cwd: string;
let shells: ShellRegistry;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dc-command-'));
  shells = new ShellRegistry();
});
afterEach(async () => {
  await shells.closeAll();
  await rm(cwd, { recursive: true, force: true });
});

/** Not counting one that has ended but that the system hasn't collected yet. */
const alive = (pid: number): boolean => {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return /^[^ZE]+$/.test(stdout.trim());
};
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });
const start = async (command: string, context: Record<string, unknown> = {}) => {
  const result = await BashTool.execute({ command, run_in_background: true }, {
    ...{ cwd, sessionDir: cwd, shells },
    ...context,
  } as never);
  expect(result.content).toContain('Started command-');
  const { id, logPath } = result.data as { id: string; logPath: string };
  return { id, logPath, says: result.content, log: () => readFile(logPath, 'utf8') };
};
const info = (id: string) => shells.commands().find((command) => command.id === id)!;
const ended = (id: string) =>
  until(() => {
    expect(info(id).endedAt).toBeDefined();
    return info(id);
  });
/** The process that a command wrote the id of. */
const pidIn = (log: () => Promise<string>) =>
  until(async () => {
    const [, pid] = /^pid=(\d+)$/m.exec(await log()) ?? [];
    expect(pid).toBeDefined();
    return Number(pid);
  });

describe('a command in the background', () => {
  it('can be followed in its log, which says how it ended', async () => {
    const { id, log } = await start('echo one; echo two >&2; exit 3');
    expect(await ended(id)).toMatchObject({
      ...{ id: 'command-1', command: 'echo one; echo two >&2; exit 3', cwd },
      ...{ exitCode: 3, stopped: false },
    });
    const text = '$ echo one; echo two >&2; exit 3\none\ntwo\n\n[exit: 3]\n';
    expect(await log()).toBe(text);
    expect(await shells.output(id)).toEqual({ text, cut: false });
  });

  it('writes to a file of its own, not through a link that somebody put there', async () => {
    const [target, logPath] = [join(cwd, 'notes'), join(cwd, 'command.log')];
    await writeFile(target, 'mine');
    await symlink(target, logPath);
    const command = 'echo ran > ran';
    await expect(shells.start({ command, cwd, logPath }, { workspace: cwd })).rejects.toThrow(
      'EEXIST',
    );
    expect(await readFile(target, 'utf8')).toBe('mine');
    expect(shells.commands()).toEqual([]);
    const { logPath: own, id } = await start('echo here');
    await ended(id);
    expect((await stat(own)).mode & 0o777).toBe(0o600);
  });

  it('tells where it can be reached, once it says so', async () => {
    let changes = 0;
    shells = new ShellRegistry({ onChange: () => changes++ });
    const { id } = await start(
      'sleep 0.4; echo "Local: http://localhost:5173/ instead of http://localhost:1/"; sleep 60',
    );
    expect(info(id).url).toBeUndefined();
    const before = changes;
    await until(() => expect(info(id).url).toBe('http://localhost:5173/'));
    expect(changes).toBe(before + 1);
    const { content } = await ShellListTool.execute({}, { shells } as never);
    expect(content).toContain('http://localhost:5173/  log:');
    // Nothing is there any more.
    await shells.close(id);
    expect(info(id).url).toBeUndefined();
  });

  it('does not take an address in the command for one of its own', async () => {
    const { id } = await start(': http://localhost:4000/; echo up; sleep 60');
    await until(async () => expect((await shells.output(id))!.text).toContain('\nup\n'));
    await new Promise((done) => setTimeout(done, 1_000));
    expect(info(id).url).toBeUndefined();
  });

  it('is not read to the beginning when it wrote a lot', async () => {
    const { id } = await start('for i in $(seq 1 20000); do echo "line $i"; done');
    await ended(id);
    const { text, cut } = (await shells.output(id))!;
    expect(cut).toBe(true);
    expect(text).toMatch(/^line \d+\n/);
    expect(text).toMatch(/line 20000\n\n\[exit: 0\]\n$/);
    expect(text.length).toBeLessThanOrEqual(64 * 1024);
  });

  it('ends with everything it started, also what does not want to', async () => {
    const { id, log } = await start(
      `trap "" TERM; sh -c 'trap "" TERM; echo "pid=$$"; while :; do sleep 0.1; done'`,
    );
    const pid = await pidIn(log);
    expect(await shells.close(id)).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(info(id)).toMatchObject({ stopped: true, exitCode: null });
    expect(await log()).toMatch(/\n\[stopped\]\n$/);
    // It is over, so there is nothing more to close.
    expect(await shells.close(id)).toBe(false);
  });

  it('runs as long as what it left behind', async () => {
    const { id, log } = await start('sleep 60 & echo "pid=$!"');
    const pid = await pidIn(log);
    await new Promise((done) => setTimeout(done, 1_500));
    expect(alive(pid)).toBe(true);
    expect(info(id).endedAt).toBeUndefined();
    process.kill(pid);
    expect(await ended(id)).toMatchObject({ exitCode: 0, stopped: false });
  });

  it('gets nothing of ours', async () => {
    const { id, log } = await start('jobs; echo "[$!]"; read -r line || echo closed; ls /dev/fd');
    await ended(id);
    const plain = spawnSync('/bin/sh', ['-c', 'ls /dev/fd'], { encoding: 'utf8' }).stdout;
    expect(await log()).toContain(`\n[]\nclosed\n${plain}\n[exit: 0]`);
  });

  it('ends when DeepCode dies', async () => {
    const hooks = `import { registerHooks } from 'node:module';
      registerHooks({ resolve(name, context, next) {
        try { return next(name, context); }
        catch { return next(name.replace(/\\.js$/, '.ts'), context); }
      } });`;
    const script = `
      const { ShellRegistry } = await import(${JSON.stringify(new URL('./registry.ts', import.meta.url).href)});
      const options = { command: 'sleep 60 & echo "pid=$!"; wait', cwd: process.cwd(), logPath: ${JSON.stringify(join(cwd, 'log'))} };
      await new ShellRegistry().start(options, { workspace: process.cwd() });
      setInterval(() => {}, 1000);`;
    const load = `data:text/javascript,${encodeURIComponent(hooks)}`;
    const args = ['--experimental-transform-types', '--import', load, '--input-type=module'];
    const host = spawn(process.execPath, [...args, '-e', script], { stdio: 'inherit' });
    const pid = await pidIn(() => readFile(join(cwd, 'log'), 'utf8').catch(() => ''));
    expect(alive(pid)).toBe(true);
    host.kill('SIGKILL');
    await until(() => expect(alive(pid)).toBe(false));
  });
});

describe('the owner of a command', () => {
  it('ends those of a turn that was stopped, and leaves older ones', async () => {
    const before = await start('sleep 60');
    await new Promise((done) => setTimeout(done, 5));
    const since = Date.now();
    const during = await start('sleep 60');
    await shells.closeUsedSince(since, 'the turn was stopped');
    expect(info(before.id).endedAt).toBeUndefined();
    expect(info(during.id)).toMatchObject({ stopped: true });
  });

  it('ends what has another sandbox than there would be now', async () => {
    // It may be confined more than the settings say, but they are what counts.
    const network = { allowedDomains: ['example.com'] };
    const policy = { workspace: cwd, sandboxConfig: { network } };
    const { id } = await shells.start(
      { command: 'sleep 60', cwd, logPath: join(cwd, 'log') },
      policy,
    );
    await shells.closeUnlike(policy);
    expect(info(id).endedAt).toBeUndefined();
    await shells.closeUnlike({ ...policy, sandboxConfig: { mode: 'read-only' } });
    expect(info(id).endedAt).toBeDefined();
  });

  it('lets only so many run, and forgets old ones that have ended', async () => {
    shells = new ShellRegistry({ maxCommands: 1 });
    const { id } = await start('sleep 60');
    const more = await BashTool.execute({ command: 'true', run_in_background: true }, {
      cwd,
      sessionDir: cwd,
      shells,
    } as never);
    expect(more).toMatchObject({ isError: true });
    expect(more.content).toMatch(/no more may at once/);
    await shells.close(id);
    for (let i = 0; i < 21; i++) await ended((await start('true')).id);
    expect(shells.commands()).toHaveLength(20);
    expect(info(id)).toBeUndefined();
  });

  it('leaves none behind that was still starting', async () => {
    const logPath = join(cwd, 'log');
    const starting = shells.start({ command: 'sleep 60', cwd, logPath }, { workspace: cwd });
    const failed = expect(starting).rejects.toThrow(/closed/);
    await shells.closeAll();
    await failed;
    expect(shells.commands()).toEqual([]);
    expect(await readFile(logPath, 'utf8')).toContain('[stopped]');
  });

  it('is told when one begins and ends', async () => {
    let changes = 0;
    shells = new ShellRegistry({ onChange: () => changes++ });
    const { id } = await start('sleep 60');
    expect(changes).toBe(1);
    await shells.close(id);
    await until(() => expect(changes).toBe(2));
  });

  it('has to be there', async () => {
    const alone = { cwd, sessionDir: cwd } as never;
    const result = await BashTool.execute({ command: 'true', run_in_background: true }, alone);
    expect(result).toMatchObject({ isError: true });
  });
});

describe('what the agent hears', () => {
  it('is how long the command goes on, and how to end it', async () => {
    const { id, says } = await start('sleep 60');
    expect(says).toContain(`ShellClose({ shell_id: "${id}" })`);
    expect(says).toContain('It goes on after this turn');
    const run = new ShellRegistry({ ofRun: true });
    expect((await start('true', { shells: run })).says).toContain('It ends when this turn does');
    await run.closeAll();

    const ctx = { cwd, shells } as never;
    expect((await ShellListTool.execute({}, ctx)).content).toMatch(
      /^No shells open\.\nIn the background:\ncommand-1 {2}\[running\] {2}sleep 60 {2}log: /,
    );
    expect((await ShellCloseTool.execute({ shell_id: id }, ctx)).content).toBe(`Closed ${id}.`);
    expect((await ShellListTool.execute({}, ctx)).content).toContain('command-1  [stopped]');
  });
});
