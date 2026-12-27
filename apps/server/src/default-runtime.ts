import { homedir } from 'node:os';
import { configuredEngine } from './engines/claude-sdk.js';
import { CredentialsStore } from '@deepcode/core/credentials';
import {
  appendAllowMatcher,
  DirectoryTrustStore,
  gateUntrustedSettings,
  HookTrustStore,
  loadSettings,
  settingsPaths,
} from '@deepcode/core/config';
import {
  ConfiguredProvider,
  defaultModel,
  type LoadedSettings,
  type RuntimePayments,
  type McpConnections,
  type ShellRegistry,
} from '@deepcode/core';
import {
  RuntimeHost,
  effectivePermissions,
  loadProfileLayers,
  type RuntimeProfileId,
} from '@deepcode/core/runtime';
import { SessionManager } from '@deepcode/core/sessions';

import { RuntimeHostExecutor } from './runtime-executor.js';
import { composeRuntime, resolveComposedMode } from './runtime-composition.js';

/**
 * `runtimePayments`, from a host that pays. A parameter and not an import,
 * because the editor bundle starts here too and must not carry that code.
 */
export type PaymentsFactory = (
  loaded: LoadedSettings,
  directory: string,
) => RuntimePayments | undefined;

export function createDefaultTurnExecutor(
  home?: string,
  options: {
    forceFileCredentials?: boolean;
    profileId?: RuntimeProfileId;
    /** `DEEPCODE_*` variables for commands in a workspace; nothing elsewhere. */
    workspaceVariables?: (cwd: string) => Promise<Record<string, string> | undefined>;
    payments?: PaymentsFactory;
    /** The shells a session keeps between turns. Without it they end with the turn. */
    shells?: (threadId: string) => ShellRegistry;
    /** The same for the MCP servers of a session. */
    mcp?: (threadId: string, cwd: string) => McpConnections;
  } = {},
): RuntimeHostExecutor {
  const trustStore = new DirectoryTrustStore({ directory: home });
  const hookTrustStore = new HookTrustStore({ directory: home });
  const sessionManager = new SessionManager({
    root: home ? `${home}/sessions` : undefined,
  });
  // One at a time: sessions that run side by side can add to the same file.
  let saving: Promise<unknown> = Promise.resolve();
  const saveAllowRule = (cwd: string, rule: string): Promise<void> => {
    const saved = saving.then(() => appendAllowMatcher(settingsPaths({ cwd }).localPath, rule));
    saving = saved.catch(() => undefined);
    return saved;
  };
  return new RuntimeHostExecutor({
    shells: options.shells,
    createHost: async (cwd, mode, context) => {
      const loaded = await loadSettings({ cwd, directory: home });
      const trustStatus = await trustStore.statusFor(cwd);
      const profileId = options.profileId ?? 'app-server';
      const profileLayers = await loadProfileLayers({
        profileId,
        cwd,
        directory: home,
        workspaceTrusted: trustStatus === 'trusted',
      });
      const gate = gateUntrustedSettings(loaded, trustStatus);
      const hookReview = await hookTrustStore.review(cwd, loaded, gate.settings.hooks);
      const settings = { ...gate.settings, hooks: hookReview.hooks };
      const effectiveMode = resolveComposedMode(mode, context.modeExplicit, settings);
      const provider = new ConfiguredProvider({
        settings,
        store: new CredentialsStore({ directory: home, forceFile: options.forceFileCredentials }),
      });
      const composition = await composeRuntime({
        cwd,
        directory: home,
        settings,
        mode: effectiveMode,
        provider,
        requestApproval: context.requestApproval,
        signal: context.signal,
        mcp: options.mcp?.(context.threadId, cwd),
        includeReviewRestore: context.reviewAction?.kind === 'revert',
        workspaceVariables: await options.workspaceVariables?.(cwd),
      });
      let host: RuntimeHost;
      try {
        host = new RuntimeHost({
          profileId,
          profileLayers,
          profileStateDirectory: `${home ?? `${homedir()}/.deepcode`}/runtime-generations`,
          toolExecutionBinding: composition.toolExecutionBinding,
          engine: configuredEngine(
            settings,
            new CredentialsStore({ directory: home, forceFile: options.forceFileCredentials }),
          ),
          provider,
          tools: composition.tools,
          cwd,
          mode: effectiveMode,
          permissions: effectivePermissions(settings.permissions),
          hooks: composition.hooks,
          autoMode: settings.autoMode,
          sandboxConfig: withAdditionalWritableDirs(
            settings.sandbox,
            settings.permissions?.additionalDirectories,
            cwd,
          ),
          pluginDirs: composition.pluginDirs,
          limits: settings.limits,
          payments: options.payments?.(loaded, home ?? `${homedir()}/.deepcode`),
        });
        await host.bootstrap.start();
      } catch (error) {
        // Its plugins and MCP servers run already.
        await composition.close();
        throw error;
      }
      return {
        host,
        systemPrompt: composition.systemPrompt,
        model: defaultModel(settings),
        effort: composition.effort,
        parameters: (model, effort) => provider.parameters(model, effort),
        contextWindow: (model) => provider.contextWindow(model),
        diagnostics: composition.diagnostics,
        prepareUserMessage: composition.prepareUserMessage,
        // The rules of a directory that isn't trusted are not read, and a rule
        // for all projects would let that directory decide what a command does.
        // As the CLI does: the turn is over and it is up to the user again.
        turnEnded: async (stopReason, signal) => {
          await composition.hooks.dispatch({
            event: 'Notification',
            cwd,
            signal,
            triggeredAt: new Date().toISOString(),
            payload: {
              message: 'DeepCode finished responding — awaiting your input.',
              stopReason,
            },
          });
        },
        saveAllowRule: trustStatus === 'trusted' ? (rule) => saveAllowRule(cwd, rule) : undefined,
        close: async () => {
          try {
            await host.close();
          } finally {
            await composition.close();
          }
        },
      };
    },
    sessionManager,
  });
}
import { withAdditionalWritableDirs } from '@deepcode/core';
