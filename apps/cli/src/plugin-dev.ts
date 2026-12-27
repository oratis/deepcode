// For people who write a plugin: a first one to start from, and trying one out
// without installing it. Guide: docs/plugins.md

import { promises as fs } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  BUILTIN_TOOLS,
  createPluginCapabilityBridge,
  effectivePermissions,
  gateUntrustedSettings,
  isPluginName,
  loadFileContract,
  loadSettings,
  PluginProgram,
  pluginToolName,
  readResultCard,
  ToolExecutionBinding,
  ToolExecutionService,
  ToolRegistry,
  VERSION,
  type PluginManifest,
} from '@deepcode/core';
import { TrustStore } from './trust.js';
import { visibleLine } from './visible.js';

const INDEX = `/** @type {import('@oratis/deepcode/plugin').Plugin} */
export default {
  tools: {
    async count_words({ file }, { read }) {
      const words = (await read(file)).split(/\\s+/).filter(Boolean);
      return \`\${file} has \${words.length} words.\`;
    },
  },
};
`;

/** Writes a plugin with one tool. Returns its folder. */
export async function newPlugin(cwd: string, folder: string): Promise<string> {
  const path = resolve(cwd, folder);
  const name = basename(path);
  if (!isPluginName(name))
    throw new Error('The folder gives the plugin its name: letters, digits, ".", "_" and "-" only');
  const manifest = {
    name,
    version: '0.1.0',
    description: 'What it is for, in one line',
    engines: { deepcode: `>=${VERSION}` },
    permissions: ['read'],
    contributes: {
      tools: [
        {
          name: 'count_words',
          description: 'Count the words in a text file.',
          inputSchema: {
            type: 'object',
            properties: { file: { type: 'string', description: 'Path of the file' } },
            required: ['file'],
          },
        },
      ],
    },
  } satisfies PluginManifest;
  await fs.mkdir(path, { recursive: true });
  if ((await fs.readdir(path)).length > 0) throw new Error(`There is something in ${path} already`);
  const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
  await fs.writeFile(join(path, 'plugin.json'), json(manifest));
  await fs.writeFile(join(path, 'package.json'), json({ private: true, type: 'module' }));
  await fs.writeFile(join(path, 'index.js'), INDEX);
  return path;
}

export interface TryPluginOptions {
  cwd: string;
  home?: string;
  /** The plugin, where its author has it. */
  path: string;
  manifest: PluginManifest;
  /** A tool to call. Without one its program is only loaded. */
  tool?: string;
  /** The input of the tool, as JSON. */
  input?: string;
  confirm?: (question: string) => Promise<boolean>;
}

/**
 * Loads the program of a plugin as a session would, and calls one of its tools.
 * What the tool asks for goes by the rules of the user, with the user to ask.
 * Returns what the tool said, or the names of all of them; nothing if there is
 * no program.
 */
export async function tryPlugin(options: TryPluginOptions): Promise<string | undefined> {
  const { cwd, home, path, manifest, tool, confirm } = options;
  const names = (manifest.contributes?.tools ?? []).map(({ name }) => name);
  if (tool !== undefined && !names.includes(tool))
    throw new Error(`It has no tool "${tool}", only: ${names.join(', ') || 'none'}`);
  if (!(await fs.readdir(path)).includes('index.js')) return undefined;
  const input = parseInput(options.input);

  // As for everything that runs in a project: one that nobody trusts yet does not
  // loosen the rules.
  const trust = await new TrustStore({ home }).statusFor(cwd);
  const { settings } = gateUntrustedSettings(await loadSettings({ cwd, home }), trust);
  const { contract, status, error } = await loadFileContract({ cwd, home });
  if (status === 'invalid') throw new Error(`The file contract could not be read: ${error}`);

  const binding = new ToolExecutionBinding();
  const program = new PluginProgram({
    plugin: { manifest, path, sourceHash: '', enabled: true },
    host: createPluginCapabilityBridge(binding),
    sandbox: settings.sandbox,
  });
  const called = pluginToolName(manifest.name, tool ?? '');
  const permissions = effectivePermissions(settings.permissions);
  const execution = new ToolExecutionService({
    cwd,
    mode: 'default',
    tools: new ToolRegistry([...BUILTIN_TOOLS, ...program.tools()]),
    // Whoever types the name of the tool wants it to run. What it asks for is another matter.
    permissions: { ...permissions, allow: [...(permissions.allow ?? []), called] },
    contract,
    sandboxConfig: settings.sandbox,
    unattended: !confirm,
    approval:
      confirm &&
      (async (name, request, { reason }) =>
        confirm(`\n${visibleLine(`${name} ${JSON.stringify(request)}`)}\n  ${reason}\nOK? [y/N] `)),
  });
  const unbind = binding.bind(execution);
  try {
    await program.load();
    if (tool === undefined) return names.join(', ');
    const { content, isError, data } = await execution.run(called, input, 'test');
    if (isError) throw new Error(content);
    const card = readResultCard(data?.card);
    if (!card) return content;
    const state = (status?: string): string => (status ? ` (${status})` : '');
    const rows = card.rows.map((row) => `  ${row.label}  ${row.value}${state(row.status)}`);
    return [content, '', `On screen: ${card.title}${state(card.status)}`, ...rows].join('\n');
  } finally {
    unbind();
    await execution.close();
    await program.stop();
  }
}

function parseInput(text = '{}'): Record<string, unknown> {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    throw new Error(`The input is not JSON: ${(error as Error).message}`, { cause: error });
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('The input has to be a JSON object, such as {"file":"notes.md"}');
  return input as Record<string, unknown>;
}
