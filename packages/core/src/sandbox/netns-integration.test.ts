// Real-kernel integration test for the selective per-domain network allowlist
// (bwrap + slirp4netns + allowlisting DNS proxy). Proves that a domain on the
// allowlist resolves + connects while everything else is blocked at DNS.
//
// GATED: needs bwrap + slirp4netns + the ability to bind 127.0.0.1:53. The CI
// Linux job installs both tools, relaxes net.ipv4.ip_unprivileged_port_start so
// :53 is bindable rootless, and sets DC_SANDBOX_NET_TEST=1. Skips everywhere
// else (macOS / dev machines).
// Spec: docs/DEVELOPMENT_PLAN.md §3.9a

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxConfig } from '../config/types.js';
import { BashTool } from '../tools/bash.js';
import { gitSpawnEnv } from '../util/git-env.js';
import { startDnsProxy } from './dns-proxy.js';
import {
  NetworkSandboxUnavailable,
  spawnNetworkSandbox,
  type SpawnNetworkSandboxOpts,
} from './netns.js';

function has(bin: string): boolean {
  try {
    execSync(`command -v ${bin}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const RUN =
  process.env.DC_SANDBOX_NET_TEST === '1' &&
  process.platform === 'linux' &&
  has('bwrap') &&
  has('slirp4netns');

interface Res {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runNet(
  userCommand: string,
  cwd: string,
  allowedDomains: string[],
  sandbox: SandboxConfig = { enabled: true },
): Promise<Res> {
  const config: SandboxConfig = { ...sandbox, network: { allowedDomains } };
  const handle = await spawnNetworkSandbox({ userCommand, cwd, config, dnsPort: 53 });
  let stdout = '';
  let stderr = '';
  handle.child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
  handle.child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
  const code = await handle.exited;
  await handle.close();
  return { code, stdout, stderr };
}

describe.skipIf(!RUN)('selective network allowlist (slirp4netns, real-kernel)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-netns-it-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('allows an allowlisted domain and blocks everything else', async () => {
    const cmd = [
      'curl -sS --max-time 15 -o /dev/null -w "ALLOWED=%{http_code}\\n" https://example.com 2>&1 || echo "ALLOWED_ERR=$?"',
      'curl -sS --max-time 15 -o /dev/null -w "DENIED=%{http_code}\\n" https://github.com 2>&1 || echo "DENIED_ERR=$?"',
    ].join('\n');
    const r = await runNet(cmd, cwd, ['example.com', 'www.example.com']);
    // The allowlisted domain resolves (via our proxy → upstream) and connects.
    expect(r.stdout, `exit ${r.code}: ${r.stderr}`).toMatch(/ALLOWED=2\d\d/);
    // The non-allowlisted domain gets NXDOMAIN from our proxy → can't resolve.
    expect(r.stdout).toMatch(/Could not resolve host: github\.com|DENIED_ERR=6/i);
    expect(r.stdout).not.toMatch(/DENIED=2\d\d/);
  }, 45_000);

  it('resolv.conf inside the sandbox points at the slirp gateway', async () => {
    const r = await runNet('cat /etc/resolv.conf', cwd, ['example.com']);
    expect(r.stdout).toContain('nameserver 10.0.2.2');
  }, 20_000);

  it('applies through the Bash tool when only the mode is set', async () => {
    const r = await BashTool.execute(
      {
        command: [
          'curl -sS --max-time 15 -o /dev/null -w "ALLOWED=%{http_code}\\n" https://example.com 2>&1',
          'curl -sS --max-time 15 -o /dev/null -w "DENIED=%{http_code}\\n" https://github.com 2>&1',
          'cut -d: -f1 /proc/net/dev',
        ].join('\n'),
      },
      {
        cwd,
        sandboxConfig: { network: { allowedDomains: ['example.com'] } },
        sandboxDefaultMode: 'workspace-write',
      },
    );
    expect(r.content).toMatch(/ALLOWED=2\d\d/);
    expect(r.content).toContain('Could not resolve host: github.com');
    // Its own network, not the host's.
    expect(r.content).toContain('tap0');
    expect(r.content).not.toMatch(/eth0|en[ops]\d/);
  }, 45_000);

  it('commits from a linked worktree and keeps its limits', async () => {
    const git = (dir: string, args: string): void => {
      const identity = '-c user.name=t -c user.email=t@example.com';
      execSync(`git ${identity} ${args}`, { cwd: dir, env: gitSpawnEnv(), stdio: 'pipe' });
    };
    const main = join(cwd, 'main');
    const linked = join(cwd, 'linked');
    git(cwd, 'init -q main');
    git(main, 'commit -q --allow-empty -m one');
    git(main, 'worktree add -q ../linked');
    writeFileSync(join(linked, 'secret'), 'ORIGINAL\n');
    const r = await runNet(
      [
        'git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m two && echo done',
        `echo evil > '${main}/.git/hooks/post-commit'`,
        // This sandbox runs as uid 0 of its own user namespace.
        'umount -l secret; umount -l locked; mount -o remount,rw locked',
        'cat secret; echo evil > locked',
        'exec 9<.; bwrap --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --bind /proc /proc sh -c "cd /proc/self/fd/9 && mv secret s && mv locked l && echo evil > locked"',
        'cat s',
        'unshare -U true || grep ^Seccomp: /proc/self/status',
      ].join('\n'),
      linked,
      ['example.com'],
      { mode: 'workspace-write', filesystem: { denyRead: ['secret'], denyWrite: ['locked'] } },
    );
    expect(r.stdout, r.stderr).toBe('done\nSeccomp:\t2\n');
    expect(existsSync(join(main, '.git/hooks/post-commit'))).toBe(false);
    expect(readFileSync(join(linked, 'locked'), 'utf8')).toBe('');
  }, 30_000);

  it('runs without a network when the allowlist cannot be set up', async () => {
    // Another allowlisted command holding the port looks the same.
    const holder = await startDnsProxy({ allowedDomains: [], bindPort: 53 });
    try {
      const r = await BashTool.execute(
        { command: 'cut -d: -f1 /proc/net/dev | tail -n +3 | xargs' },
        {
          cwd,
          sandboxConfig: {
            mode: 'workspace-write',
            network: { allowedDomains: ['example.com'] },
          },
        },
      );
      expect(r.content).toContain('ran with NO network');
      expect(r.content).toContain('<stdout>\nlo\n');
    } finally {
      await holder.close();
    }
  }, 20_000);

  it('gives up at once when slirp4netns is not installed', async () => {
    const started = Date.now();
    await expect(
      spawnNetworkSandbox({
        userCommand: 'echo ran > ran',
        cwd,
        config: { mode: 'workspace-write', network: { allowedDomains: ['example.com'] } },
        slirpPath: join(cwd, 'missing'),
      }),
    ).rejects.toBeInstanceOf(NetworkSandboxUnavailable);
    expect(Date.now() - started).toBeLessThan(5_000);
    await sleep(500);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  }, 20_000);

  it('stops a command that is aborted while its network is being set up', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const r = await BashTool.execute({ command: 'sleep 3; echo ran > ran' }, {
      cwd,
      signal: controller.signal,
      sandboxConfig: { mode: 'workspace-write', network: { allowedDomains: ['example.com'] } },
      sandboxNetSpawn: async (opts: SpawnNetworkSandboxOpts) => {
        const handle = await spawnNetworkSandbox(opts);
        controller.abort();
        return handle;
      },
    } as never);
    expect(r.data).toMatchObject({ terminationReason: 'aborted' });
    expect(Date.now() - started).toBeLessThan(2_500);
    await sleep(3_000);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  }, 20_000);
});
