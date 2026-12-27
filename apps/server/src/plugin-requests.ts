// `plugins/*`: installing in two steps, so that what gets installed is what the
// user looked at. Decision: docs/adr/0019-plugin-installation.md

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
  listPlugins,
  preparePlugin,
  preparePluginUpdate,
  rollbackPlugin,
  uninstallPlugin,
  VERSION,
  visibleLine,
  type PluginCandidate,
  type PluginPermission,
} from '@deepcode/core';
import {
  ProtocolInvariantError,
  type PluginAbility,
  type PluginsInspectResult,
  type PluginsListResult,
  type ProtocolRequest,
} from '@deepcode/protocol';

import { optionalString, requiredId, requiredString } from './request-params.js';

interface Look {
  id: string;
  /** Ends the fetching. */
  stop: AbortController;
  /** Once it is fetched. */
  candidate?: PluginCandidate;
}

export class PluginRequests {
  /** There is one at a time. */
  #look: Look | undefined;
  #closed = false;
  readonly #running = new Set<Promise<unknown>>();

  /** @param directory The DeepCode data directory. */
  constructor(private readonly directory: string) {}

  handle(request: ProtocolRequest): Promise<unknown> {
    const answer = this.#answer(request);
    const over = answer.then(
      () => undefined,
      () => undefined,
    );
    this.#running.add(over);
    void over.then(() => this.#running.delete(over));
    return answer;
  }

  /** Nothing is fetched or written once this is over. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#forget();
    await Promise.all(this.#running);
  }

  async #answer({ method, params }: ProtocolRequest): Promise<unknown> {
    const { directory } = this;
    switch (method) {
      case 'plugins/inspect': {
        const name = optionalString(params, 'name');
        const spec = name ?? requiredString(params, 'spec').trim();
        return readable(() => this.#inspect(spec, name !== undefined));
      }
      case 'plugins/discard':
        await this.#forget();
        return { discarded: true };
      case 'plugins/install': {
        const id = requiredId(params, 'id');
        await readable(() => this.#install(id));
        break;
      }
      case 'plugins/rollback': {
        const name = requiredString(params, 'name');
        await readable(() => rollbackPlugin(name, { directory }));
        break;
      }
      case 'plugins/uninstall':
        await uninstallPlugin(requiredString(params, 'name'), undefined, directory);
        break;
    }
    return this.#list();
  }

  async #inspect(spec: string, installed: boolean): Promise<PluginsInspectResult> {
    const left = this.#forget();
    const look: Look = (this.#look = { id: randomUUID(), stop: new AbortController() });
    await left;
    const { signal } = look.stop;
    const options = { directory: this.directory, version: VERSION, signal };
    try {
      const candidate = await (installed
        ? preparePluginUpdate(spec, options)
        : preparePlugin(specOf(spec), options));
      if (this.#look !== look || this.#closed) {
        await candidate.discard();
        signal.throwIfAborted();
      }
      look.candidate = candidate;
      return describe(look.id, candidate);
    } catch (error) {
      if (this.#look === look) this.#look = undefined;
      throw signal.aborted ? new Error('Cancelled.', { cause: error }) : error;
    }
  }

  async #install(id: string): Promise<void> {
    const candidate = this.#look?.id === id ? this.#look.candidate : undefined;
    if (!candidate) throw new Error('This is not what you looked at last. Look at it again.');
    // From here on nothing else removes its files.
    this.#look = undefined;
    try {
      await candidate.install();
    } finally {
      await candidate.discard();
    }
  }

  async #forget(): Promise<void> {
    const look = this.#look;
    this.#look = undefined;
    look?.stop.abort();
    await look?.candidate?.discard();
  }

  async #list(): Promise<PluginsListResult> {
    const { plugins, issues } = await listPlugins({ directory: this.directory });
    return {
      plugins: plugins.map(({ manifest, source, previous, permissions }) => ({
        ...{ name: manifest.name, version: visibleLine(manifest.version) },
        ...(manifest.description && { description: visibleLine(String(manifest.description)) }),
        ...(source && { source: visibleLine(source) }),
        ...(previous && { previous: visibleLine(previous) }),
        abilities: abilities(permissions),
      })),
      issues: issues.map((issue) => ({ ...issue, text: visibleLine(issue.text) })),
    };
  }
}

/** Whatever is wrong is about the plugin, not about the server: the user has to read it. */
async function readable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new ProtocolInvariantError(visibleLine((error as Error).message));
  }
}

/** The server has no folder of its own that a relative path could start from. */
function specOf(spec: string): string {
  if (spec.startsWith('gh:') || spec.endsWith('@npm') || isAbsolute(spec)) return spec;
  if (spec.startsWith('~/')) return join(homedir(), spec.slice(2));
  throw new Error('Expected gh:owner/repo, a package with @npm, or the whole path of a folder.');
}

function describe(id: string, candidate: PluginCandidate): PluginsInspectResult {
  const { manifest, installed, integrity, source, permissions, added, removed, warnings } =
    candidate;
  const { name, version, description, author } = manifest;
  return {
    ...{ id, name, version: visibleLine(version), source: visibleLine(source) },
    ...(description && { description: visibleLine(String(description)) }),
    ...(author && { author: visibleLine(String(author)) }),
    abilities: abilities(permissions),
    ...(installed && {
      installed: {
        version: visibleLine(installed.version),
        same: installed.integrity === integrity,
      },
    }),
    ...{ added: abilities(added), removed: abilities(removed) },
    warnings: warnings.map(({ kind, value, text }) => ({
      ...{ kind, text: visibleLine(text) },
      ...(value && { value: visibleLine(value) }),
    })),
  };
}

/** Written by the author: no character may hide a part of it. */
const abilities = (permissions: PluginPermission[]): PluginAbility[] =>
  permissions.map(({ kind, value }) => ({ kind, value: visibleLine(value) }));
