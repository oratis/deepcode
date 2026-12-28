// Sandbox profile generator — turns settings.sandbox config into platform-specific
// sandbox specifications.
// Spec: docs/DEVELOPMENT_PLAN.md §3.9a + docs/design/sandbox-plan-worktree.md
//
// M3.5: macOS sandbox-exec SBPL profile generation + Linux bwrap arg generation
// (ro system mounts, rw cwd, read/write allowlists, net unshare, pid/ipc/uts
// unshare, --new-session + --die-with-parent hardening).
// M3.5-ext: the selective-domain net allowlist is implemented in netns.ts
// (bwrap own-netns + slirp4netns userspace NAT + allowlisting DNS proxy); this
// module just emits the bwrap args (--unshare-net + the resolv.conf bind) that
// netns.ts orchestrates. deny-all-net and full-net modes work standalone here.
// Windows: disabled per §0.2.

import { homedir, platform } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { SandboxConfig } from '../config/types.js';
import { addDenyWrite, bindArgs, denial, denyReadArgs } from './bwrap-mounts.js';
import { findGitGuard, gitGuardBinds, gitGuardRules } from './git-guard.js';
import { toolCacheRules } from './tool-caches.js';

export type SandboxPlatform = 'macos' | 'linux' | 'unsupported';

export function detectPlatform(): SandboxPlatform {
  const p = platform();
  if (p === 'darwin') return 'macos';
  if (p === 'linux') return 'linux';
  return 'unsupported';
}

/**
 * SBPL profile for macOS sandbox-exec.
 *
 * Default-deny policy: file-read* and file-write* both blocked, then opened up
 * via allowRead/allowWrite. Network defaults to deny too.
 *
 * NOTE: This is INTENTIONALLY minimal — full coverage of Apple's SBPL (which
 * has 200+ predicates) is out of scope for M3.5. We cover the dimensions plan
 * §3.9a calls out: fs read/write, net allow/deny, excluded commands.
 */
export function buildMacOsProfile(config: SandboxConfig, cwd: string): string {
  if (!config.enabled) return '';
  const fs = config.filesystem ?? {};
  const net = config.network ?? {};
  const home = homedir();

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '; allow basic process operations',
    '(allow process-fork)',
    '(allow process-exec)',
    '(allow process-info*)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow iokit-open)',
    '(allow ipc-posix-shm)',
    // Reads are allowed, writes are not.
    //
    // This used to be a read allowlist, and it did not survive contact with
    // real commands: git could not resolve Xcode's developer dir, nothing
    // could open /dev/null, temp writes failed because `subpath` does not
    // match the directory node itself, and reading ~/.gitconfig was denied.
    // Every one of those is a silent, confusing failure inside an agent.
    //
    // What the sandbox actually protects is *writes* and *network*, which stay
    // deny-by-default. Well-known credential stores are denied below, and any
    // filesystem.denyRead entry is applied last, so a stricter posture is still
    // expressible — it is just no longer the thing that has to be right for
    // `ls` to work.
    '; reads: broadly allowed, with credential stores denied below',
    '(allow file-read*)',
    '; writes: denied unless granted for the workspace / temp dirs',
    `(allow file-write* (subpath "/private/tmp"))`,
    `(allow file-write* (subpath "/private/var/folders"))`, // macOS per-user temp
    // /dev/null and /dev/tty are opened read-write by ~everything. Character
    // devices are not the filesystem the sandbox is protecting.
    `(allow file-write* (subpath "/dev"))`,
    // Package-manager caches. Denying these turns `npm install` — one of the
    // most common things an agent runs — into a confusing permission error.
    // Everything else under $HOME stays read-only.
    ...toolCacheRules(home, escapeSbpl),
  ];

  // The workspace itself. `(deny default)` means an enabled sandbox denied
  // reads of the project directory unless someone remembered to list it under
  // filesystem.allowRead — so `cat src/a.ts` failed inside the sandbox, while
  // the Linux path bound cwd read-write. sandboxConfigForMode() now folds cwd
  // into allowRead/allowWrite, and these entries cover the ancestor directories
  // a resolved path has to traverse.
  for (const ancestor of ancestorsOf(cwd)) {
    lines.push(`(allow file-read* (literal "${escapeSbpl(ancestor)}"))`);
  }

  for (const p of fs.allowRead ?? []) {
    lines.push(`(allow file-read* (subpath "${escapeSbpl(expandTilde(p, home))}"))`);
  }
  for (const p of fs.allowWrite ?? []) {
    const expanded = escapeSbpl(expandTilde(p, home));
    lines.push(`(allow file-read* (subpath "${expanded}"))`);
    lines.push(`(allow file-write* (subpath "${expanded}"))`);
  }
  // Credential stores an agent has no business reading. Denies beat the blanket
  // read allow above (SBPL is last-match-wins), and a user's own denyRead
  // entries come after these.
  for (const secret of credentialStores(home)) {
    lines.push(`(deny file-read* (subpath "${escapeSbpl(secret)}"))`);
    lines.push(`(deny file-read* (literal "${escapeSbpl(secret)}"))`);
  }

  // Explicit deny rules go LAST so they override the allows above
  for (const p of fs.denyRead ?? []) {
    lines.push(`(deny file-read* (subpath "${escapeSbpl(expandTilde(p, home))}"))`);
  }
  for (const p of fs.denyWrite ?? []) {
    lines.push(`(deny file-write* (subpath "${escapeSbpl(expandTilde(p, home))}"))`);
  }

  // Git control files, last of the file rules: no allow above may reopen them.
  const writable = [cwd, ...(fs.allowWrite ?? []).map((p) => expandTilde(p, home))];
  lines.push(...gitGuardRules(findGitGuard(writable), escapeSbpl));

  // Network rules
  if ((net.allowedDomains ?? []).length === 0 && (net.allowedDomains ?? null) !== null) {
    // explicit empty allowedDomains = no network
    lines.push('; network: empty allowedDomains means deny all network');
  } else {
    lines.push('; network: M3.5 minimal — allow all by default, deny list applies');
    lines.push('(allow network*)');
  }
  // SBPL doesn't have rich domain-level rules without remote-host predicate;
  // M3.5-ext will add a userspace proxy for finer control.

  if (net.allowUnixSockets) {
    lines.push('(allow network* (local unix-socket))');
  }

  return lines.join('\n') + '\n';
}

