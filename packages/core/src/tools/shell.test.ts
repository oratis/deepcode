import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ShellRegistry } from '../shell/registry.js';
import { ShellCloseTool, ShellListTool, ShellOpenTool, ShellRunTool } from './shell.js';
import type { ToolContext } from '../types.js';

describe('shell tools', () => {
  let shells: ShellRegistry;
  let ctx: ToolContext;

  beforeEach(() => {
    shells = new ShellRegistry();
    ctx = { cwd: tmpdir(), shells };
  });
  afterEach(async () => {
    await shells.closeAll();
  });

  async function openShell(): Promise<string> {
    const out = await ShellOpenTool.execute({}, ctx);
    return (out.data as { shellId: string }).shellId;
  }

  it('opens a shell and runs commands that build on each other', async () => {
    const id = await openShell();
    await ShellRunTool.execute({ shell_id: id, command: 'export BUILT=yes' }, ctx);
    const out = await ShellRunTool.execute({ shell_id: id, command: 'echo "$BUILT"' }, ctx);

    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('yes');
    expect(out.content).toContain('exit: 0');
  });

  it('reports a failing command as an error', async () => {
    const id = await openShell();
    const out = await ShellRunTool.execute({ shell_id: id, command: 'bash -c "exit 7"' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain('exit: 7');
  });

  it('says the shell is unknown instead of silently opening a new one', async () => {
    const out = await ShellRunTool.execute({ shell_id: 'shell-999', command: 'echo hi' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain('no open shell');
  });

  it('lists and closes shells', async () => {
    const id = await openShell();
    expect((await ShellListTool.execute({}, ctx)).content).toContain(id);

    expect((await ShellCloseTool.execute({ shell_id: id }, ctx)).content).toContain('Closed');
    expect((await ShellListTool.execute({}, ctx)).content).toBe('No shells open.');
  });

  it('closing an unknown shell is stated, not an error', async () => {
    const out = await ShellCloseTool.execute({ shell_id: 'shell-999' }, ctx);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('nothing to close');
  });

  it('points at Bash when the host has no registry', async () => {
    // Silently doing nothing would leave the model waiting on state that never
    // persists; naming the alternative lets it carry on.
    const out = await ShellOpenTool.execute({}, { cwd: tmpdir() });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('Bash tool');
  });

  it('says plainly when a timeout cost the shell its state', async () => {
    const id = await openShell();
    const out = await ShellRunTool.execute(
      { shell_id: id, command: 'sleep 30', timeout: 400 },
      ctx,
    );
    // Interrupted but recovered: the shell survives, so state is intact.
    expect(out.content).toContain('interrupted after 400ms');
    expect(out.content).toContain('still usable');
    expect(await ShellRunTool.execute({ shell_id: id, command: 'echo ok' }, ctx)).toMatchObject({
      isError: false,
    });
  });

  it('resolves a relative cwd against the workspace', async () => {
    const out = await ShellOpenTool.execute({ cwd: '.' }, ctx);
    expect((out.data as { cwd: string }).cwd).toBe(tmpdir());
  });

  it('reports a directory that does not exist', async () => {
    const out = await ShellOpenTool.execute({ cwd: 'missing/directory' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain('There is no directory');
    expect(shells.list()).toEqual([]);
  });

  it('builds the sandbox for the workspace, not for the directory it was asked for', async () => {
    const opened: unknown[] = [];
    const recorder = { open: (opts: unknown) => Promise.resolve(String(opened.push(opts))) };
    for (const cwd of ['..', '/', '.git/hooks'])
      await ShellOpenTool.execute({ cwd }, { ...ctx, shells: recorder } as never);
    expect(opened).toMatchObject([
      { cwd: resolve(tmpdir(), '..'), workspace: tmpdir() },
      { cwd: '/', workspace: tmpdir() },
      { cwd: join(tmpdir(), '.git/hooks'), workspace: tmpdir() },
    ]);
  });

  it('warns that the sandbox policy is fixed at open time', async () => {
    // The shell is wrapped once, when it starts. A model that assumes otherwise
    // would misread a later settings change as applying to an open shell.
    const out = await ShellOpenTool.execute({}, ctx);
    expect(out.content).toContain('sandbox policy is fixed');
  });

  it('says that a network allowlist leaves the shell without a network', async () => {
    const sandboxed = (allowedDomains: string[] | undefined, platform: NodeJS.Platform) =>
      ShellOpenTool.execute({}, {
        ...ctx,
        // Excluding `exec` starts the shell itself unsandboxed: only the message matters here.
        sandboxConfig: { network: { allowedDomains }, excludedCommands: ['exec'] },
        sandboxDefaultMode: 'workspace-write',
        sandboxPlatform: platform,
      } as ToolContext);
    expect((await sandboxed(['example.com'], 'linux')).content).toContain('NO network');
    expect((await sandboxed(undefined, 'linux')).content).not.toContain('NO network');
    // macOS has no per-domain rules, and docs/security-model.md says so.
    expect((await sandboxed(['example.com'], 'darwin')).content).not.toContain('NO network');
  });

  it('warns in its description that full-screen programs do not work', () => {
    expect(ShellOpenTool.definition.description).toContain('vim');
  });
});
