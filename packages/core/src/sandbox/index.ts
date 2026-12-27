// Sandbox subsystem entry — wraps Bash invocations under macOS sandbox-exec or
// Linux bwrap based on settings.sandbox + platform.
// Spec: docs/DEVELOPMENT_PLAN.md §3.9a
// Milestone: M3.5

import { homedir } from 'node:os';
import type { SandboxConfig, SandboxMode } from '../config/types.js';
import { linkedGitDirs } from './git-guard.js';
import { resolveSandboxMode, sandboxConfigForMode } from './policy.js';
import { allClausesExcluded } from './pipeline.js';
import { buildLinuxBwrapArgs, buildMacOsProfile, detectPlatform } from './profile.js';
import { createToolDirs } from './tool-caches.js';
import { bwrapCommand } from './userns.js';

export {
  buildMacOsProfile,
  buildLinuxBwrapArgs,
  detectPlatform,
  type SandboxPlatform,
} from './profile.js';

export { splitClauses, allClausesExcluded, type Clause } from './pipeline.js';

export {
  startDnsProxy,
  parseQName,
  buildNxDomain,
  type DnsProxyOpts,
  type DnsProxyHandle,
} from './dns-proxy.js';

export {
  spawnNetworkSandbox,
  needsNetworkSandbox,
  denyAllNetwork,
  NetworkSandboxUnavailable,
  type SpawnNetworkSandboxOpts,
  type NetworkSandboxHandle,
} from './netns.js';

export type { BwrapArgsOpts } from './profile.js';

export interface SandboxedCommand {
  /** Command + args to spawn (the actual sandbox wrapper invocation). */
  command: string;
  args: string[];
}

/**
 * Wrap a user-supplied shell command under platform sandbox.
 *
 * Returns the wrapped (command, args) to pass to child_process.spawn.
 * If sandbox is disabled OR the platform is unsupported, returns the
 * unwrapped equivalent of /bin/sh -c <userCommand>.
 *
 * Also honors `excludedCommands` — commands whose argv[0] matches an excluded
 * entry bypass the sandbox. Useful for `git` (which needs broad fs access).
 */
export async function wrapBashCommand(args: {
  userCommand: string;
  /** Ours, to run first in the same shell. It says nothing about `excludedCommands`. */
  prelude?: string;
  cwd: string;
  config: SandboxConfig | undefined;
  /**
   * Mode to apply when the config names none. Hosts pass the resolved policy;
   * library callers that omit it keep the historical "off unless configured"
   * behaviour so an embedder can't be silently sandboxed by an upgrade.
   */
  defaultMode?: SandboxMode;
}): Promise<SandboxedCommand> {
  const script = args.prelude ? `${args.prelude}\n${args.userCommand}` : args.userCommand;
  const mode = resolveSandboxMode(args.config, args.defaultMode ?? 'danger-full-access');
  const config = sandboxConfigForMode(args.config, mode, args.cwd, linkedGitDirs(args.cwd));
  if (!config?.enabled) {
    return { command: '/bin/sh', args: ['-c', script] };
  }

  // Excluded commands: skip sandbox ONLY if EVERY clause in the pipeline is
  // an excluded command. `git status && rm -rf /` does not bypass because
  // `rm` isn't excluded.
  const excluded = config.excludedCommands ?? [];
  if (excluded.length > 0 && allClausesExcluded(args.userCommand, excluded)) {
    return { command: '/bin/sh', args: ['-c', script] };
  }

  const platform = detectPlatform();
  if (platform === 'macos') {
    createToolDirs(homedir());
    // Inline, not `-f`: a file in $TMPDIR is writable by commands that are
    // already running, and one of those could replace it before it is read.
    // Real profiles hit the size limit of sandbox-exec itself before ARG_MAX.
    return {
      command: 'sandbox-exec',
      args: ['-p', buildMacOsProfile(config, args.cwd), '/bin/sh', '-c', script],
    };
  }
  if (platform === 'linux') {
    const bwrapArgs = buildLinuxBwrapArgs(config, args.cwd);
    return bwrapCommand([...bwrapArgs, '/bin/sh', '-c', script]);
  }
  // Windows / unsupported: explicit per §0.2 — sandbox disabled, run unwrapped
  return { command: '/bin/sh', args: ['-c', script] };
}

export { withAdditionalWritableDirs } from './additional-dirs.js';

export {
  SANDBOX_MODES,
  isSandboxMode,
  resolveSandboxMode,
  sandboxConfigForMode,
  describeSandboxMode,
  withSandboxMode,
} from './policy.js';