function credentialStores(home: string): string[] {
  return [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.netrc`,
    `${home}/.docker/config.json`,
    `${home}/.config/gh`,
    `${home}/.deepcode/credentials.json`,
    `${home}/Library/Keychains`,
  ];
}

/** Every directory between "/" and `p`, inclusive — needed for path traversal. */
function ancestorsOf(p: string): string[] {
  const out: string[] = [];
  let current = p;
  while (current && current !== '/' && current !== '.') {
    out.push(current);
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
  out.push('/');
  return out;
}

function escapeSbpl(s: string): string {
  // Escape backslash and double-quote
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function expandTilde(p: string, home: string): string {
  if (p.startsWith('~/')) return home + p.slice(1);
  if (p === '~') return home;
  return p;
}

export interface BwrapArgsOpts {
  /** Port of the started DNS proxy on 127.0.0.1. */
  dnsProxyPort?: number;
  /** Path to a generated resolv.conf to bind into the sandbox. */
  resolvConfPath?: string;
  /**
   * In-sandbox destination for the resolv.conf bind. Defaults to
   * `/etc/resolv.conf`, but on systemd hosts that path is a dangling symlink
   * (→ /run/systemd/resolve/stub-resolv.conf) which bwrap can't create a bind
   * target for. The orchestrator resolves the symlink (realpath) and passes the
   * real path here so the preserved /etc/resolv.conf symlink leads to our file.
   */
  resolvConfDest?: string;
}

const SYSTEM_DIRS = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc'];

/**
 * Linux bwrap arguments. Nothing of the host is visible except what is mounted
 * here: system directories read-only, allowRead, allowWrite and cwd.
 *
 * bwrap applies mounts in order and a later one hides an earlier one, so the
 * order below is the policy: allows, then everything read-only inside them, then
 * what must not be seen. The network is unshared whenever `allowedDomains` is
 * set. Only netns.ts can connect the result to an allowlist; for any other caller
 * it means no network.
 *
 * On their own these arguments are not enough: see userns.ts.
 */
export function buildLinuxBwrapArgs(
  config: SandboxConfig,
  cwd: string,
  opts: BwrapArgsOpts = {},
): string[] {
  if (!config.enabled) return [];
  const fs = config.filesystem ?? {};
  const readOnly = config.mode === 'read-only';
  const home = homedir();
  const toPath = (entry: string): string => resolve(cwd, expandTilde(entry, home));
  const allowRead = (fs.allowRead ?? []).map(toPath);
  const allowWrite = readOnly ? [] : (fs.allowWrite ?? []).map(toPath);
  const args: string[] = [];

  // System read-only mounts
  for (const dir of SYSTEM_DIRS) {
    args.push('--ro-bind-try', dir, dir);
  }
  // /proc + /dev minimum
  args.push('--proc', '/proc');
  args.push('--dev', '/dev');
  args.push('--tmpfs', '/tmp');

  // Read allows
  for (const p of allowRead) {
    args.push('--ro-bind-try', p, p);
  }
  // Write allows
  for (const p of allowWrite) {
    args.push('--bind-try', p, p);
  }
  // cwd has to be visible or nothing works, but whether it is *writable* is the
  // mode's decision — and this line used to make it unconditionally writable.
  //
  // bwrap applies binds in order and the last one wins, so under `read-only`
  // the `--ro-bind-try` this loop already emitted for cwd (sandboxConfigForMode
  // puts it in allowRead) was immediately overwritten by a read-write bind. The
  // mode resolved correctly, the profile said the right thing, and a command
  // could still write to the workspace.
  //
  // macOS never had this: buildMacOsProfile grants writes only from allowWrite,
  // which read-only leaves empty. #226 verified the mode axis on macOS alone,
  // and this is the half that was not looked at.
  //
  // An absent mode keeps the historical read-write bind, so a caller using the
  // legacy `enabled: true` shape is unaffected.
  args.push(readOnly ? '--ro-bind-try' : '--bind', cwd, cwd);

  // Git control files and denyWrite, after every writable bind. Nothing is
  // writable in read-only, so there is nothing to protect.
  const writable = readOnly ? [] : [cwd, ...allowWrite];
  const binds = gitGuardBinds(findGitGuard(writable), writable);
  const deny = (entry: string) => denial(entry, toPath);
  addDenyWrite(binds, (fs.denyWrite ?? []).map(deny), writable);

  // denyRead last. Credential stores are only visible here if an allow or the
  // workspace includes them; naming one in an allow list is how to use it on purpose.
  const allowed = [...allowRead, ...allowWrite];
  const stores = credentialStores(home).filter((store) => !allowed.includes(store));
  const hide = [
    ...stores.map((store) => ({ ...deny(store), builtin: true })),
    ...(fs.denyRead ?? []).map(deny),
  ];
  const visible = [...SYSTEM_DIRS, '/proc', '/dev', ...allowed, cwd];
  const hidden = denyReadArgs(binds, hide, visible, writable);
  args.push(...bindArgs(binds), ...hidden);

  // Network:
  //  · allowedDomains not set → full access (default)
  //  · otherwise → a network of its own with nothing in it. With a non-empty list
  //    netns.ts then attaches slirp4netns and the DNS proxy resolv.conf points at.
  const domains = config.network?.allowedDomains ?? undefined;
  if (domains !== undefined) {
    args.push('--unshare-net');
    if (domains.length > 0 && opts.dnsProxyPort !== undefined && opts.resolvConfPath)
      args.push('--ro-bind', opts.resolvConfPath, opts.resolvConfDest ?? '/etc/resolv.conf');
  }

  // bwrap goes to the directory it was started in, by its real path. If `cwd` was
  // reached through a link that one isn't mounted, and the command would run in
  // the home directory or in `/`.
  args.push('--chdir', cwd);

  // Default: unshare pid + ipc + uts
  args.push('--unshare-pid', '--unshare-ipc', '--unshare-uts');

  // Hardening:
  //  · --new-session: run in a fresh session so the sandboxed process can't use
  //    the TIOCSTI ioctl to inject keystrokes into the controlling terminal — a
  //    known sandbox-escape. Safe for non-interactive Bash-tool commands.
  //  · --die-with-parent: kill the sandbox if the agent dies (no orphans).
  args.push('--new-session', '--die-with-parent');

  return args;
}
