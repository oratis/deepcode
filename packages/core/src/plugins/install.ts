// Installing a plugin: fetch, look at it, ask, put it in place as a whole.
// Decision: docs/adr/0019-plugin-installation.md
//
//   plugins/.staging/<process>-<id>/   what is being looked at; never loaded
//   plugins/<name>/                    the version in use
//   plugins/.previous/<name>/          the one before, for `rollback`
//   plugins-trust.json                 what the user approved, replaced as a whole
//
// Nothing of a plugin runs before the user has approved it, and neither do the
// install scripts of its npm package.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { processAlive, withLock } from '../process-lock.js';
import { programPath } from '../util/program-path.js';
import { git } from '../workspaces/git.js';
import {
  hashFiles,
  isPluginName,
  loadTrustState,
  matchesTrust,
  pluginsDir,
  readManifest,
  saveTrustState,
  type InstalledPlugin,
  type PluginManifest,
  type PluginTrust,
  type TrustState,
} from './manifest.js';
import {
  missingPermissions,
  PLUGIN_REQUESTS,
  readPermissions,
  type PluginPermission,
} from './permissions.js';
import { pluginToolName } from './runtime/program.js';
import { compareVersions, inVersionRange } from './versions.js';

/** Far above any real plugin: it is about a folder chosen by mistake. */
const MAX_FILES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;

export interface PluginInstallOptions {
  /** Override HOME for tests. */
  home?: string;
  /** Direct DeepCode data directory (contains plugins/ and plugins-trust.json). */
  directory?: string;
  /** What a path is relative to. */
  cwd?: string;
  /** The version of DeepCode, to compare with `engines.deepcode`. */
  version?: string;
  /** Trust origin label — recorded in plugins-trust.json. */
  trustedBy?: PluginTrust['trustedBy'];
  signal?: AbortSignal;
}

/** What deserves a second look. */
export interface PluginWarning {
  /**
   * About the files under this name: `changed` since they were approved,
   * `unapproved`, or `here`, which are those that are being looked at. About the
   * new ones: `older`, `different` ones of the same version, or `elsewhere` from.
   */
  kind: 'changed' | 'unapproved' | 'here' | 'older' | 'different' | 'elsewhere';
  /** The installed version, or where it came from. */
  value?: string;
  text: string;
}

/** A plugin that was fetched and looked at, but is not installed. */
export interface PluginCandidate {
  manifest: PluginManifest;
  source: string;
  integrity: string;
  permissions: PluginPermission[];
  /** The version that is installed now. */
  installed?: { version: string; integrity?: string; permissions?: PluginPermission[] };
  /** What it can do that the installed version can't. Everything if there is none. */
  added: PluginPermission[];
  /** What only the installed version can do. */
  removed: PluginPermission[];
  warnings: PluginWarning[];
  /** Put it in place. Fails if anything changed since it was looked at. */
  install(): Promise<InstalledPlugin>;
  /** Remove what was fetched. Does nothing after `install`. */
  discard(): Promise<void>;
}

