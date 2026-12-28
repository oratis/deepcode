import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  BUILTIN_TOOLS,
  ConfiguredProvider,
  defaultModel,
  RestoreReviewActionTool,
  type LoadedSettings,
  type RuntimePayments,
  type McpConnections,
  type McpServerConfig,
  type TurnLimits,
} from '@deepcode/core';
import { appendAllowMatcher, settingsPaths } from '@deepcode/core/config';
import { CredentialsStore } from '@deepcode/core/credentials';
import {
  DEFAULT_SYSTEM_PROMPT,
  loadWorkspaceConfig,
  openRuntime,
  resolveEffort,
  type RuntimeProfileId,
} from '@deepcode/core/runtime';
import { SessionManager } from '@deepcode/core/sessions';

import { ClaudeSdkEngine } from './engines/claude-sdk.js';
import type { Goals } from './goals.js';
import { RuntimeHostExecutor } from './runtime-executor.js';
import type { SessionMessages } from './session-messages.js';
import { withWorkspaceVariables, workspacePrompt } from './workspace-tools.js';
import type { SessionWork } from './session-jobs.js';

/** Clients of the app-server show findings next to the lines they are about. */
const REVIEW_PROMPT =
  'For code review, call SubmitReviewFinding once for each actionable issue, using a precise ' +
  'workspace-relative path and line range.';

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
    /** What a session keeps between turns. Without it shells and commands end with the turn. */
    work?: (threadId: string) => SessionWork;
    /** The same for the MCP servers of a session. */
    mcp?: (threadId: string, cwd: string) => McpConnections;
    /** Servers that this session has besides those in the settings. */
    mcpServers?: (threadId: string) => Record<string, McpServerConfig> | undefined;
    /** Tools that the client has no way to serve. Read for each turn. */
    deniedTools?: () => string[];
    /** Gives agents the tools to write to other sessions. */
    messages?: SessionMessages;
    /** Gives them the tools of the goal of their session, and its budget. */
    goals?: Goals;
    /** The folder with the skills that ship with DeepCode, if this host has it. */
    builtinSkills?: string;
  } = {},
): RuntimeHostExecutor {
  const directory = home ?? join(homedir(), '.deepcode');
  const sessionManager = new SessionManager({
    root: join(directory, 'sessions'),
  });
  // One at a time: sessions that run side by side can add to the same file.
  let saving: Promise<unknown> = Promise.resolve();
  const saveAllowRule = (cwd: string, rule: string): Promise<void> => {
    const saved = saving.then(() => appendAllowMatcher(settingsPaths({ cwd }).localPath, rule));
    saving = saved.catch(() => undefined);
    return saved;
  };
  return new RuntimeHostExecutor({
    work: options.work,
    createHost: async (cwd, mode, context) => {
      const profileId = options.profileId ?? 'app-server';
      const config = await loadWorkspaceConfig({ cwd, directory: home, profileId });
      const { settings, loaded } = config;
      const store = new CredentialsStore({
        directory: home,
        forceFile: options.forceFileCredentials,
      });
      const provider = new ConfiguredProvider({ settings, store });
      const variables = await options.workspaceVariables?.(cwd);
      const tools = variables
        ? withWorkspaceVariables(BUILTIN_TOOLS, variables, settings.sandbox?.excludedCommands)
        : BUILTIN_TOOLS;
      const running = context.modeExplicit ? mode : (settings.permissions?.defaultMode ?? mode);
      const { threadId, turnId, input, signal } = context;
      const goal = await options.goals?.turn(threadId, turnId, input);
      // Its budget does not hold in another session, so it hands nothing over there.
      const messages = goal?.tokens === undefined ? options.messages : undefined;
      const runtime = await openRuntime({
        ...{ cwd, directory: home, config, provider },
        engines: [new ClaudeSdkEngine({ settings, store })],
        mode: running,
        tools: [
          ...tools,
          ...(context.reviewAction?.kind === 'revert' ? [RestoreReviewActionTool] : []),
          ...(messages?.tools({ threadId, turnId, cwd, mode: running, signal, input }) ?? []),
          ...(goal?.tools ?? []),
        ],
        prompt: [
          `${DEFAULT_SYSTEM_PROMPT} ${REVIEW_PROMPT}`,
          ...(variables ? [workspacePrompt(variables)] : []),
          ...(goal?.prompt ? [goal.prompt] : []),
        ].join('\n\n'),
        builtinSkills: options.builtinSkills,
        mcp: options.mcp?.(threadId, cwd),
        mcpServers: options.mcpServers?.(threadId),
        deniedTools: options.deniedTools?.(),
        limits: goal?.tokens === undefined ? undefined : within(settings.limits, goal.tokens),
        payments: options.payments?.(loaded, directory),
        signal,
      });
      return {
        host: runtime.host,
        systemPrompt: runtime.systemPrompt,
        model: defaultModel(settings),
        effort: resolveEffort(settings),
        parameters: (model, effort) => provider.parameters(model, effort),
        contextWindow: (model) => provider.contextWindow(model),
        diagnostics: runtime.diagnostics,
        prepareUserMessage: runtime.withResources,
        describe: messages && ((tool, call) => messages.describe(tool, call)),
        // The rules of a directory that isn't trusted are not read, and a rule
        // for all projects would let that directory decide what a command does.
        // As the CLI does: the turn is over and it is up to the user again.
        turnEnded: async (stopReason, signal) => {
          await runtime.hooks.dispatch({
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
        saveAllowRule: config.trusted ? (rule) => saveAllowRule(cwd, rule) : undefined,
        close: runtime.close,
      };
    },
    sessionManager,
  });
}

/** The smaller of the two budgets. One that makes no sense stays, and is refused as always. */
function within(limits: TurnLimits | undefined, tokens: number): TurnLimits {
  const own = limits?.tokenBudget;
  return { ...limits, tokenBudget: own === undefined || own >= tokens ? tokens : own };
}
