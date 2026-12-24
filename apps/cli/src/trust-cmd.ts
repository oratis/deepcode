// `deepcode trust [--plan-only | --remove | --list]` — manage directory trust.
// Spec: docs/DEVELOPMENT_PLAN.md §3.15.10
//
// Trusting a directory lets its project-local settings.json contribute authority-bearing
// settings. Command hooks still require definition-level review. Until trusted, those are gated (see
// core/config/trust-gate). The user-global layer is always trusted.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { TrustStore, type TrustState } from './trust.js';

export interface TrustCmdDeps {
  cwd: string;
  home?: string;
  /** Data directories to change. Default: the one in `home`. */
  directories?: string[];
  output?: Writable;
  errOutput?: Writable;
}

/**
 * Where trust is looked up: CLI sessions use the home directory, the app-server
 * and workspaces use `DEEPCODE_HOME`. One answer from the user is for both.
 */
export function dataDirectories(env = process.env, home = homedir()): string[] {
  const standard = join(home, '.deepcode');
  return [...new Set([standard, resolve(env.DEEPCODE_HOME || standard)])];
}

export async function runTrustCommand(args: string[], deps: TrustCmdDeps): Promise<number> {
  const out = deps.output ?? process.stdout;
  // `trust remove` or `trust /some/dir` must not end up trusting this directory.
  const known = args.length === 0 || ['--plan-only', '--remove', '--list'].includes(args[0]!);
  if (!known || args.length > 1) {
    const err = deps.errOutput ?? process.stderr;
    err.write('Usage: deepcode trust [--plan-only | --remove | --list]\n');
    err.write('It always applies to the current directory.\n');
    return 2;
  }
  const stores = (deps.directories ?? dataDirectories({}, deps.home)).map(
    (directory) => new TrustStore({ directory }),
  );

  if (args.includes('--list')) {
    const states = await Promise.all(stores.map((store) => store.load()));
    const entries = Object.entries(Object.assign({}, ...states.map(({ dirs }) => dirs))) as Array<
      [string, TrustState['dirs'][string]]
    >;
    if (entries.length === 0) {
      out.write('No trusted directories.\n');
      return 0;
    }
    for (const [dir, info] of entries) {
      const label = info.mode === 'plan-only' ? 'plan-only' : 'full';
      out.write(`${label.padEnd(9)}  ${dir}\n`);
    }
    return 0;
  }

  if (args.includes('--remove')) {
    const before = await Promise.all(stores.map((store) => store.statusFor(deps.cwd)));
    for (const store of stores) await store.untrust(deps.cwd);
    out.write(
      before.every((status) => status === 'untrusted')
        ? `${deps.cwd} was not trusted. See \`deepcode trust --list\`.\n`
        : `Removed trust for ${deps.cwd}\n`,
    );
    return 0;
  }

  const mode = args.includes('--plan-only') ? 'plan-only' : 'full';
  for (const store of stores) await store.trust(deps.cwd, mode);
  out.write(
    mode === 'plan-only'
      ? `Trusted ${deps.cwd} (plan-only — project config can run, but the session starts in plan mode).\n`
      : `Trusted ${deps.cwd} — project config is enabled; review command hooks with \`deepcode hooks list\`.\n`,
  );
  return 0;
}
