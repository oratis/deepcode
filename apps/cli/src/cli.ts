#!/usr/bin/env node
// deepcode CLI entry point.
// Spec: docs/DEVELOPMENT_PLAN.md §5 / §5a
// M2: onboarding + REPL + slash commands + settings + permissions matcher.

import {
  CredentialsStore,
  loadSettings,
  gateUntrustedSettings,
  DirectoryTrustStore,
  defaultModel,
  ModelCatalog,
  PROVIDERS,
  VERSION,
  diagnoseSettings,
  fileContractWarnings,
  loadFileContract,
  redact,
  AppBootstrap,
  ConfiguredProvider,
  loadProfileLayers,
  enterWorkspace,
  runtimePayments,
  WorkspaceManager,
  workspaceVariables,
} from '@deepcode/core';
import {
  AttentionQueue,
  capabilitiesFor,
  runAppServer,
  workspacePrompt,
  WorkspaceRequests,
} from '@deepcode/app-server';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';
import { runDiagnosticsCommand } from './diagnostics-cmd.js';
import { runHeadless } from './headless.js';
import { runMcpCommand } from './mcp-cmd.js';
import { runOnboarding } from './onboarding.js';
import { helpText, parseArgs } from './parse-args.js';
import { startRepl } from './repl.js';
import { runContractCommand } from './contract-cmd.js';
import { runLedgerCommand } from './ledger-cmd.js';
import { runRequestsCommand } from './requests-cmd.js';
import { runSessionsCommand } from './sessions-cmd.js';
import { runPaymentsCommand } from './payments-cmd.js';
import { runCronCommand, runSchedulerRun } from './scheduler.js';
import { dataDirectories, runTrustCommand } from './trust-cmd.js';
import { TrustStore } from './trust.js';
import { runSkillsCommand } from './list-cmd.js';
import { runPluginsCommand } from './plugins-cmd.js';
import { runSetupToken } from './setup-token.js';
import { runCompletion } from './completion.js';
import { runHooksCommand } from './hooks-cmd.js';
import { runAcpCommand } from './acp-cmd.js';
import { runWebCommand, untilInterrupted } from './web-cmd.js';
import { runWorkspaceCommand } from './workspace-cmd.js';

