import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildLinuxBwrapArgs, buildMacOsProfile, detectPlatform } from './profile.js';

describe('detectPlatform', () => {
  it('returns one of the supported values', () => {
    const p = detectPlatform();
    expect(['macos', 'linux', 'unsupported']).toContain(p);
  });
});

describe('buildMacOsProfile', () => {
  it('returns empty when disabled', () => {
    expect(buildMacOsProfile({ enabled: false }, '/x')).toBe('');
  });

  it('denies by default, allows reads, and keeps writes narrow', () => {
    const profile = buildMacOsProfile({ enabled: true }, '/proj');
    expect(profile).toMatch(/\(deny default\)/);
    // Reads are broadly allowed — a read allowlist could not survive real
    // commands (git, /dev/null, temp dirs). Writes stay deny-by-default.
    expect(profile).toMatch(/\(allow file-read\*\)/);
    expect(profile).toMatch(/file-write\* \(subpath "\/private\/tmp"\)/);
    expect(profile).not.toMatch(/\(allow file-write\*\)\n/);
  });

  it('denies the credential stores an agent has no business reading', () => {
    const profile = buildMacOsProfile({ enabled: true }, '/proj');
    for (const secret of ['.ssh', '.aws', '.gnupg', '.netrc', 'Library/Keychains']) {
      expect(profile).toContain(`(deny file-read* (subpath "${homedir()}/${secret}"))`);
    }
  });

  it('allows package-manager caches so npm install still works', () => {
    const profile = buildMacOsProfile({ enabled: true }, '/proj');
    expect(profile).toContain(`(allow file-write* (subpath "${homedir()}/.npm"))`);
  });

  it('includes allowRead + allowWrite paths', () => {
    const profile = buildMacOsProfile(
      {
        enabled: true,
        filesystem: {
          allowRead: ['/etc/hosts', '~/.config'],
          allowWrite: ['~/Projects'],
        },
      },
      '/proj',
    );
    expect(profile).toContain('/etc/hosts');
    expect(profile).toMatch(/file-write\* \(subpath ".*Projects"\)/);
    // ~ should be expanded
    expect(profile).not.toContain('"~/');
  });

  it('appends deny rules after allows (so deny wins)', () => {
    const profile = buildMacOsProfile(
      {
        enabled: true,
        filesystem: {
          allowRead: ['/etc'],
          denyRead: ['/etc/passwd'],
        },
      },
      '/proj',
    );
    const allowIdx = profile.indexOf('/etc"');
    const denyIdx = profile.indexOf('/etc/passwd');
    expect(denyIdx).toBeGreaterThan(allowIdx);
  });

  it('escapes special SBPL chars in paths', () => {
    const profile = buildMacOsProfile(
      {
        enabled: true,
        filesystem: { allowRead: ['/path with "quotes"'] },
      },
      '/proj',
    );
    expect(profile).toContain('\\"quotes\\"');
  });

  it('unix-socket opt-in', () => {
    const profile = buildMacOsProfile(
      { enabled: true, network: { allowUnixSockets: true } },
      '/proj',
    );
    expect(profile).toMatch(/network\* \(local unix-socket\)/);
  });
});

