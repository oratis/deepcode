import { ToolExecutionBinding } from '@deepcode/core/runtime';
import { createPluginCapabilityBridge } from '@deepcode/core/plugins';
import type { Effort, Mode, Provider } from '@deepcode/core';
import { withAdditionalWritableDirs } from '@deepcode/core';
import {
  loadFileContract,
  type DeepCodeSettings,
  type McpServerConfig,
} from '@deepcode/core/config';
import { HookDispatcher } from '@deepcode/core/hooks';
import { loadMemory } from '@deepcode/core/memory';
import {
  closeAllMcpServers,
  connectAllMcpServers,
  expandMcpResourceRefs,
  type McpClientHandle,
} from '@deepcode/core/mcp';
import { applyStyle, findStyle, loadOutputStyles } from '@deepcode/core/output-styles';
import { collectPluginContributions, wirePlugins, type WireResult } from '@deepcode/core/plugins';
import { buildSkillsDescriptionBlock, loadSkills, makeSkillTool } from '@deepcode/core/skills';
import {
  BUILTIN_TOOLS,
  installToolSearch,
  RestoreReviewActionTool,
  ToolRegistry,
} from '@deepcode/core/tools';

import { withWorkspaceVariables, workspacePrompt } from './workspace-tools.js';

export const DEFAULT_APP_SERVER_SYSTEM_PROMPT =
  'You are DeepCode, an AI coding assistant powered by DeepSeek. Help the user with their ' +
  'codebase using the available tools. Be concise and accurate. When you modify files, briefly ' +
  'explain what you changed and why. For code review, call SubmitReviewFinding once for each ' +
  'actionable issue, using a precise workspace-relative path and line range.';

export interface RuntimeCompositionDiagnostic {
  source: 'mcp' | 'plugin' | 'config';
  code: string;
  severity: 'warning' | 'error';
  message: string;
}

export interface RuntimePreparedMessage {
  text: string;
  diagnostics: RuntimeCompositionDiagnostic[];
}

export interface RuntimeCompositionServices {
  collectPluginContributions: typeof collectPluginContributions;
  connectAllMcpServers: typeof connectAllMcpServers;
  closeAllMcpServers: typeof closeAllMcpServers;
  expandMcpResourceRefs: typeof expandMcpResourceRefs;
  wirePlugins: typeof wirePlugins;
}

const DEFAULT_SERVICES: RuntimeCompositionServices = {
  collectPluginContributions,
  connectAllMcpServers,
  closeAllMcpServers,
  expandMcpResourceRefs,
  wirePlugins,
};

export interface RuntimeCompositionOptions {
  cwd: string;
  directory?: string;
  settings: DeepCodeSettings;
  mode?: Mode;
  provider?: Provider;
  requestApproval?: (toolName: string, reason: string) => Promise<'allow' | 'deny' | 'always'>;
  signal?: AbortSignal;
  services?: Partial<RuntimeCompositionServices>;
  includeReviewRestore?: boolean;
  /** Set when `cwd` is a parallel workspace. */
  workspaceVariables?: Record<string, string>;
}

export interface RuntimeComposition {
  toolExecutionBinding: ToolExecutionBinding;
  tools: ToolRegistry;
  hooks: HookDispatcher;
  systemPrompt: string;
  model: string;
  effort: Effort;
  pluginDirs: string[];
  diagnostics: RuntimeCompositionDiagnostic[];
  prepareUserMessage: (text: string) => Promise<RuntimePreparedMessage>;
  close: () => Promise<void>;
}

export function resolveComposedMode(
  requested: Mode,
  modeExplicit: boolean,
  settings: DeepCodeSettings,
): Mode {
  return modeExplicit ? requested : (settings.permissions?.defaultMode ?? requested);
}

