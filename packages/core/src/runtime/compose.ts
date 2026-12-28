// The one composition of a runtime: what a folder and its user contribute, the
// tools, the prompt and the host that runs turns. `deepcode -p`, a CLI session
// and the app-server differ in what they pass, not in how it is put together.
// Decision: docs/adr/0014-one-composition.md

import { homedir } from 'node:os';
import { join } from 'node:path';

import { createKernel, type KernelPlugin } from '@deepcode/kernel';

import type { TurnLimits } from '../budget.js';
import { loadFileContract } from '../config/file-contract-loader.js';
import type {
  DeepCodeSettings,
  McpServerConfig,
  PermissionRules,
  SandboxMode,
} from '../config/types.js';
import { HookDispatcher } from '../hooks/index.js';
import { McpConnections, selectMcpServers } from '../mcp/connections.js';
import { expandMcpResourceRefs, type ResourceRef } from '../mcp/client.js';
import { loadMemory } from '../memory/index.js';
import {
  applyStyle,
  findStyle,
  loadOutputStyles,
  type OutputStyle,
} from '../output-styles/index.js';
import type { RuntimePayments } from '../payments/port.js';
import {
  collectPluginContributions,
  createPluginCapabilityBridge,
  wirePlugins,
  type WiredPlugin,
} from '../plugins/index.js';
import type { Provider } from '../providers/types.js';
import { withSandboxMode } from '../sandbox/policy.js';
import { withAdditionalWritableDirs } from '../sandbox/index.js';
import {
  buildSkillsDescriptionBlock,
  loadSkills,
  makeSkillTool,
  type Skill,
} from '../skills/index.js';
import { BUILTIN_TOOLS, ToolRegistry, type ToolHandler } from '../tools/index.js';
import type { Effort, Mode } from '../types.js';
import type { RuntimeDiagnostic } from './diagnostic.js';
import { chooseEngine, type AgentEngine } from './engine.js';
import { RuntimeHost } from './host.js';
import { RuntimeMcp } from './mcp.js';
import { ToolExecutionBinding } from './tool-execution.js';
import type { WorkspaceConfig } from './workspace-config.js';

export const DEFAULT_SYSTEM_PROMPT =
  'You are DeepCode, an AI coding assistant powered by DeepSeek. Help the user with their ' +
  'codebase using the available tools. Be concise and accurate. When you modify files, briefly ' +
  'explain what you changed and why.';

export interface RuntimeOptions {
  cwd: string;
  /** Override $HOME for tests. */
  home?: string;
  /** The DeepCode data directory, if it isn't `.deepcode` in the home folder. */
  directory?: string;
  /** From `loadWorkspaceConfig`. */
  config: WorkspaceConfig;
  provider: Provider;
  /** What the program has besides DeepCode's own loop. The settings name the one to use. */
  engines?: readonly AgentEngine[];
  mode: Mode;
  /** Default: those of the settings. */
  permissions?: PermissionRules;
  /** Wins over the settings. */
  sandbox?: SandboxMode;
  /** Goes before the limits in the settings. */
  limits?: TurnLimits;
  /** From `runtimePayments(loaded, directory)`. Absent means no payments. */
  payments?: RuntimePayments;
  /** Instead of all built-in ones. Skills, MCP servers and plugins add theirs. */
  tools?: ToolHandler[];
  /** Tools that are not available, wherever they come from. */
  deniedTools?: string[];
  /** Leave out all plugins, whatever the settings say. */
  noPlugins?: boolean;
  /** The folder with the skills that ship with DeepCode. */
  builtinSkills?: string;
  /** Where the prompt starts. Default: `DEFAULT_SYSTEM_PROMPT`. */
  prompt?: string;
  /** What the prompt ends with. */
  promptEnd?: string[];
  /** The servers a session keeps between runtimes. Without it they end with this one. */
  mcp?: McpConnections;
  /** What this session has besides the servers in the settings. Wins over the same name there. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Of the turn this is for. */
  signal?: AbortSignal;
  /** One line a time about the plugins that were loaded. */
  log?: (line: string) => void;
}

export interface Runtime {
  host: RuntimeHost;
  tools: ToolRegistry;
  hooks: HookDispatcher;
  mcp: RuntimeMcp;
  plugins: WiredPlugin[];
  /** Plugins that run, for what else they have: commands, agents. */
  pluginDirs: string[];
  systemPrompt: string;
  diagnostics: RuntimeDiagnostic[];
  /** Put the MCP resources a message names (`@server:uri`) into it. */
  withResources(
    text: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; resolved: ResourceRef[]; diagnostics: RuntimeDiagnostic[] }>;
  /** In the reverse order. Throws if something still runs. */
  close(): Promise<void>;
}