describe('buildLinuxBwrapArgs', () => {
  it('returns empty when disabled', () => {
    expect(buildLinuxBwrapArgs({ enabled: false }, '/x')).toEqual([]);
  });

  it('binds system dirs read-only', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/proj');
    expect(args).toContain('--ro-bind-try');
    expect(args).toContain('/usr');
    expect(args).toContain('/lib');
  });

  it('binds cwd read-write', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/my/project');
    const idx = args.indexOf('--bind');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('/my/project');
    expect(args[idx + 2]).toBe('/my/project');
  });

  it('does not bind cwd read-write under read-only', () => {
    // bwrap applies binds in order and the last wins, so an unconditional
    // `--bind cwd` at the end silently overrode the read-only bind that
    // sandboxConfigForMode had asked for. The mode resolved correctly and the
    // workspace was writable anyway.
    const args = buildLinuxBwrapArgs(
      { enabled: true, mode: 'read-only', filesystem: { allowRead: ['/my/project'] } },
      '/my/project',
    );
    expect(args).not.toContain('--bind');
    const last = args.lastIndexOf('/my/project', args.indexOf('--chdir'));
    expect(args[last - 2]).toBe('--ro-bind-try');
  });

  it('starts in cwd by the name that is mounted', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/link/to/project');
    expect(args[args.indexOf('--chdir') + 1]).toBe('/link/to/project');
  });

  it('still binds cwd read-write under workspace-write', () => {
    const args = buildLinuxBwrapArgs({ enabled: true, mode: 'workspace-write' }, '/my/project');
    expect(args).toContain('--bind');
  });

  it('unshares pid/ipc/uts', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/x');
    expect(args).toContain('--unshare-pid');
    expect(args).toContain('--unshare-ipc');
    expect(args).toContain('--unshare-uts');
  });

  it('adds hardening flags (--new-session blocks TIOCSTI, --die-with-parent)', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/x');
    expect(args).toContain('--new-session');
    expect(args).toContain('--die-with-parent');
  });

  it('unshares net when allowedDomains is empty array', () => {
    const args = buildLinuxBwrapArgs({ enabled: true, network: { allowedDomains: [] } }, '/x');
    expect(args).toContain('--unshare-net');
  });

  it('does NOT unshare net when allowedDomains is omitted (default allow)', () => {
    const args = buildLinuxBwrapArgs({ enabled: true }, '/x');
    expect(args).not.toContain('--unshare-net');
  });

  it('unshares net + binds resolv.conf when allowedDomains non-empty + dnsProxyPort given', () => {
    const args = buildLinuxBwrapArgs(
      { enabled: true, network: { allowedDomains: ['github.com'] } },
      '/proj',
      { dnsProxyPort: 53053, resolvConfPath: '/tmp/dc-resolv.conf' },
    );
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--ro-bind');
    const idx = args.indexOf('--ro-bind');
    // Walk forward through args looking for the resolv.conf binding
    const has = args.some(
      (a, i) =>
        a === '--ro-bind' &&
        args[i + 1] === '/tmp/dc-resolv.conf' &&
        args[i + 2] === '/etc/resolv.conf',
    );
    expect(has).toBe(true);
    void idx;
  });

  it('has no network when there is an allowlist but no proxy to enforce it', () => {
    // This used to leave the network open, so a caller that didn't know about
    // the proxy ran the command unrestricted.
    for (const mode of ['workspace-write', 'read-only', undefined] as const) {
      const args = buildLinuxBwrapArgs(
        { enabled: true, mode, network: { allowedDomains: ['github.com'] } },
        '/proj',
      );
      expect(args).toContain('--unshare-net');
      expect(args).not.toContain('/etc/resolv.conf');
    }
  });

  it('expands ~ and resolves relative paths in allowRead and allowWrite', () => {
    const args = buildLinuxBwrapArgs(
      {
        enabled: true,
        filesystem: { allowRead: ['~/shared', '../lib'], allowWrite: ['~/out', 'build/'] },
      },
      '/work/proj',
    );
    const mounts = args.flatMap((arg, i) =>
      arg.endsWith('bind-try') ? [[arg, args[i + 1], args[i + 2]]] : [],
    );
    for (const path of [`${homedir()}/shared`, '/work/lib'])
      expect(mounts).toContainEqual(['--ro-bind-try', path, path]);
    for (const path of [`${homedir()}/out`, '/work/proj/build'])
      expect(mounts).toContainEqual(['--bind-try', path, path]);
    expect(args.filter((arg) => arg.startsWith('~') || arg.startsWith('.'))).toEqual([]);
  });

  it('ignores allowWrite under read-only', () => {
    const args = buildLinuxBwrapArgs(
      { enabled: true, mode: 'read-only', filesystem: { allowWrite: ['/data'] } },
      '/proj',
    );
    expect(args).not.toContain('/data');
  });
});
