// Unit tests for the network-sandbox decision helpers and for the arguments
// spawnNetworkSandbox hands to bwrap. The end-to-end orchestration is exercised
// by netns-integration.test.ts on the Linux CI runner; here we cover WHEN to use
// it, the fail-closed config derivation, and what a stand-in bwrap receives.

import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { gitSpawnEnv } from '../util/git-env.js';
import {
  denyAllNetwork,
  needsNetworkSandbox,
  NetworkSandboxUnavailable,
  spawnNetworkSandbox,
} from './netns.js';

describe('needsNetworkSandbox', () => {
  const cfg = (network?: SandboxConfig['network'], enabled = true): SandboxConfig => ({
    enabled,
    network,
  });

  it('is true for a non-empty allowlist on Linux', () => {
    expect(needsNetworkSandbox(cfg({ allowedDomains: ['github.com'] }), 'linux')).toBe(true);
  });

  it('is false for an empty allowlist (deny-all-net, handled by --unshare-net)', () => {
    expect(needsNetworkSandbox(cfg({ allowedDomains: [] }), 'linux')).toBe(false);
  });

  it('is false when allowedDomains is undefined (full network)', () => {
    expect(needsNetworkSandbox(cfg({}), 'linux')).toBe(false);
    expect(needsNetworkSandbox(cfg(undefined), 'linux')).toBe(false);
  });

  it('is false on non-Linux platforms (macOS uses sandbox-exec)', () => {
    expect(needsNetworkSandbox(cfg({ allowedDomains: ['github.com'] }), 'darwin')).toBe(false);
    expect(needsNetworkSandbox(cfg({ allowedDomains: ['github.com'] }), 'win32')).toBe(false);
  });

  it('is false when the sandbox is disabled', () => {
    expect(needsNetworkSandbox(cfg({ allowedDomains: ['github.com'] }, false), 'linux')).toBe(
      false,
    );
  });

  it('is false for an undefined config', () => {
    expect(needsNetworkSandbox(undefined, 'linux')).toBe(false);
  });

  // The mode decides, not the legacy flag: this used to look at `enabled` only,
  // so an allowlist next to `mode: "workspace-write"` was dropped.
  const network = { allowedDomains: ['github.com'] };
  it.each<[SandboxConfig, SandboxMode | undefined, boolean]>([
    [{ mode: 'workspace-write', network }, undefined, true],
    [{ mode: 'read-only', network }, undefined, true],
    [{ mode: 'workspace-write', enabled: false, network }, undefined, true],
    [{ network }, 'workspace-write', true],
    [{ network }, 'read-only', true],
    [{ network }, 'danger-full-access', false],
    [{ network }, undefined, false],
    [{ mode: 'danger-full-access', enabled: true, network }, 'workspace-write', false],
    [{ enabled: false, network }, 'workspace-write', false],
  ])('%j with default mode %s → %s', (config, defaultMode, expected) => {
    expect(needsNetworkSandbox(config, 'linux', defaultMode)).toBe(expected);
  });
});

