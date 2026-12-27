// What is installed, for whoever shows it to people.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { preparePlugin, type PluginCandidate, type PluginInstallOptions } from './install.js';
import {
  discoverPlugins,
  loadTrustState,
  pluginsDir,
  type PluginIssue,
  type PluginManifest,
} from './manifest.js';
import { readPermissions, type PluginPermission } from './permissions.js';

type Where = Pick<PluginInstallOptions, 'home' | 'directory'>;

export interface ListedPlugin {
  manifest: PluginManifest;
  path: string;
  /** Not known for one that an older DeepCode installed. */
  source?: string;
  /** The version before, if there is one to go back to. */
  previous?: string;
  permissions: PluginPermission[];
}

/** What a session loads, unless a setting switches it off, and what it does not load and why. */
export async function listPlugins({ home = homedir(), directory }: Where = {}): Promise<{
  plugins: ListedPlugin[];
  issues: PluginIssue[];
}> {
  const { plugins, issues } = await discoverPlugins({ home, directory });
  const { plugins: trust } = await loadTrustState(home, directory);
  const found = new Set([
    ...plugins.map(({ manifest }) => manifest.name),
    ...issues.map(({ name }) => name),
  ]);
  for (const name of Object.keys(trust))
    if (!found.has(name))
      issues.push({
        ...{ name, kind: 'missing', path: join(pluginsDir(home, directory), name) },
        text: 'its files are missing; install it again, or uninstall it',
      });
  return {
    issues,
    plugins: await Promise.all(
      plugins.map(async ({ manifest, path }) => ({
        ...{ manifest, path, source: trust[manifest.name]?.source },
        previous: trust[manifest.name]?.previous?.version,
        permissions: await readPermissions(path, manifest),
      })),
    ),
  };
}

/** Like `preparePlugin`, for what is there now where an installed plugin came from. */
export async function preparePluginUpdate(
  name: string,
  options: PluginInstallOptions = {},
): Promise<PluginCandidate> {
  const { home = homedir(), directory } = options;
  const { plugins } = await loadTrustState(home, directory);
  const trust = Object.hasOwn(plugins, name) ? plugins[name] : undefined;
  if (!trust) throw new Error(`No plugin named "${name}".`);
  if (!trust.source)
    throw new Error('It is not known where it came from. Install it again from there.');
  const candidate = await preparePlugin(trust.source, options);
  const found = candidate.manifest.name;
  if (found === name) return candidate;
  await candidate.discard();
  throw new Error(`What is there now is another plugin, "${found}".`);
}