let leaveWorkspace: (() => Promise<void>) | undefined;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.showVersion) {
    process.stdout.write(VERSION + '\n');
    return 0;
  }

  if (args.showHelp) {
    process.stdout.write(helpText(VERSION));
    return 0;
  }

  if (args.unknownFlags.length > 0) {
    process.stderr.write(`Unknown or invalid flags: ${args.unknownFlags.join(' ')}\n`);
    process.stderr.write(`Run \`deepcode --help\` for the full list.\n`);
    return 2;
  }

  // Accepted-but-inert flags. Warn rather than exit: they used to be listed in
  // `--help` and may already sit in someone's scripts, but silently ignoring a
  // flag the user deliberately passed is worse than a noisy line on stderr.
  if (args.unimplementedFlags.length > 0) {
    for (const flag of args.unimplementedFlags) {
      process.stderr.write(`Warning: ${flag} is not implemented yet and was ignored.\n`);
    }
  }

  // -C / --cd <dir>: change the working directory before anything resolves cwd
  // (Codex parity). Done here — after --help/--version short-circuit but before
  // every subcommand/REPL/headless path that reads process.cwd() — so a single
  // chdir covers them all. Validate eagerly so a bad path fails fast (exit 2)
  // instead of surfacing as a confusing error deep in the agent.
  if (args.cwd !== undefined) {
    try {
      process.chdir(args.cwd);
    } catch (err) {
      process.stderr.write(
        `Cannot change to --cd directory "${args.cwd}": ${(err as Error).message}\n`,
      );
      return 2;
    }
  }

  if (args.doctor) {
    return doctor();
  }
  if (args.upgrade) {
    process.stdout.write(`Run: npm i -g @oratis/deepcode@latest\n`);
    process.stdout.write(`(The Mac client updates itself; only the CLI needs this.)\n`);
    return 0;
  }

  // Scheduled tasks: `deepcode scheduler run` (fired by launchd) and the
  // `deepcode cron <install|uninstall|list|status>` management commands.
  if (args.positional[0] === 'scheduler' && args.positional[1] === 'run') {
    await runSchedulerRun({ output: process.stdout });
    return 0;
  }
  if (args.positional[0] === 'cron') {
    return runCronCommand(args.positional.slice(1), {
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'mcp') {
    return runMcpCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
      // `mcp serve` has no attached user, so a permissive ambient mode is
      // clamped unless --mode says otherwise. Same rule as a scheduled job.
      mode: args.mode,
      sandbox: args.sandbox,
    });
  }
  if (args.positional[0] === 'profile' && args.positional[1] === 'inspect') {
    const profileId = args.profile ?? 'interactive';
    const cwd = process.cwd();
    const trust = await new DirectoryTrustStore().statusFor(cwd);
    const layers = await loadProfileLayers({
      profileId,
      cwd,
      workspaceTrusted: trust === 'trusted',
    });
    const bootstrap = new AppBootstrap({
      profileId,
      layers,
      provider: new ConfiguredProvider({ settings: {}, store: new CredentialsStore() }),
    });
    try {
      process.stdout.write(JSON.stringify(await bootstrap.inspect(), null, 2) + '\n');
    } finally {
      await bootstrap.close();
    }
    return 0;
  }
  if (args.positional[0] === 'app-server') {
    const home = process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode');
    await runAppServer({
      input: process.stdin,
      output: process.stdout,
      profileId: args.profile,
      home,
      workspaces: new WorkspaceRequests(new WorkspaceManager(home)),
      attention: AttentionQueue,
      payments: runtimePayments,
      builtinSkills: await resolveBuiltinSkillsDir(),
    });
    return 0;
  }
  if (args.positional[0] === 'web') {
    return runWebCommand({
      home: process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode'),
      cwd: process.cwd(),
      port: args.port,
      remote: args.remote,
      command: args.positional.slice(1),
      signal: untilInterrupted(),
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'acp') {
    return runAcpCommand({
      home: process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode'),
      signal: untilInterrupted(),
      input: process.stdin,
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'diagnostics') {
    const home = process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode');
    return runDiagnosticsCommand(args.positional.slice(1), {
      home,
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'contract') {
    return runContractCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'ledger') {
    return runLedgerCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'requests') {
    return runRequestsCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'sessions') {
    return runSessionsCommand(args.positional.slice(1), {
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.workspace) {
    return runWorkspaceCommand(args.workspace, {
      cwd: process.cwd(),
      directory: process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode'),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'payments') {
    return runPaymentsCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      directory: process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode'),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'trust') {
    return runTrustCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      directories: dataDirectories(),
      output: process.stdout,
    });
  }
  if (args.positional[0] === 'hooks') {
    return runHooksCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      directories: dataDirectories(),
      output: process.stdout,
      errOutput: process.stderr,
    });
  }
  if (args.positional[0] === 'setup-token') {
    return runSetupToken({ token: args.positional[1] });
  }
  if (args.positional[0] === 'plugins') {
    return runPluginsCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'skills') {
    return runSkillsCommand(args.positional.slice(1), {
      cwd: process.cwd(),
      output: process.stdout,
      errOutput: process.stderr,
      json: args.json,
    });
  }
  if (args.positional[0] === 'completion') {
    return runCompletion(args.positional.slice(1), {
      output: process.stdout,
      errOutput: process.stderr,
    });
  }

  // In a workspace: export its variables to every command, and keep it from
  // being archived until this process exits.
  const home = process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode');
  const variables = await workspaceVariables(home, process.cwd());
  if (variables) {
    Object.assign(process.env, variables);
    args.appendSystemPrompt = [workspacePrompt(variables), args.appendSystemPrompt]
      .filter(Boolean)
      .join('\n\n');
  }
  leaveWorkspace = await enterWorkspace(home, process.cwd());

  // Headless one-shot (-p / --print)
  if (args.prompt !== undefined) {
    return runHeadless({
      profileId: args.profile,
      output: process.stdout,
      errOutput: process.stderr,
      cwd: process.cwd(),
      prompt: args.prompt,
      outputFormat: args.outputFormat,
      sandbox: args.sandbox,
      mode: args.mode,
      model: args.model,
      effort: args.effort,
      systemPromptOverride: args.systemPrompt,
      appendSystemPrompt: args.appendSystemPrompt,
      appendSystemPromptFile: args.appendSystemPromptFile,
      allowedTools: args.allowedTools,
      disallowedTools: args.disallowedTools,
      maxTurns: args.maxTurns,
      tokenBudget: args.tokenBudget,
      settingsPath: args.settingsFile,
      noPlugins: args.noPlugins,
      jsonSchema: args.jsonSchema,
      includePartialMessages: args.includePartialMessages,
    });
  }

  // Onboarding if no creds
  const credsStore = new CredentialsStore();
  const existing = await credsStore.load();
  const loaded = await loadSettings({ cwd: process.cwd(), settingsPath: args.settingsFile });
  const trusted = await new DirectoryTrustStore().statusFor(process.cwd());
  const settings = gateUntrustedSettings(loaded, trusted).settings;
  const catalog = new ModelCatalog(settings);
  const selected = catalog.providerOf(args.model ?? defaultModel(settings));
  const keyEnv = catalog.profile(selected).apiKeyEnv ?? PROVIDERS.deepseek.apiKeyEnv;
  if (
    selected === 'deepseek' &&
    !existing.apiKey &&
    !existing.authToken &&
    !process.env[keyEnv] &&
    !(keyEnv === 'DEEPSEEK_API_KEY' && process.env.DEEPSEEK_AUTH_TOKEN) &&
    !settings.apiKeyHelper
  ) {
    const result = await runOnboarding({
      input: process.stdin,
      output: process.stdout,
      store: credsStore,
    });
    if (result.skipped && !result.creds.apiKey && !result.creds.authToken) {
      process.stdout.write('Skipped onboarding. Set DEEPSEEK_API_KEY or re-run `deepcode`.\n');
      return 0;
    }
  }

  // Otherwise: REPL
  return startRepl({
    profileId: args.profile,
    input: process.stdin,
    output: process.stdout,
    cwd: process.cwd(),
    mode: args.mode,
    model: args.model,
    effort: args.effort,
    systemPromptOverride: args.systemPrompt,
    appendSystemPrompt: args.appendSystemPrompt,
    appendSystemPromptFile: args.appendSystemPromptFile,
    allowedTools: args.allowedTools,
    disallowedTools: args.disallowedTools,
    maxTurns: args.maxTurns,
    tokenBudget: args.tokenBudget,
    resume: args.resume,
    resumeId: args.resumeId,
    continueSession: args.continue,
    forkSession: args.forkSession,
    bare: args.bare,
    noColor: args.noColor,
    hideThinking: args.noThinking,
    sandbox: args.sandbox,
    noPlugins: args.noPlugins,
    settingsPath: args.settingsFile,
  });
}

async function doctor(): Promise<number> {
  const cwd = resolve(process.cwd());
  process.stdout.write(`DeepCode v${VERSION}\n`);
  process.stdout.write(`Node: ${process.version}\n`);
  process.stdout.write(`Platform: ${process.platform} ${process.arch}\n`);
  process.stdout.write(`Home: ${homedir()}\n`);
  process.stdout.write(`CWD: ${cwd}\n`);
  let failed = false;
  try {
    const store = new CredentialsStore();
    const creds = await store.load();
    process.stdout.write(`API key: ${redact(creds.apiKey ?? creds.authToken)}\n`);
    process.stdout.write(`Base URL: ${creds.baseURL ?? 'https://api.deepseek.com/v1'}\n`);
  } catch (err) {
    process.stdout.write(`Credentials error: ${(err as Error).message}\n`);
  }
  try {
    const trustStatus = await new TrustStore().statusFor(cwd);
    const config = await diagnoseSettings({ cwd, trustStatus });
    process.stdout.write(`Configuration trust: ${config.trustStatus}\n`);
    for (const layer of config.layers) {
      const status = layer.present ? (layer.trusted ? 'active' : 'untrusted') : 'missing';
      process.stdout.write(`Config ${layer.layer}: ${status} (${layer.path})\n`);
    }
    process.stdout.write(
      `Config gated: ${config.gated.length ? config.gated.join(', ') : 'none'}\n`,
    );
    for (const issue of config.issues) {
      process.stdout.write(`Config ${issue.severity}: [${issue.code}] ${issue.message}\n`);
      if (issue.severity === 'error') failed = true;
    }
  } catch (error) {
    process.stdout.write(`Configuration error: ${(error as Error).message}\n`);
    failed = true;
  }
  // What this runtime may actually do, from the same builder the app-server
  // uses — so `doctor` cannot describe a posture the runtime does not have.
  try {
    const home = process.env.DEEPCODE_HOME ?? resolve(homedir(), '.deepcode');
    const caps = await capabilitiesFor(cwd, home);
    process.stdout.write(`Sandbox: ${caps.sandbox.mode}\n`);
    process.stdout.write(`Write scope: ${caps.writeScope.join(', ') || '(nothing writable)'}\n`);
    process.stdout.write(`File contract: ${caps.permissions.fileContract}\n`);
    process.stdout.write(`Always confirmed: ${caps.confirmationRequired.join(', ')}\n`);
    process.stdout.write(`Ledger: ${caps.ledger.enabled ? caps.ledger.path : 'disabled'}\n`);
    const contract = await loadFileContract({ cwd, directory: home });
    for (const warning of fileContractWarnings({ ...contract, sandboxMode: caps.sandbox.mode })) {
      process.stdout.write(`Warning: ${warning}\n`);
    }
  } catch (error) {
    process.stdout.write(`Capabilities error: ${(error as Error).message}\n`);
  }
  return failed ? 1 : 0;
}

const run = main().finally(() => leaveWorkspace?.().catch(() => undefined));
run.then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`Fatal: ${(err as Error).message}\n`);
    process.exit(1);
  },
);
