// What a plugin can do once it is installed. Read from its files, by the same
// rules by which a session loads them, so it does not depend on what the plugin
// says about itself.

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { McpServerConfig } from '../config/types.js';
import { pickTransportKind } from '../mcp/client.js';
import type { PluginManifest } from './manifest.js';

/** What the program of a plugin can ask for. The rules of the user decide each time. */
export const PLUGIN_REQUESTS = ['read', 'write', 'run', 'fetch'] as const;
export type PluginRequest = (typeof PLUGIN_REQUESTS)[number];

export interface PluginPermission {
  kind: 'program' | 'request' | 'tool' | 'hook' | 'server' | 'skill' | 'agent' | 'command';
  /** Which one, in full: two are the same permission only if this is the same. */
  value: string;
}

export function describePermission({ kind, value }: PluginPermission): string {
  switch (kind) {
    case 'program':
      return `Runs its own program (${value}), without direct access to your files and the network`;
    case 'request':
      return `The program can ask to ${REQUEST_TEXT[value as PluginRequest] ?? value}`;
    case 'tool':
      return `Gives the model the tool ${value}, run by its program`;
    case 'hook':
      return `Runs on ${value}`;
    case 'server':
      return `Starts or contacts a tool server, outside the sandbox: ${value}`;
    default:
      return `Adds the ${kind} ${value}`;
  }
}

const REQUEST_TEXT: Record<PluginRequest, string> = {
  read: 'read files',
  write: 'change files',
  run: 'run commands',
  fetch: 'fetch web pages',
};

/** What the program may ask for: what the manifest names, or all if it names nothing. */
export function pluginRequests({ permissions }: PluginManifest): PluginRequest[] {
  return permissions
    ? PLUGIN_REQUESTS.filter((request) => permissions.includes(request))
    : [...PLUGIN_REQUESTS];
}

export async function readPermissions(
  directory: string,
  manifest: PluginManifest,
): Promise<PluginPermission[]> {
  const found: PluginPermission[] = [];
  const add = (kind: PluginPermission['kind'], value: string) => void found.push({ kind, value });

  if (await isFile(join(directory, 'index.js'))) {
    add('program', 'index.js');
    for (const request of pluginRequests(manifest)) add('request', request);
  }
  for (const { name } of manifest.contributes?.tools ?? []) add('tool', name);
  for (const [event, matchers] of Object.entries(manifest.contributes?.hooks ?? {}))
    for (const { matcher, hooks } of matchers as Array<{ matcher?: string; hooks: unknown[] }>)
      for (const handler of hooks)
        add('hook', `${event}${matcher ? ` (${matcher})` : ''}: ${hookText(handler)}`);
  for (const [name, config] of Object.entries(manifest.contributes?.mcpServers ?? {}))
    add('server', `${name}: ${serverText(config as McpServerConfig)}`);

  for (const name of await names(join(directory, 'skills')))
    if (await isFile(join(directory, 'skills', name, 'SKILL.md'))) add('skill', name);
  for (const kind of ['agent', 'command'] as const)
    for (const name of await names(join(directory, `${kind}s`)))
      if (name.endsWith('.md')) add(kind, `${kind === 'command' ? '/' : ''}${name.slice(0, -3)}`);
  return found;
}

/** Those of `wanted` that are not in `given`. */
export function missingPermissions(
  wanted: PluginPermission[],
  given: PluginPermission[],
): PluginPermission[] {
  const key = ({ kind, value }: PluginPermission): string => `${kind} ${value}`;
  const known = new Set(given.map(key));
  return wanted.filter((permission) => !known.has(key(permission)));
}

function hookText(handler: unknown): string {
  const { type, command } = handler as { type?: string; command?: string };
  return type === 'command' && command ? command : JSON.stringify(handler);
}

function serverText(config: McpServerConfig): string {
  const { command, args = [], url, env, headers, headersHelper } = config;
  const target =
    pickTransportKind(config) === 'stdio'
      ? [command, ...args].map((part) => (/^[\w@%+=:,./-]+$/.test(part!) ? part : `'${part}'`))
      : [url];
  const given = [...Object.keys(env ?? {}), ...Object.keys(headers ?? {})];
  if (given.length > 0) target.push(`(sets ${given.join(', ')})`);
  if (headersHelper) target.push(`(runs ${headersHelper})`);
  return target.join(' ');
}

async function names(directory: string): Promise<string[]> {
  try {
    return (await fs.readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function isFile(path: string): Promise<boolean> {
  return fs.stat(path).then(
    (stat) => stat.isFile(),
    () => false,
  );
}