/** Fetch `spec` and look at it: `gh:owner/repo[@ref]`, `<package>[@version]@npm` or a folder. */
export async function preparePlugin(
  spec: string,
  options: PluginInstallOptions = {},
): Promise<PluginCandidate> {
  const { home = homedir(), directory } = options;
  const root = pluginsDir(home, directory);
  const fetched = fetchPlan(spec, options);
  const stagingRoot = join(root, '.staging');
  await removeAbandoned(stagingRoot);
  const staging = join(stagingRoot, `${process.pid}-${randomUUID()}`);
  await fs.mkdir(staging, { recursive: true, mode: 0o700 });
  const discard = () => fs.rm(staging, { recursive: true, force: true });
  try {
    const files = join(staging, 'plugin');
    await copyPlugin(await fetched.into(join(staging, 'fetched')), files);
    const manifest = await readManifest(files);
    checkManifest(manifest, options.version);
    if (manifest.contributes?.tools?.length && !(await exists(join(files, 'index.js'))))
      throw new Error('plugin.json lists tools, but there is no index.js to run them');
    const hashes = await hashFiles(files);
    const permissions = await readPermissions(files, manifest);
    const before = await installedNow(root, home, directory, manifest.name);
    const { source } = fetched;
    // The user approves what became of the installed files. They still came from
    // where they came from, which is where an update has to look.
    const here = source === join(root, manifest.name);

    return {
      ...{ manifest, source, permissions, discard },
      integrity: hashes.integrity,
      ...(before.trust && {
        installed: {
          version: before.trust.version,
          ...(before.intact && { integrity: before.integrity }),
          permissions: before.permissions,
        },
      }),
      added: missingPermissions(permissions, before.permissions ?? []),
      removed: missingPermissions(before.permissions ?? [], permissions),
      warnings: warningsFor(manifest, hashes.integrity, here ? undefined : source, before),
      install: () =>
        withLock(join(root, '.lock'), async () => {
          options.signal?.throwIfAborted();
          const now = await installedNow(root, home, directory, manifest.name);
          if (now.key !== before.key)
            throw new Error(`"${manifest.name}" was changed in the meantime. Look at it again.`);
          if ((await hashFiles(files)).integrity !== hashes.integrity)
            throw new Error('The files changed after you looked at them. Nothing was installed.');
          const state = await loadTrustState(home, directory);
          const path = join(root, manifest.name);
          const old = join(root, '.previous', manifest.name);
          const { previous: _, ...last } = now.trust ?? ({} as PluginTrust);
          state.plugins[manifest.name] = {
            ...{ version: manifest.version, installedAt: new Date().toISOString() },
            ...hashes,
            trustedBy: options.trustedBy ?? 'user',
            ...{ permissions, source: here ? now.trust?.source : source },
            // Only files the user approved are worth going back to.
            ...(now.intact && { previous: last }),
          };
          // From here on, stopping at any point leaves the old version, or the new
          // one, or files nobody approved, which are not loaded.
          await saveTrustState(home, state, directory);
          await fs.rm(old, { recursive: true, force: true });
          if (now.present) {
            await fs.mkdir(join(root, '.previous'), { recursive: true });
            await fs.rename(path, old);
          }
          await fs.rename(files, path);
          if (!now.intact) await fs.rm(old, { recursive: true, force: true });
          await discard();
          return { manifest, path, sourceHash: hashes.sourceHash, enabled: true };
        }),
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

/** Back to the version before. That one becomes the one to go back to. */
export async function rollbackPlugin(
  name: string,
  options: Pick<PluginInstallOptions, 'home' | 'directory'> = {},
): Promise<{ from: string; to: string }> {
  const { home = homedir(), directory } = options;
  const root = pluginsDir(home, directory);
  return withLock(join(root, '.lock'), async () => {
    const state = await loadTrustState(home, directory);
    const trust = entryOf(state, name);
    if (!trust) throw new Error(`No plugin named "${name}".`);
    const { previous, ...current } = trust;
    const path = join(root, name);
    const old = join(root, '.previous', name);
    if (!previous || !(await isIntact(old, previous)))
      throw new Error(`There is no earlier version of "${name}" to go back to.`);

    const aside = join(root, '.previous', `.${name}`);
    await fs.rm(aside, { recursive: true, force: true });
    const present = await exists(path);
    const intact = present && (await isIntact(path, current));
    state.plugins[name] = { ...previous, ...(intact && { previous: current }) };
    await saveTrustState(home, state, directory);
    if (present) await fs.rename(path, aside);
    await fs.rename(old, path);
    if (intact) await fs.rename(aside, old);
    else await fs.rm(aside, { recursive: true, force: true });
    return { from: current.version, to: previous.version };
  });
}

/** Remove the plugin with everything there is of it. Its approval goes first. */
export async function uninstallPlugin(
  name: string,
  home: string = homedir(),
  directory?: string,
): Promise<boolean> {
  // The name is part of a path that is about to be deleted.
  if (!isPluginName(name)) return false;
  const root = pluginsDir(home, directory);
  const path = join(root, name);
  if (!(await exists(root))) return false;
  return withLock(join(root, '.lock'), async () => {
    const state = await loadTrustState(home, directory);
    const known = entryOf(state, name) !== undefined;
    if (known) {
      delete state.plugins[name];
      await saveTrustState(home, state, directory);
    }
    const existed = await exists(path);
    await fs.rm(path, { recursive: true, force: true });
    await fs.rm(join(root, '.previous', name), { recursive: true, force: true });
    return existed || known;
  });
}

// ── The same without looking at it first, for programs that install their own ──

export type RemoteInstallOpts = PluginInstallOptions;
export interface InstallOptions extends PluginInstallOptions {
  sourcePath: string;
}

export async function installFromSpec(
  spec: string,
  options: PluginInstallOptions = {},
): Promise<InstalledPlugin> {
  const candidate = await preparePlugin(spec, options);
  try {
    return await candidate.install();
  } finally {
    await candidate.discard();
  }
}

export function installLocal({ sourcePath, ...options }: InstallOptions): Promise<InstalledPlugin> {
  return installFromSpec(resolve(options.cwd ?? '.', sourcePath), options);
}

export async function installFromGithub(
  spec: string,
  options: RemoteInstallOpts = {},
): Promise<InstalledPlugin> {
  if (!spec.startsWith('gh:')) throw new Error(invalidGithub(spec));
  return installFromSpec(spec, options);
}

export async function installFromNpm(
  spec: string,
  options: RemoteInstallOpts = {},
): Promise<InstalledPlugin> {
  if (!spec.endsWith('@npm')) throw new Error(invalidNpm(spec));
  return installFromSpec(spec, options);
}

// ── Where the files come from ─────────────────────────────────────────────────

const invalidGithub = (spec: string): string =>
  `Invalid GitHub spec: ${spec} (expected gh:owner/repo[@ref])`;
const invalidNpm = (spec: string): string =>
  `Invalid npm spec: ${spec} (expected <name>@npm or <name>@<version>@npm)`;

interface FetchPlan {
  source: string;
  /** Fetch into this new folder; resolves to the folder of the plugin. */
  into(folder: string): Promise<string>;
}

function fetchPlan(spec: string, { cwd = '.', signal }: PluginInstallOptions): FetchPlan {
  if (spec.startsWith('gh:')) {
    const [, owner, repo, ref] =
      /^gh:([a-z\d][\w-]*)\/([\w.-]+?)(?:@([\w][\w./-]*))?$/i.exec(spec) ?? [];
    if (!owner || !repo || /^\.+$/.test(repo)) throw new Error(invalidGithub(spec));
    return {
      source: spec,
      into: async (folder) => {
        await fs.mkdir(folder);
        const branch = ref ? ['--branch', ref] : [];
        const url = `https://github.com/${owner}/${repo}.git`;
        await git(folder, ['clone', '--quiet', '--depth', '1', ...branch, '--', url, '.'], {
          signal,
        });
        return folder;
      },
    };
  }
  if (spec.endsWith('@npm')) {
    const wanted = spec.slice(0, -'@npm'.length);
    // A package of the registry. npm also takes folders and Git addresses, whose
    // scripts it would run to pack them.
    if (!/^(@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*(@[\w.^~<>=*-]+)?$/i.test(wanted))
      throw new Error(invalidNpm(spec));
    return {
      source: spec,
      into: async (folder) => {
        await fs.mkdir(folder);
        const pack = ['pack', '--ignore-scripts', '--pack-destination', folder, '--', wanted];
        await runCommand('npm', pack, folder, signal);
        const tarball = (await fs.readdir(folder)).find((entry) => entry.endsWith('.tgz'));
        if (!tarball) throw new Error('npm pack produced no tarball');
        await runCommand('tar', ['-xzf', tarball], folder, signal);
        return join(folder, 'package');
      },
    };
  }
  const path = resolve(cwd, spec);
  return { source: path, into: async () => path };
}

function runCommand(
  command: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((done, reject) => {
    const env = { ...process.env, PATH: programPath() };
    const child = spawn(command, args, { cwd, env, signal, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2_000)));
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'ENOENT'
          ? new Error(`This needs ${command}, and it is not installed.`, { cause: error })
          : error,
      ),
    );
    child.on('close', (code) => {
      if (code === 0) done();
      else reject(new Error(`${command} ${args[0]} exited ${code}: ${stderr.trim()}`));
    });
  });
}

/** Plain files and folders only: a link could lead out of the plugin later. */
async function copyPlugin(from: string, to: string): Promise<void> {
  let files = 0;
  let bytes = 0;
  const copy = async (source: string, target: string, prefix: string): Promise<void> => {
    await fs.mkdir(target, { recursive: true });
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      // Not part of the hash, so it must not be there.
      if (entry.name === '.git') continue;
      const [path, copyPath] = [join(source, entry.name), join(target, entry.name)];
      const shown = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await copy(path, copyPath, `${shown}/`);
      else if (entry.isFile()) {
        bytes += (await fs.stat(path)).size;
        if (++files > MAX_FILES || bytes > MAX_BYTES)
          throw new Error('This folder is too large for a plugin.');
        await fs.copyFile(path, copyPath);
      } else {
        const what = entry.isSymbolicLink() ? 'symbolic link' : 'special file';
        throw new Error(`Plugin contains unsupported ${what}: ${shown}`);
      }
    }
  };
  // First, so that a wrong folder is not copied to find that out.
  await readManifest(from);
  await copy(from, to, '');
}

