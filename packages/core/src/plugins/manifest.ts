// Installed plugins: their manifest, the record of what the user approved, and
// which of them a session may load. Installing them is in `install.ts`.
// Spec: docs/design/plugin-security.md, docs/adr/0019-plugin-installation.md

import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { McpServerConfig } from '../config/types.js';
import { replaceFile } from '../sessions/lease.js';
import type { PluginPermission, PluginRequest } from './permissions.js';

export interface PluginTool {
  name: string;
  /** For the model: what it does and when to use it. */
  description: string;
  /** JSON Schema of its input. */
  inputSchema?: Record<string, unknown>;
}

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  author?: string;
  /** Which versions of DeepCode it works with, for example `>=0.6.0`. */
  engines?: { deepcode?: string };
  /** What its program asks for. Without this it may ask for everything. */
  permissions?: PluginRequest[];
  contributes?: {
    /** Tools for the model, run by its program. */
    tools?: PluginTool[];
    skills?: string[];
    commands?: Array<{ name: string; skill?: string; prompt?: string }>;
    hooks?: Record<string, unknown>;
    mcpServers?: Record<string, unknown>;
    agents?: string[];
    statusLines?: Array<{ name: string; command: string }>;
    modes?: Array<{ name: string; policy: Record<string, unknown> }>;
  };
}

export interface InstalledPlugin {
  manifest: PluginManifest;
  /** Absolute path to the plugin directory. */
  path: string;
  /** The start of a SHA-256 over all its files. */
  sourceHash: string;
  /** What the user approved when it was installed, if that was noted then. */
  approved?: PluginPermission[];
  /** Whether the plugin is enabled in settings. */
  enabled: boolean;
}

export interface PluginTrust {
  version: string;
  installedAt: string;
  sourceHash: string;
  /** How this plugin entered the user's trust. */
  trustedBy: 'user' | 'marketplace' | 'official';
  /** Optional marketplace name. */
  marketplaceVerified?: string;
  /** SHA-256 over all files, in full. Counts instead of `sourceHash` where it is. */
  integrity?: string;
  /** What the user approved. */
  permissions?: PluginPermission[];
  /** Where it came from, to look there for the next version. */
  source?: string;
  /** The version before, whose files are still there. */
  previous?: Omit<PluginTrust, 'previous'>;
}

export interface TrustState {
  plugins: Record<string, PluginTrust>;
}

export function pluginsDir(home: string, directory?: string): string {
  return join(directory ?? join(home, '.deepcode'), 'plugins');
}

export function trustFilePath(home: string, directory?: string): string {
  return join(directory ?? join(home, '.deepcode'), 'plugins-trust.json');
}

/** The names a plugin can have: they become a folder, and part of other names. */
export function isPluginName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][\w.-]{0,63}$/i.test(name) && !name.includes('..');
}

/** The hash older versions of DeepCode compare. */
export async function computeSourceHash(pluginPath: string): Promise<string> {
  return (await hashFiles(pluginPath)).sourceHash;
}

/**
 * Both hashes over every file. `integrity` also covers how long each part is:
 * without that, one file can be made to look like two.
 */
export async function hashFiles(
  pluginPath: string,
): Promise<{ sourceHash: string; integrity: string }> {
  const short = createHash('sha256');
  const full = createHash('sha256');
  for (const relativePath of await pluginFiles(pluginPath)) {
    const content = await fs.readFile(join(pluginPath, relativePath));
    short.update(relativePath).update('\0').update(content).update('\0');
    full.update(`${Buffer.byteLength(relativePath)}:${relativePath}${content.length}:`);
    full.update(content);
  }
  return {
    sourceHash: short.digest('hex').slice(0, 16),
    integrity: `sha256-${full.digest('hex')}`,
  };
}

async function pluginFiles(root: string, current = root, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git') continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolutePath = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await pluginFiles(root, absolutePath, relativePath)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else if (entry.isSymbolicLink()) {
      throw new Error(`Plugin contains unsupported symbolic link: ${relativePath}`);
    }
  }
  return files;
}

export async function readManifest(pluginPath: string): Promise<PluginManifest> {
  const raw = await fs.readFile(join(pluginPath, 'plugin.json'), 'utf8');
  const parsed = JSON.parse(raw) as PluginManifest;
  if (!parsed.name || !parsed.version) {
    throw new Error(
      `${pluginPath}/plugin.json missing required field: ${!parsed.name ? 'name' : 'version'}`,
    );
  }
  if (!isPluginName(parsed.name))
    throw new Error('plugin.json: "name" may have letters, digits, ".", "_" and "-" only');
  return parsed;
}

export async function loadTrustState(home: string, directory?: string): Promise<TrustState> {
  try {
    const raw = await fs.readFile(trustFilePath(home, directory), 'utf8');
    return JSON.parse(raw) as TrustState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { plugins: {} };
    throw err;
  }
}

