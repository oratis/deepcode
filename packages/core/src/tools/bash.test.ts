import type { ChildProcess } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackgroundCommandOptions } from '../shell/command.js';
import { ShellRegistry, type ShellPolicy } from '../shell/registry.js';
import { NetworkSandboxUnavailable, resolveSandboxMode } from '../sandbox/index.js';
import type { NetworkSandboxHandle, SpawnNetworkSandboxOpts } from '../sandbox/index.js';
import { BashTool, bashProcessOutput } from './bash.js';

// A fake network-sandbox handle: stdout emits `text` then ends; `exited`
// resolves with `code` once stdout drains (so output is captured first).
function fakeNetHandle(text: string, code: number): NetworkSandboxHandle {
  const stdout = Readable.from([Buffer.from(text)]);
  const stderr = Readable.from([]);
  const child = { stdout, stderr } as unknown as ChildProcess;
  const exited = new Promise<number | null>((res) => stdout.once('end', () => res(code)));
  return { child, exited, close: async () => {} };
}

describe('BashTool', () => {
  let tmp: string;
  const shells = new ShellRegistry({ maxCommands: 20 });
  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'dc-bash-'));
  });
  afterAll(async () => {
    await shells.closeAll();
    await rm(tmp, { recursive: true, force: true });
  });

  it('runs a simple command and captures stdout', async () => {
    const r = await BashTool.execute({ command: 'echo hello-deepcode' }, { cwd: tmp });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('hello-deepcode');
    expect(r.content).toMatch(/exit: 0/);
    expect(r.data?.exitCode).toBe(0);
  });

  it('captures stderr separately', async () => {
    const r = await BashTool.execute({ command: 'echo nope >&2; exit 3' }, { cwd: tmp });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('nope');
    expect(r.content).toMatch(/exit: 3/);
  });

  it('keeps raw process channels available to the host but out of serialized tool results', async () => {
    const result = await BashTool.execute(
      { command: `printf '%s' '{"decision":"deny"}'; printf diagnostic >&2` },
      { cwd: tmp },
    );
    expect(bashProcessOutput(result)).toEqual({
      stdout: '{"decision":"deny"}',
      stderr: 'diagnostic',
      truncated: false,
    });
    const serialized = JSON.parse(JSON.stringify(result));
    expect(serialized.content).toBe(result.content);
    expect(bashProcessOutput(serialized)).toBeUndefined();
    expect(serialized.data.stdout).toBeUndefined();
    expect(serialized.data.stderr).toBeUndefined();
  });

  it('respects timeout', async () => {
    const r = await BashTool.execute({ command: 'sleep 5', timeout: 200 }, { cwd: tmp });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/killed by timeout/i);
  }, 5000);

  it('aborts the foreground process tree', async () => {
    if (process.platform === 'win32') return;
    const marker = join(tmp, 'orphan-marker.txt');
    const ac = new AbortController();
    const pending = BashTool.execute(
      { command: `(sleep 0.4; echo orphan > "${marker}") & wait`, timeout: 5_000 },
      { cwd: tmp, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 50);

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted by user/i);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect(access(marker)).rejects.toThrow();
  }, 5000);

  it('runs in the given cwd', async () => {
    const r = await BashTool.execute({ command: 'pwd' }, { cwd: tmp });
    // macOS resolves /tmp → /private/tmp via symlink. Check just the suffix to be portable.
    const suffix = tmp.replace(/^\/tmp\//, '').replace(/^\/private\/tmp\//, '');
    expect(r.content).toContain(suffix);
  });

  // ── selective network allowlist wiring (M3.5-ext) ────────────────────────
  // platform + spawner are injected so these run on any OS without real bwrap.
  const allowlistCtx = (extra: Record<string, unknown>) => ({
    cwd: tmp,
    sandboxConfig: { enabled: true, network: { allowedDomains: ['example.com'] } },
    sandboxPlatform: 'linux',
    ...extra,
  });

  it('routes a non-empty allowlist through the network sandbox', async () => {
    let called = false;
    const r = await BashTool.execute(
      { command: 'echo ignored-by-fake' },
      allowlistCtx({
        sandboxNetSpawn: async () => {
          called = true;
          return fakeNetHandle('net-sandbox-ran\n', 0);
        },
      }) as never,
    );
    expect(called).toBe(true);
    expect(r.content).toContain('net-sandbox-ran');
    expect(r.data?.exitCode).toBe(0);
    expect(r.isError).toBeFalsy();
  });

  it('fails closed to deny-all-net when the network sandbox is unavailable', async () => {
    const r = await BashTool.execute(
      { command: 'echo fallback-ran' },
      allowlistCtx({
        sandboxNetSpawn: async () => {
          throw new NetworkSandboxUnavailable('cannot bind DNS proxy on 127.0.0.1:53');
        },
      }) as never,
    );
    // The fail-closed note is surfaced, and the command still ran (reached the
    // close handler via the deny-all-net fallback wrap).
    expect(r.content).toContain('network allowlist unavailable');
    expect(r.content).toMatch(/exit:/);
  }, 10000);

  it('disables network for background commands under an allowlist', async () => {
    const r = await BashTool.execute(
      { command: 'echo bg', run_in_background: true },
      allowlistCtx({ sessionDir: tmp, shells }) as never,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('not supported for background');
  }, 5000);

  it('tells the owner of a background command what settings it is confined by', async () => {
    const asked: Array<[BackgroundCommandOptions, ShellPolicy]> = [];
    const owner = {
      start: async (...args: (typeof asked)[number]) => {
        asked.push(args);
        return { id: 'command-1', pid: 1 };
      },
    };
    const ctx = allowlistCtx({ sandboxDefaultMode: 'workspace-write', shells: owner }) as never;
    await BashTool.execute({ command: 'npm run dev', run_in_background: true }, ctx);
    const [[options, policy]] = asked as [(typeof asked)[number]];
    const { sandboxConfig } = allowlistCtx({});
    expect(policy).toEqual({
      workspace: tmp,
      sandboxConfig,
      sandboxDefaultMode: 'workspace-write',
    });
    expect(options).toMatchObject({ command: 'npm run dev', cwd: tmp });
    expect(options.sandboxConfig!.network!.allowedDomains).toEqual([]);
  });

  it('reports a background command that cannot start', async () => {
    const r = await BashTool.execute({ command: 'true', run_in_background: true }, {
      cwd: join(tmp, 'missing'),
      sessionDir: tmp,
      shells,
    } as never);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Error starting background command');
  });

  const network = { allowedDomains: ['example.com'] };
  it.each([
    ['mode', 'workspace-write', { sandboxConfig: { mode: 'workspace-write', network } }],
    // Not the mode the spawner falls back to, so losing it on the way shows.
    ['default mode', 'read-only', { sandboxConfig: { network }, sandboxDefaultMode: 'read-only' }],
  ])(
    'applies the allowlist when only the %s turns the sandbox on',
    async (_name, mode, sandbox) => {
      const requests: SpawnNetworkSandboxOpts[] = [];
      const ctx = allowlistCtx({
        ...sandbox,
        sessionDir: tmp,
        shells,
        sandboxNetSpawn: async (opts: SpawnNetworkSandboxOpts) => {
          requests.push(opts);
          return fakeNetHandle('net-sandbox-ran\n', 0);
        },
      }) as never;

      const foreground = await BashTool.execute({ command: 'echo escaped' }, ctx);
      expect(foreground.content).toContain('net-sandbox-ran');
      expect(foreground.content).not.toContain('escaped');
      // The spawner has to resolve the same mode this tool did.
      expect(resolveSandboxMode(requests[0]!.config, requests[0]!.defaultMode)).toBe(mode);

      const background = await BashTool.execute({ command: 'true', run_in_background: true }, ctx);
      expect(background.content).toContain('running with NO network');
      expect(requests).toHaveLength(1);
    },
  );

  it('leaves excluded commands out of the network sandbox, and does not claim otherwise', async () => {
    const ctx = allowlistCtx({
      sandboxConfig: { mode: 'workspace-write', network, excludedCommands: ['echo'] },
      sessionDir: tmp,
      shells,
      sandboxNetSpawn: async () => fakeNetHandle('net-sandbox-ran\n', 0),
    }) as never;
    const excluded = await BashTool.execute({ command: 'echo plain' }, ctx);
    expect(excluded.content).toContain('plain');
    const background = await BashTool.execute(
      { command: 'echo plain', run_in_background: true },
      ctx,
    );
    expect(background.content).not.toContain('NO network');
    // One clause that isn't excluded puts the whole command back in the sandbox.
    const mixed = await BashTool.execute({ command: 'echo plain && true' }, ctx);
    expect(mixed.content).toContain('net-sandbox-ran');
  });

  it.each(['set up', 'given up'])(
    'runs nothing when aborted while the network sandbox is being %s',
    async (outcome) => {
      const abort = new AbortController();
      let closed = false;
      const marker = join(tmp, `ran-${outcome.replace(' ', '-')}`);
      const r = await BashTool.execute(
        { command: `touch '${marker}'` },
        allowlistCtx({
          signal: abort.signal,
          sandboxNetSpawn: async () => {
            abort.abort();
            if (outcome === 'given up') throw new NetworkSandboxUnavailable('no slirp4netns');
            const handle = fakeNetHandle('', 0);
            return { ...handle, close: async () => void (closed = true) };
          },
        }) as never,
      );
      expect(r.isError).toBe(true);
      expect(r.content).toContain('[aborted by user]');
      expect(closed).toBe(outcome === 'set up');
      await expect(access(marker)).rejects.toThrow();
    },
  );
});