// ── Looking at it ─────────────────────────────────────────────────────────────

const HOOK_EVENTS = [
  ...['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'PreCompact', 'PostCompact'],
  ...['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Notification'],
];

/** What a session reads from it later has to have the right form. */
function checkManifest(manifest: PluginManifest, version?: string): void {
  const wrong = (what: string): never => {
    throw new Error(`plugin.json: ${what}`);
  };
  if (typeof manifest.version !== 'string' || !/^\d[\w.+-]{0,63}$/.test(manifest.version))
    wrong('"version" must be a version such as "1.0.0"');
  const range = manifest.engines?.deepcode;
  if (range !== undefined && version !== undefined && !inVersionRange(version, String(range)))
    wrong(`it needs DeepCode ${range}, and this is ${version}`);
  const { permissions, contributes = {} } = manifest;
  if (
    permissions !== undefined &&
    !(Array.isArray(permissions) && permissions.every((name) => PLUGIN_REQUESTS.includes(name)))
  )
    wrong(`"permissions" can list ${PLUGIN_REQUESTS.map((name) => `"${name}"`).join(', ')}`);
  if (!isRecord(contributes)) wrong('"contributes" must be an object');
  const { tools = [], hooks = {}, mcpServers = {} } = contributes;
  if (!Array.isArray(tools)) wrong('"contributes.tools" must be a list');
  const names = new Set<string>();
  for (const tool of tools) {
    if (!isRecord(tool) || !/^[a-z][a-z0-9_-]*$/i.test(String(tool.name)))
      wrong('a tool needs a "name" of letters, digits, "_" and "-"');
    const name = pluginToolName(manifest.name, tool.name);
    if (name.length > 64) wrong(`the name of the tool "${tool.name}" is too long`);
    if (names.has(name)) wrong(`there are two tools named "${tool.name}"`);
    names.add(name);
    if (typeof tool.description !== 'string' || !tool.description)
      wrong(`the tool "${tool.name}" needs a "description"`);
    if (tool.inputSchema !== undefined && tool.inputSchema?.type !== 'object')
      wrong(`"inputSchema" of the tool "${tool.name}" must have the type "object"`);
  }
  if (!isRecord(hooks)) wrong('"contributes.hooks" must be an object');
  for (const [event, matchers] of Object.entries(hooks)) {
    if (!HOOK_EVENTS.includes(event)) wrong(`there is no hook event "${event}"`);
    if (
      !Array.isArray(matchers) ||
      !matchers.every(
        (entry) => isRecord(entry) && Array.isArray(entry.hooks) && entry.hooks.every(isRecord),
      )
    )
      wrong(`"contributes.hooks.${event}" must be a list of {"matcher", "hooks"}`);
  }
  if (!isRecord(mcpServers)) wrong('"contributes.mcpServers" must be an object');
  for (const [name, server] of Object.entries(mcpServers))
    if (!isRecord(server) || typeof (server.command ?? server.url) !== 'string')
      wrong(`"contributes.mcpServers.${name}" needs a "command" or a "url"`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Installed {
  trust?: PluginTrust;
  /** Some files are there. */
  present: boolean;
  /** They are those the user approved. */
  intact: boolean;
  integrity?: string;
  permissions?: PluginPermission[];
  /** Changes with every installation, rollback and removal. */
  key: string;
}

async function installedNow(
  root: string,
  home: string,
  directory: string | undefined,
  name: string,
): Promise<Installed> {
  const path = join(root, name);
  // On a file system that ignores case, this would replace the files of another.
  const other = (await entries(root)).find(
    (entry) => entry !== name && entry.toLowerCase() === name.toLowerCase(),
  );
  if (other) throw new Error(`There is already a plugin named "${other}".`);
  const trust = entryOf(await loadTrustState(home, directory), name);
  const present = await exists(path);
  const files = present ? await hashFiles(path).catch(() => undefined) : undefined;
  const intact = files !== undefined && trust !== undefined && matchesTrust(trust, files);
  const key = JSON.stringify([trust?.installedAt, trust?.sourceHash, present, intact]);
  // An older DeepCode did not write down what was approved; the files say it.
  const permissions =
    trust?.permissions ??
    (intact ? await readPermissions(path, await readManifest(path)) : undefined);
  return { trust, present, intact, integrity: files?.integrity, permissions, key };
}

function warningsFor(
  { version }: PluginManifest,
  integrity: string,
  /** Undefined for the installed files themselves. */
  source: string | undefined,
  { trust, present, intact }: Installed,
): PluginWarning[] {
  const warnings: PluginWarning[] = [];
  const add = (kind: PluginWarning['kind'], text: string, value?: string) =>
    void warnings.push({ kind, text, ...(value && { value }) });
  if (source === undefined) {
    if (!intact)
      add('here', 'These are the files under this name as they are now. Nobody approved them yet.');
    return warnings;
  }
  if (present && !intact) {
    if (trust)
      add('changed', 'The installed files are not the ones you approved. They will be replaced.');
    else
      add(
        'unapproved',
        'There are files under this name that nobody approved. They will be replaced.',
      );
  }
  if (!trust) return warnings;
  const order = compareVersions(version, trust.version);
  if (order < 0)
    add('older', `This is older than the installed version ${trust.version}.`, trust.version);
  if (order === 0 && trust.integrity && trust.integrity !== integrity)
    add(
      'different',
      `Its files differ from the installed ones, although both are ${version}.`,
      version,
    );
  if (trust.source !== undefined && origin(trust.source) !== origin(source))
    add('elsewhere', `The installed version came from ${trust.source}.`, trust.source);
  return warnings;
}

/** A source without the version. */
function origin(source: string): string {
  if (source.startsWith('gh:')) return source.split('@')[0]!.toLowerCase();
  return source.endsWith('@npm') ? source.replace(/(?<=.)@.*$/, '@npm') : source;
}

// ── Files ─────────────────────────────────────────────────────────────────────

function entryOf(state: TrustState, name: string): PluginTrust | undefined {
  return Object.hasOwn(state.plugins, name) ? state.plugins[name] : undefined;
}

async function isIntact(path: string, trust: PluginTrust): Promise<boolean> {
  return hashFiles(path).then(
    (files) => matchesTrust(trust, files),
    () => false,
  );
}

const exists = (path: string): Promise<boolean> =>
  fs.lstat(path).then(
    () => true,
    () => false,
  );

const entries = (path: string): Promise<string[]> => fs.readdir(path).catch(() => []);

/** What a process that is gone was looking at. */
async function removeAbandoned(root: string): Promise<void> {
  for (const name of await entries(root))
    if (!processAlive(Number.parseInt(name, 10)))
      await fs.rm(join(root, name), { recursive: true, force: true });
}