export async function saveTrustState(
  home: string,
  state: TrustState,
  directory?: string,
): Promise<void> {
  const path = trustFilePath(home, directory);
  await fs.mkdir(directory ?? join(home, '.deepcode'), { recursive: true });
  await replaceFile(path, JSON.stringify(state, null, 2) + '\n');
}

/** Whether these are the files the user approved. */
export function matchesTrust(
  trust: Pick<PluginTrust, 'integrity' | 'sourceHash'>,
  files: { sourceHash: string; integrity: string },
): boolean {
  return trust.integrity
    ? trust.integrity === files.integrity
    : trust.sourceHash === files.sourceHash;
}

/** Something in the folder of the plugins that is not loaded. */
export interface PluginIssue {
  name: string;
  /** `missing`: the user approved it, but its files are gone. */
  kind: 'changed' | 'unapproved' | 'unreadable' | 'missing';
  path: string;
  text: string;
}

export interface DiscoverOptions {
  home?: string;
  /** Direct DeepCode data directory (contains plugins/ and plugins-trust.json). */
  directory?: string;
  /** Plugins disabled in settings (settings.disabledPlugins). */
  disabled?: string[];
}

/**
 * Scan ~/.deepcode/plugins/ for installed plugins and verify hash pinning.
 * Plugins whose hash drifted from the trust manifest are SKIPPED (returned with enabled=false).
 */
export async function discoverPlugins(opts: DiscoverOptions = {}): Promise<{
  plugins: InstalledPlugin[];
  /** What is there and not among the plugins. */
  issues: PluginIssue[];
  /** The same as text, each with the name first. */
  hashMismatches: string[];
}> {
  const home = opts.home ?? homedir();
  const root = pluginsDir(home, opts.directory);
  let entries: string[];
  try {
    // In the same order everywhere: of two that bring the same, the last one counts.
    entries = (await fs.readdir(root)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { plugins: [], issues: [], hashMismatches: [] };
    throw err;
  }
  const trust = await loadTrustState(home, opts.directory);
  const out: InstalledPlugin[] = [];
  const issues: PluginIssue[] = [];
  const disabled = new Set(opts.disabled ?? []);

  for (const name of entries) {
    if (name.startsWith('.')) continue; // skip .staging etc.
    const pluginPath = join(root, name);
    let manifest;
    try {
      manifest = await readManifest(pluginPath);
    } catch {
      continue;
    }
    const issue = (kind: PluginIssue['kind'], text: string) =>
      void issues.push({ name: manifest.name, kind, path: pluginPath, text });
    let files;
    try {
      files = await hashFiles(pluginPath);
    } catch (error) {
      issue('unreadable', `source hash failed (${(error as Error).message})`);
      continue;
    }
    const trusted = Object.hasOwn(trust.plugins, manifest.name)
      ? trust.plugins[manifest.name]
      : undefined;
    if (!trusted) {
      // Plugin in dir but never trusted — skip + flag
      issue('unapproved', 'not in trust manifest');
      continue;
    }
    // Between the two steps of an update the version before is still in place.
    const approved = [trusted, trusted.previous].find((row) => row && matchesTrust(row, files));
    if (!approved) {
      issue('changed', `hash drift (was ${trusted.sourceHash}, now ${files.sourceHash})`);
      continue;
    }
    out.push({
      manifest,
      path: pluginPath,
      sourceHash: files.sourceHash,
      approved: approved.permissions,
      enabled: !disabled.has(manifest.name),
    });
  }
  const hashMismatches = issues.map(({ name, text }) => `${name}: ${text}`);
  return { plugins: out, issues, hashMismatches };
}

/**
 * Collect the live contributions of trusted+enabled plugins for the host to
 * wire in: their directories (for skill / sub-agent / command loaders, which
 * read `<dir>/{skills,agents,commands}`) and their contributed `mcpServers`.
 * Hooks are merged separately by wirePlugins (it needs the live dispatcher).
 */
export async function collectPluginContributions(
  opts: { home?: string; directory?: string; disabled?: string[] } = {},
): Promise<{ dirs: string[]; mcpServers: Record<string, McpServerConfig> }> {
  const { plugins } = await discoverPlugins({
    home: opts.home,
    directory: opts.directory,
    disabled: opts.disabled,
  });
  const enabled = plugins.filter((p) => p.enabled);
  const dirs = enabled.map((p) => p.path);
  const mcpServers: Record<string, McpServerConfig> = {};
  for (const p of enabled) {
    const contributed = p.manifest.contributes?.mcpServers;
    for (const [name, config] of Object.entries(contributed ?? {}))
      mcpServers[name] = withPluginRoot(config as McpServerConfig, p.path);
  }
  return { dirs, mcpServers };
}

/** A server runs in the folder of the session, so it needs to be told where its files are. */
function withPluginRoot<T>(value: T, path: string): T {
  if (typeof value === 'string') return value.replaceAll('${DEEPCODE_PLUGIN_ROOT}', path) as T;
  if (Array.isArray(value)) return value.map((item) => withPluginRoot(item, path)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withPluginRoot(item, path)]),
  ) as T;
}