/** A flag wins over `DEEPCODE_EFFORT_LEVEL`, and that over the settings. */
export function resolveEffort(settings: DeepCodeSettings, flag?: string): Effort {
  const known: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'] satisfies Effort[];
  const wanted = [flag, process.env.DEEPCODE_EFFORT_LEVEL?.trim(), settings.effortLevel];
  return (wanted.find((level) => level && known.includes(level)) ?? 'medium') as Effort;
}

/** What the parts of a runtime offer each other. */
interface Services {
  /** What enabled plugins have for the loaders. */
  extensions: { dirs: string[]; mcpServers: Record<string, McpServerConfig>; run: boolean };
  memory: string;
  skills: Skill[];
  style: OutputStyle | undefined;
  hooks: HookDispatcher;
  tools: ToolRegistry;
  mcp: RuntimeMcp;
  prompt: string;
  /** Leads the plugins' calls to the tools of the turn that runs. */
  binding: ToolExecutionBinding;
  plugins: WiredPlugin[];
  host: RuntimeHost;
}
type Name = keyof Services;

const service = (name: Name): string => `deepcode.${name}`;

/**
 * A part of the runtime. It gets what it `needs`, and what it hands to `atEnd`
 * runs before any of that is gone, also if a later part can't start.
 */
function part<N extends Name, const Needs extends readonly Name[]>(
  name: N,
  needs: Needs,
  start: (
    services: Pick<Services, Needs[number]>,
    atEnd: (end: () => void | Promise<void>) => void,
  ) => Services[N] | Promise<Services[N]>,
): KernelPlugin {
  return {
    id: `deepcode.runtime.${name}`,
    requires: needs.map(service),
    provides: [service(name)],
    async apply(context) {
      const services = Object.fromEntries(
        needs.map((need) => [need, (context.get(service(need)) as { value: unknown }).value]),
      ) as Pick<Services, Needs[number]>;
      const value = await start(services, (end) => void context.effect(() => end));
      // Boxed: an empty text is something to offer as well.
      context.provide(service(name), { value });
    },
  };
}

