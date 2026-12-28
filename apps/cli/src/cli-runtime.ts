// What `deepcode` and `deepcode -p` have in common: the same flags lead to the
// same runtime. Decision: docs/adr/0014-one-composition.md

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeSdkEngine } from '@deepcode/app-server';
import {
  BUILTIN_TOOLS,
  ConfiguredProvider,
  CredentialsStore,
  defaultModel,
  runtimePayments,
  type Mode,
  type SandboxMode,
  type TurnLimits,
} from '@deepcode/core';
import {
  loadWorkspaceConfig,
  openRuntime,
  resolveEffort,
  type Runtime,
  type RuntimeDiagnostic,
  type RuntimeOptions,
  type RuntimeProfileId,
} from '@deepcode/core/runtime';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';

export interface RuntimeFlags {
  cwd: string;
  /** Override $HOME for tests. */
  home?: string;
  profileId?: RuntimeProfileId;
  /** `--settings <file>` → a settings file that wins over discovered layers. */
  settingsPath?: string;
  /** These win over the settings. */
  mode?: string;
  model?: string;
  effort?: string;
  /** `--sandbox <mode>` */
  sandbox?: SandboxMode;
  tokenBudget?: number;
  /** Replace the default system prompt entirely. */
  systemPromptOverride?: string;
  /** Append text to the system prompt. */
  appendSystemPrompt?: string;
  /** Path to a file whose contents are appended to system prompt. */
  appendSystemPromptFile?: string;
  /** Of the built-in tools only these. */
  allowedTools?: string[];
  /** None of these, wherever they come from. */
  disallowedTools?: string[];
  /** `--no-plugins` → leave out all plugins. */
  noPlugins?: boolean;
}

/** What the flags and the files on disk come to. Nothing runs before `open`. */
export async function configureRuntime(flags: RuntimeFlags, profileId: RuntimeProfileId) {
  const { cwd, home, settingsPath } = flags;
  const config = await loadWorkspaceConfig({
    ...{ cwd, home, settingsPath },
    profileId: flags.profileId ?? profileId,
  });
  const { settings, loaded } = config;
  const store = new CredentialsStore({ home });
  const provider = new ConfiguredProvider({ settings, store });
  const mode = (flags.mode ?? settings.permissions?.defaultMode ?? 'default') as Mode;
  const limits: TurnLimits = {
    ...settings.limits,
    ...(flags.tokenBudget && { tokenBudget: flags.tokenBudget }),
  };

  /** Also returns what the user should know. */
  const open = async (
    more: Pick<RuntimeOptions, 'mcp' | 'permissions' | 'signal' | 'log'>,
  ): Promise<{ runtime: Runtime; problems: RuntimeDiagnostic[] }> => {
    const problems: RuntimeDiagnostic[] = [];
    const warn = (code: string, message: string): void => {
      problems.push({ source: 'config', code, severity: 'warning', message });
    };
    const promptEnd = [flags.appendSystemPrompt ?? ''];
    if (flags.appendSystemPromptFile)
      try {
        promptEnd.push(await readFile(flags.appendSystemPromptFile, 'utf8'));
      } catch (error) {
        const { message } = error as Error;
        warn('prompt_file_unreadable', `Could not read --append-system-prompt-file: ${message}`);
      }
    const { allowedTools, disallowedTools } = flags;
    const runtime = await openRuntime({
      ...{ cwd, home, config, provider, mode, limits, promptEnd, ...more },
      engines: [new ClaudeSdkEngine({ settings, store })],
      sandbox: flags.sandbox,
      prompt: flags.systemPromptOverride,
      tools: allowedTools && BUILTIN_TOOLS.filter(({ name }) => allowedTools.includes(name)),
      deniedTools: disallowedTools,
      noPlugins: flags.noPlugins,
      builtinSkills: await resolveBuiltinSkillsDir(),
      payments: runtimePayments(loaded, join(home ?? homedir(), '.deepcode')),
    });
    // Say up front how far the contract reaches. A read `deny` with the sandbox
    // off looks like protection and is not. An invalid one is among them too.
    problems.push(...runtime.diagnostics.filter(({ code }) => code !== 'file_contract_invalid'));
    for (const warning of await runtime.host.contractWarnings(cwd)) warn('file_contract', warning);
    return { runtime, problems };
  };

  return {
    ...{ config, settings, store, provider, mode, limits, open },
    model: flags.model ?? defaultModel(settings),
    effort: resolveEffort(settings, flags.effort),
  };
}