describe('spawnNetworkSandbox', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'dc-netns-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Run it against a stand-in bwrap that records its arguments and exits. */
  async function bwrapArgs(
    cwd: string,
    config: SandboxConfig,
    defaultMode?: SandboxMode,
  ): Promise<string[]> {
    const recorded = join(root, 'args');
    const bwrapPath = join(root, 'bwrap');
    writeFileSync(bwrapPath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\n`, { mode: 0o755 });
    await expect(
      spawnNetworkSandbox({
        userCommand: 'true',
        cwd,
        config,
        bwrapPath,
        dnsPort: 0,
        ...(defaultMode ? { defaultMode } : {}),
      }),
    ).rejects.toBeInstanceOf(NetworkSandboxUnavailable);
    return readFileSync(recorded, 'utf8').split('\n');
  }
  const network = { allowedDomains: ['github.com'] };

  it.each<[string, SandboxConfig, SandboxMode | undefined]>([
    ['the legacy flag', { enabled: true, network }, undefined],
    ['a mode', { mode: 'workspace-write', network }, undefined],
    ['the default mode', { network }, 'workspace-write'],
  ])('builds a full sandbox when it is switched on by %s', async (_name, config, defaultMode) => {
    const args = await bwrapArgs(root, config, defaultMode);
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--unshare-pid');
    expect(args[args.indexOf('--bind') + 1]).toBe(root);
  });

  it('keeps the workspace read-only under a read-only default mode', async () => {
    const args = await bwrapArgs(root, { network }, 'read-only');
    expect(args).toContain('--unshare-net');
    expect(args).not.toContain('--bind');
  });

  it("mounts a linked worktree's git directories, as wrapBashCommand does", async () => {
    const git = (cwd: string, ...args: string[]): void => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
      const r = spawnSync('git', [...identity, ...args], { cwd, env: gitSpawnEnv() });
      if (r.status !== 0) throw new Error(String(r.stderr));
    };
    const main = join(root, 'main');
    const linked = join(root, 'linked');
    git(root, 'init', '-q', main);
    git(main, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(main, 'worktree', 'add', '-q', linked);

    const args = await bwrapArgs(linked, { mode: 'workspace-write', network });
    const flagOf = new Map(args.map((arg, i) => [arg, args[i - 2]]));
    for (const dir of ['.git', '.git/worktrees/linked'])
      expect(flagOf.get(join(main, dir)), dir).toBe('--bind-try');
    expect(flagOf.get(join(main, '.git/config'))).toBe('--ro-bind-try');
  });

  it('refuses to run when the sandbox is off, instead of running without one', async () => {
    await expect(
      spawnNetworkSandbox({
        userCommand: 'true',
        cwd: root,
        config: { mode: 'danger-full-access', network },
        bwrapPath: '/bin/echo',
        dnsPort: 0,
      }),
    ).rejects.toThrow(/sandbox is off/);
  });

  it.skipIf(process.getuid?.() === 0)('frees the port when a folder is locked', async () => {
    const bind = async (port: number): Promise<number> => {
      const socket = createSocket('udp4');
      try {
        socket.bind(port, '127.0.0.1');
        await once(socket, 'listening');
        return socket.address().port;
      } finally {
        socket.close();
      }
    };
    const dnsPort = await bind(0);
    const folder = join(root, 'folder');
    mkdirSync(folder);
    chmodSync(folder, 0);
    try {
      await expect(
        spawnNetworkSandbox({
          userCommand: 'true',
          cwd: root,
          config: { mode: 'workspace-write', network, filesystem: { denyRead: ['folder/x'] } },
          bwrapPath: '/bin/echo',
          dnsPort,
        }),
      ).rejects.toThrow(/EACCES.*folder/);
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(await bind(dnsPort)).toBe(dnsPort);
  });

  it('gives up at once when bwrap is not installed', async () => {
    const started = Date.now();
    await expect(
      spawnNetworkSandbox({
        userCommand: 'true',
        cwd: root,
        config: { mode: 'workspace-write', network },
        bwrapPath: join(root, 'missing'),
        dnsPort: 0,
      }),
    ).rejects.toBeInstanceOf(NetworkSandboxUnavailable);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('denyAllNetwork', () => {
  it('forces allowedDomains to [] (no network)', () => {
    const out = denyAllNetwork({ enabled: true, network: { allowedDomains: ['github.com'] } });
    expect(out.network?.allowedDomains).toEqual([]);
  });

  it('preserves other config + network fields', () => {
    const out = denyAllNetwork({
      enabled: true,
      excludedCommands: ['git'],
      network: { allowedDomains: ['a.com'], allowUnixSockets: true },
    });
    expect(out.enabled).toBe(true);
    expect(out.excludedCommands).toEqual(['git']);
    expect(out.network?.allowUnixSockets).toBe(true);
    expect(out.network?.allowedDomains).toEqual([]);
  });

  it('does not mutate the input', () => {
    const input: SandboxConfig = { enabled: true, network: { allowedDomains: ['a.com'] } };
    denyAllNetwork(input);
    expect(input.network?.allowedDomains).toEqual(['a.com']);
  });
});