export async function openRuntime(options: RuntimeOptions): Promise<Runtime> {
  const { cwd, home, directory, config } = options;
  const { settings } = config;
  const data = directory ?? join(home ?? homedir(), '.deepcode');
  const where = { cwd, home, directory };
  const diagnostics: RuntimeDiagnostic[] = [];
  const failed = (source: 'mcp' | 'plugin', code: string, what: string, error: unknown): void => {
    diagnostics.push({
      ...{ source, code, severity: 'error' },
      message: `${what}: ${(error as Error).message}`,
    });
  };
  const sandboxConfig = withAdditionalWritableDirs(
    withSandboxMode(settings.sandbox, options.sandbox),
    settings.permissions?.additionalDirectories,
    cwd,
  );

  const engine = chooseEngine(options.engines ?? [], settings.engine);
  const parts = [
    part('extensions', [], async () => {
      const none = { dirs: [], mcpServers: {}, run: false };
      if (options.noPlugins || settings.plugins?.globalEnabled === false) return none;
      try {
        const disabled = settings.disabledPlugins;
        return { ...(await collectPluginContributions({ home, directory, disabled })), run: true };
      } catch (error) {
        failed('plugin', 'plugin_discovery_failed', 'Plugin discovery failed', error);
        return none;
      }
    }),

    part('memory', [], async () => {
      const maxBytes = (settings.memoryLoadCapKB ?? 100) * 1024;
      return (await loadMemory({ ...where, maxBytes })).text;
    }),

    part('skills', ['extensions'], ({ extensions }) =>
      loadSkills({
        ...where,
        builtinDir: options.builtinSkills,
        pluginDirs: extensions.dirs,
        overrides: settings.skillOverrides,
      }),
    ),

    part('style', [], async () =>
      findStyle(await loadOutputStyles(where), settings.outputStyle ?? 'default'),
    ),

    part('prompt', ['memory', 'skills', 'style'], ({ memory, skills, style }) => {
      const start = [
        options.prompt ?? DEFAULT_SYSTEM_PROMPT,
        memory,
        buildSkillsDescriptionBlock(skills),
      ];
      const styled = applyStyle(start.filter(Boolean).join('\n\n'), style);
      return [styled, ...(options.promptEnd ?? [])].filter(Boolean).join('\n\n');
    }),

    part(
      'hooks',
      [],
      () =>
        new HookDispatcher({
          hooks: settings.hooks,
          disableAllHooks: settings.disableAllHooks,
          allowedHttpHookUrls: settings.allowedHttpHookUrls,
        }),
    ),

    part('tools', ['skills'], ({ skills }) => {
      const tools = new ToolRegistry(options.tools ?? BUILTIN_TOOLS);
      if (skills.length > 0) tools.register(makeSkillTool(skills));
      return tools;
    }),

    part('mcp', ['extensions', 'tools'], async ({ extensions, tools }, atEnd) => {
      // The user's settings win over a plugin with the same name.
      const selection = selectMcpServers(settings, extensions.mcpServers, options.mcpServers);
      const own = options.mcp ? undefined : new McpConnections(where);
      if (own) atEnd(() => own.close());
      const mcp = new RuntimeMcp(tools, selection, options.mcp ?? own!, !own);
      atEnd(() => mcp.release());
      try {
        diagnostics.push(...(await mcp.refresh(options.signal)));
      } catch (error) {
        // A turn that was stopped has nothing to report.
        if (!options.signal?.aborted)
          failed('mcp', 'mcp_composition_failed', 'MCP composition failed', error);
      }
      return mcp;
    }),

    part('binding', [], () => new ToolExecutionBinding()),

    part(
      'plugins',
      ['extensions', 'hooks', 'mcp', 'tools', 'binding'],
      async ({ extensions, hooks, tools, binding }, atEnd) => {
        if (!extensions.run) return [];
        try {
          const wired = await wirePlugins({
            ...{ home, directory, hooks },
            disabled: settings.disabledPlugins,
            capabilities: createPluginCapabilityBridge(binding),
            sandbox: sandboxConfig,
            log: options.log ?? (() => undefined),
          });
          atEnd(() => wired.shutdown());
          for (const tool of wired.plugins.flatMap((plugin) => plugin.contributedTools))
            if (!tools.get(tool.name)) tools.register(tool);
          const warn = (code: string, message: string): void => {
            diagnostics.push({ source: 'plugin', code, severity: 'warning', message });
          };
          for (const mismatch of wired.hashMismatches) warn('plugin_hash_mismatch', mismatch);
          for (const failure of wired.spawnFailures)
            warn('plugin_start_failed', `Plugin failed to start: ${failure}`);
          return wired.plugins;
        } catch (error) {
          failed('plugin', 'plugin_wire_failed', 'Plugin wire-up failed', error);
          return [];
        }
      },
    ),

    part(
      'host',
      ['extensions', 'hooks', 'tools', 'binding', 'plugins'],
      async ({ extensions, hooks, tools, binding }, atEnd) => {
        const denied = [...new Set(options.deniedTools)];
        const host = new RuntimeHost({
          ...{ cwd, home, directory, hooks, tools, sandboxConfig },
          profileId: config.profileId,
          profileLayers: [
            ...config.profileLayers,
            ...(denied.length > 0
              ? [
                  {
                    source: 'startup' as const,
                    value: { schemaVersion: 1, tools: { deny: denied } },
                  },
                ]
              : []),
          ],
          profileStateDirectory: join(data, 'runtime-generations'),
          toolExecutionBinding: binding,
          engine,
          provider: options.provider,
          mode: options.mode,
          permissions: options.permissions ?? settings.permissions,
          autoMode: settings.autoMode,
          pluginDirs: extensions.dirs,
          limits: { ...settings.limits, ...options.limits },
          payments: options.payments,
        });
        atEnd(() => host.close());
        await host.bootstrap.start();
        return host;
      },
    ),
  ];

  // Read by the host as well, which goes by it. Here only to say what is wrong.
  const contract = await loadFileContract(where);
  if (contract.status === 'invalid')
    diagnostics.push({
      ...{ source: 'config', code: 'file_contract_invalid', severity: 'error' },
      message: `File contract at ${contract.path} could not be parsed, so no path rules are in effect: ${contract.error}`,
    });

  const kernel = await createKernel(parts);
  const get = <N extends Name>(name: N): Services[N] =>
    (kernel.context.get(service(name)) as { value: Services[N] }).value;
  const mcp = get('mcp');
  return {
    host: get('host'),
    tools: get('tools'),
    hooks: get('hooks'),
    mcp,
    plugins: get('plugins'),
    pluginDirs: get('extensions').dirs,
    systemPrompt: get('prompt'),
    diagnostics,
    withResources: async (text, signal = options.signal) => {
      if (mcp.handles.length === 0) return { text, resolved: [], diagnostics: [] };
      const expanded = await expandMcpResourceRefs(text, mcp.handles, signal);
      return {
        text: expanded.text,
        resolved: expanded.resolved,
        diagnostics: expanded.errors.map(({ ref, error }) => ({
          ...{ source: 'mcp', code: 'mcp_resource_failed', severity: 'warning' },
          message: `MCP resource @${ref.server}:${ref.uri} failed: ${error}`,
        })),
      };
    },
    close: async () => {
      try {
        await kernel.close();
      } catch (error) {
        throw new Error(`cleanup_incomplete: ${reasons(error)}`, { cause: error });
      }
    },
  };
}

function reasons(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(reasons).join('; ');
  return error instanceof Error ? error.message : String(error);
}
