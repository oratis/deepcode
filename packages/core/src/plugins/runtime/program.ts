// The tools a plugin brings. Its program starts with the first call and stays
// for the next ones; if it ended, or had to be stopped, the next call starts it
// again. Decision: docs/adr/0020-plugin-tools.md

import type { SandboxConfig } from '../../config/types.js';
import { readResultCard } from '../../tools/presentation.js';
import type { ToolHandler, ToolResult } from '../../types.js';
import type { InstalledPlugin } from '../manifest.js';
import type { PluginCapabilityBridge } from '../wireup.js';
import { generatePluginToken, PluginSubprocess } from './subprocess.js';

export interface PluginProgramOptions {
  plugin: InstalledPlugin;
  host: PluginCapabilityBridge;
  /** Default isolation; only explicit danger-full-access / enabled:false opts out. */
  sandbox?: SandboxConfig;
}

/** `plugin__<plugin>__<tool>`, in the letters every model provider accepts. */
export function pluginToolName(plugin: string, tool: string): string {
  return `plugin__${plugin.replaceAll('.', '_')}__${tool}`;
}

export class PluginProgram {
  /** The program as it is after everything asked of it so far. */
  #running: Promise<PluginSubprocess | undefined> = Promise.resolve(undefined);
  #closed = false;

  constructor(private readonly options: PluginProgramOptions) {}

  /** Start it now, to see whether it loads and has all its tools. */
  async load(): Promise<void> {
    await this.#program();
  }

  tools(): ToolHandler[] {
    const { name: plugin, contributes } = this.options.plugin.manifest;
    return (contributes?.tools ?? []).map(({ name: tool, description, inputSchema }) => {
      const name = pluginToolName(plugin, tool);
      return {
        name,
        definition: { name, description, inputSchema: inputSchema ?? { type: 'object' } },
        execute: async (input, { signal, cwd }) => {
          const program = await this.#program();
          return resultOf(await program.callTool(tool, input, { signal, cwd }));
        },
      };
    });
  }

  async stop(): Promise<void> {
    this.#closed = true;
    await (await this.#running)?.stop();
  }

  #program(): Promise<PluginSubprocess> {
    const before = this.#running;
    const next = before.then(async (last) => {
      if (last?.isAlive) return last;
      await last?.stop(); // It ended by itself; its private folder is still there.
      if (this.#closed) throw new Error('The session of this plugin is over');
      const token = generatePluginToken();
      const tools = Boolean(this.options.plugin.manifest.contributes?.tools?.length);
      const program = new PluginSubprocess({ ...this.options, tools, token });
      await program.start();
      return program;
    });
    // Not forgotten if it could not be stopped: the end of the session says so.
    this.#running = next.catch(() => before);
    return next;
  }
}

/** Text, or an object with text: nothing else reaches the model. */
function resultOf(value: unknown): ToolResult {
  const { content, isError, card } = (value ?? {}) as Record<string, unknown>;
  if (typeof content !== 'string')
    return { content: 'Error: the tool of the plugin returned no text', isError: true };
  const shown = readResultCard(card);
  return { content, isError: isError === true, ...(shown && { data: { card: shown } }) };
}