/** Compose trusted filesystem context and turn-scoped external resources. */
export async function composeRuntime(
  options: RuntimeCompositionOptions,
): Promise<RuntimeComposition> {
  const { cwd, directory, settings } = options;
  const services = { ...DEFAULT_SERVICES, ...options.services };
  const diagnostics: RuntimeCompositionDiagnostic[] = [];
  // Loaded here so the plugin capability bridge is gated by the same path rules
  // as the agent's own tools; a plugin subprocess must not be a way around them.
  const fileContract = await loadFileContract({ cwd, directory });
  if (fileContract.status === 'invalid') {
    diagnostics.push({
      source: 'config',
      code: 'file_contract_invalid',
      severity: 'error',
      message: `File contract at ${fileContract.path} could not be parsed, so no path rules are in effect: ${fileContract.error}`,
    });
  }
  const pluginsEnabled = settings.plugins?.globalEnabled !== false;
  let pluginDiscoverySucceeded = true;
  let pluginDirs: string[] = [];
  let pluginMcpServers: Record<string, McpServerConfig> = {};

  if (pluginsEnabled) {
    try {
      const contribution = await services.collectPluginContributions({
        directory,
        disabled: settings.disabledPlugins,
      });
      pluginDirs = contribution.dirs;
      pluginMcpServers = contribution.mcpServers;
    } catch (error) {
      pluginDiscoverySucceeded = false;
      diagnostics.push({
        source: 'plugin',
        code: 'plugin_discovery_failed',
        severity: 'error',
        message: `Plugin discovery failed: ${(error as Error).message}`,
      });
    }
  }

  const [memory, skills, styles] = await Promise.all([
    loadMemory({
      cwd,
      directory,
      maxBytes: (settings.memoryLoadCapKB ?? 100) * 1024,
    }),
    loadSkills({
      cwd,
      directory,
      pluginDirs,
      overrides: settings.skillOverrides,
    }),
    loadOutputStyles({ cwd, directory }),
  ]);

  const { workspaceVariables } = options;
  const tools = new ToolRegistry(
    workspaceVariables
      ? withWorkspaceVariables(
          BUILTIN_TOOLS,
          workspaceVariables,
          settings.sandbox?.excludedCommands,
        )
      : BUILTIN_TOOLS,
  );
  if (options.includeReviewRestore) tools.register(RestoreReviewActionTool);
  if (skills.length > 0) tools.register(makeSkillTool(skills));
  const hooks = new HookDispatcher({
    hooks: settings.hooks,
    disableAllHooks: settings.disableAllHooks,
    allowedHttpHookUrls: settings.allowedHttpHookUrls,
  });

  const allMcpServers = { ...pluginMcpServers, ...(settings.mcpServers ?? {}) };
  let mcpServers: McpClientHandle[] = [];
  if (Object.keys(allMcpServers).length > 0) {
    try {
      const connected = await services.connectAllMcpServers(allMcpServers, {
        enabledOnly: settings.enabledMcpjsonServers,
        disabled: settings.disabledMcpjsonServers ?? [],
        directory,
      });
      mcpServers = connected.handles;
      for (const error of connected.errors) {
        diagnostics.push({
          source: 'mcp',
          code: 'mcp_connect_failed',
          severity: 'warning',
          message: `MCP server "${error.serverName}" failed: ${error.error}`,
        });
      }
      const deferred = [];
      for (const handle of mcpServers) {
        const defer = allMcpServers[handle.serverName]?.alwaysLoad === false;
        for (const tool of handle.tools) {
          if (defer) {
            deferred.push({
              name: tool.name,
              description: tool.definition.description,
              expand: () => tool,
            });
          } else {
            tools.register(tool);
          }
        }
      }
      installToolSearch(tools, deferred);
    } catch (error) {
      diagnostics.push({
        source: 'mcp',
        code: 'mcp_composition_failed',
        severity: 'error',
        message: `MCP composition failed: ${(error as Error).message}`,
      });
    }
  }

  const toolExecutionBinding = new ToolExecutionBinding();
  let pluginsWire: WireResult | null = null;
  if (pluginsEnabled && pluginDiscoverySucceeded) {
    try {
      pluginsWire = await services.wirePlugins({
        directory,
        disabled: settings.disabledPlugins,
        hooks,
        capabilities: createPluginCapabilityBridge(toolExecutionBinding),
        sandbox: withAdditionalWritableDirs(
          settings.sandbox,
          settings.permissions?.additionalDirectories,
          cwd,
        ),
        log: () => undefined,
      });
      for (const plugin of pluginsWire.plugins) {
        for (const tool of plugin.contributedTools) {
          if (!tools.get(tool.name)) tools.register(tool);
        }
      }
      for (const mismatch of pluginsWire.hashMismatches) {
        diagnostics.push({
          source: 'plugin',
          code: 'plugin_hash_mismatch',
          severity: 'warning',
          message: mismatch,
        });
      }
      for (const name of pluginsWire.spawnFailures) {
        diagnostics.push({
          source: 'plugin',
          code: 'plugin_start_failed',
          severity: 'warning',
          message: `Plugin "${name}" failed to start`,
        });
      }
    } catch (error) {
      diagnostics.push({
        source: 'plugin',
        code: 'plugin_wire_failed',
        severity: 'error',
        message: `Plugin wire-up failed: ${(error as Error).message}`,
      });
    }
  }

  let systemPrompt = DEFAULT_APP_SERVER_SYSTEM_PROMPT;
  if (workspaceVariables) systemPrompt += `\n\n${workspacePrompt(workspaceVariables)}`;
  if (memory.text) systemPrompt += `\n\n${memory.text}`;
  const skillsBlock = buildSkillsDescriptionBlock(skills);
  if (skillsBlock) systemPrompt += `\n\n${skillsBlock}`;
  systemPrompt = applyStyle(systemPrompt, findStyle(styles, settings.outputStyle ?? 'default'));

  let closed = false;
  return {
    toolExecutionBinding,
    tools,
    hooks,
    systemPrompt,
    model: settings.model ?? 'deepseek-chat',
    effort: settings.effortLevel ?? 'medium',
    pluginDirs,
    diagnostics,
    prepareUserMessage: async (text) => {
      if (mcpServers.length === 0) return { text, diagnostics: [] };
      const expanded = await services.expandMcpResourceRefs(text, mcpServers);
      return {
        text: expanded.text,
        diagnostics: expanded.errors.map((error) => ({
          source: 'mcp' as const,
          code: 'mcp_resource_failed',
          severity: 'warning' as const,
          message: `MCP resource @${error.ref.server}:${error.ref.uri} failed: ${error.error}`,
        })),
      };
    },
    close: async () => {
      if (closed) return;
      closed = true;
      const settled = await Promise.allSettled([
        pluginsWire?.shutdown() ?? Promise.resolve(),
        services.closeAllMcpServers(mcpServers),
      ]);
      const failures = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failures.length)
        throw new AggregateError(
          failures.map((r) => r.reason),
          'cleanup_incomplete: runtime composition',
        );
    },
  };
}

export { createPluginCapabilityBridge as buildPluginCapabilityBridge };
