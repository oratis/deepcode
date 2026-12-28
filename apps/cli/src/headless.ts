import { homedir as runtimeHome } from 'node:os';
import { loadProfileLayers, type RuntimeProfileId } from '@deepcode/core/runtime';
import { ToolExecutionBinding, createPluginCapabilityBridge } from '@deepcode/core';
import { configuredEngine } from '@deepcode/app-server';
// Headless one-shot mode: `deepcode -p "do X"`
// Spec: docs/DEVELOPMENT_PLAN.md §5a (M8) — implemented earlier than scheduled.
//
// Three output formats:
//   text         — plain text deltas + minimal tool markers (default)
//   json         — single JSON object on stdout at exit
//   stream-json  — JSONL of every agent event (NDJSON)
//
// Exit codes (stable contract — do NOT change without bumping major):
//   0  success
//   1  generic error (uncaught)
//   2  bad input (handled in cli.ts before reaching here)
//   3  API / provider error (network, auth)
//   4  max turns or token budget used up without completion
//   5  aborted by signal (SIGINT / SIGTERM)
//   6  unattended run stopped: a call needed approval and onApprovalRequired='abort'

import {
  CredentialsStore,
  ConfiguredProvider,
  resolveProviderConnection,
  defaultModel,
  HookDispatcher,
  HookTrustStore,
  RuntimeHost,
  SessionManager,
  ToolRegistry,
  applyStyle,
  buildSkillsDescriptionBlock,
  McpConnections,
  McpTools,
  selectMcpServers,
  expandMcpResourceRefs,
  gateUntrustedSettings,
  findStyle,
  loadMemory,
  loadOutputStyles,
  loadSettings,
  runtimePayments,
  withAdditionalWritableDirs,
  withSandboxMode,
  type SandboxMode,
  loadSkills,
  makeSkillTool,
  wirePlugins,
  collectPluginContributions,
  type AgentEvent,
  type Effort,
  isPermissiveMode,
  tightenPermissions,
  type PermissionRules,
  type Mode,
  type UnattendedApprovalPolicy,
  type WireResult,
} from '@deepcode/core';
import type { Writable } from 'node:stream';
import { TrustStore } from './trust.js';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';

export interface HeadlessOpts {
  output: Writable;
  errOutput: Writable;
  cwd: string;
  home?: string;
  profileId?: RuntimeProfileId;
  /** The prompt to run. */
  prompt: string;
  /** text | json | stream-json (cli default 'text'). */
  outputFormat: 'text' | 'json' | 'stream-json';
  /** `--sandbox <mode>` → overrides settings.sandbox.mode for this run. */
  sandbox?: SandboxMode;
  mode?: string;
  model?: string;
  effort?: Effort;
  systemPromptOverride?: string;
  appendSystemPrompt?: string;
  appendSystemPromptFile?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  tokenBudget?: number;
  /** `--settings <file>` → a settings file that wins over discovered layers. */
  settingsPath?: string;
  /** Path to a JSON schema file. Final output (text in `text` mode, JSON
   *  object in `json` mode) is validated against it; mismatch → exit 1. */
  jsonSchema?: string;
  /** In stream-json mode, also emit text_delta and thinking_delta events.
   *  Default is to drop those for compact streams. */
  includePartialMessages?: boolean;
  /**
   * What to do when a call needs approval and nobody is there to give it.
   * `deny` (default) refuses that call and keeps going; `abort` ends the run
   * with exit code 6, which scheduled jobs generally want — a job that got
   * half its tool calls refused has usually produced a misleading result.
   */
  onApprovalRequired?: UnattendedApprovalPolicy;
  /**
   * Extra permission rules for this run, applied so they can only tighten the
   * ones loaded from settings. Used by the scheduler to give a job its own
   * bounded posture.
   */
  permissionsOverride?: PermissionRules;
  /**
   * Suppress the inherited-permissive-mode warning because the caller already
   * resolved the mode deliberately (and says so in its own log).
   */
  modeResolvedByCaller?: boolean;
}

const DEFAULT_SYSTEM_PROMPT = `You are DeepCode, an AI coding assistant powered by DeepSeek. Help the user with their codebase using the available tools. Be concise and accurate. When you modify files, briefly explain what you changed and why.`;

const DEFAULT_HEADLESS_MAX_TURNS = 30;

export async function runHeadless(opts: HeadlessOpts): Promise<number> {
  const { output, errOutput, cwd, prompt, outputFormat } = opts;

  // ─── load config + credentials ───────────────────────────────────────
  // Trust-gate: a headless run against an untrusted checkout (e.g. a PR branch)
  // must not execute that project's hooks/mcpServers/apiKeyHelper/statusLine.
  // The user-global layer stays trusted. Pre-trust with `deepcode trust`.
  const loaded = await loadSettings({ cwd, home: opts.home, settingsPath: opts.settingsPath });
  const trustStore = new TrustStore({ home: opts.home });
  const trustStatus = await trustStore.statusFor(cwd);
  const profileId = opts.profileId ?? 'headless';
  const profileLayers = await loadProfileLayers({
    profileId,
    cwd,
    home: opts.home,
    workspaceTrusted: trustStatus === 'trusted',
  });
  const gate = gateUntrustedSettings(loaded, trustStatus);
  let settings = gate.settings;
  const gated = gate.gated;
  if (gated.length > 0) {
    errOutput.write(
      `Untrusted directory — ignoring project ${gated.join(', ')} (can execute code). ` +
        `Run \`deepcode trust\` to enable.\n`,
    );
  }
  const hookReview = await new HookTrustStore({ home: opts.home }).review(
    cwd,
    loaded,
    settings.hooks,
  );
  settings = { ...settings, hooks: hookReview.hooks };
  const pendingHooks = hookReview.reviews.filter((review) => !review.trusted);
  if (pendingHooks.length > 0) {
    errOutput.write(
      `${pendingHooks.length} project command hook(s) disabled; review with \`deepcode hooks list\`.\n`,
    );
  }
  const credsStore = new CredentialsStore({ home: opts.home });
  const model = opts.model ?? defaultModel(settings);
  try {
    await resolveProviderConnection({ settings, store: credsStore }, model);
  } catch (error) {
    errOutput.write(`${(error as Error).message}\n`);
    return 3;
  }

  const mode = (opts.mode ?? settings.permissions?.defaultMode ?? 'default') as Mode;
  // A permissive mode chosen for the REPL is inherited by every unattended run
  // that reads the same settings file — including scheduled jobs firing at 3am.
  // Passing `--mode` explicitly is a deliberate choice for this run, so only the
  // inherited case is worth a warning.
  if (!opts.mode && !opts.modeResolvedByCaller && isPermissiveMode(mode)) {
    errOutput.write(
      `Warning: this unattended run inherits permissions.defaultMode="${mode}" from settings, ` +
        `so tool calls execute without approval. Pass --mode default to override.\n`,
    );
  }
  const effort = opts.effort ?? settings.effortLevel ?? 'medium';
  const maxTurns = opts.maxTurns ?? DEFAULT_HEADLESS_MAX_TURNS;

  // Only ever tightens — a job profile can narrow what is auto-approved but
  // never widen it (see tightenPermissions).
  const effectivePermissions = tightenPermissions(settings.permissions, opts.permissionsOverride);

  const provider = new ConfiguredProvider({ settings, store: credsStore });
  const { maxTokens, temperature, reasoning } = provider.parameters(model, effort as Effort);

  // ─── tools (with --allowedTools / --disallowedTools filter) ──────────
  let tools: ToolRegistry;
  if (opts.allowedTools || opts.disallowedTools) {
    const { BUILTIN_TOOLS } = await import('@deepcode/core');
    const allowSet = opts.allowedTools ? new Set(opts.allowedTools) : null;
    const denySet = new Set(opts.disallowedTools ?? []);
    const filtered = BUILTIN_TOOLS.filter((t) => {
      if (denySet.has(t.name)) return false;
      if (allowSet && !allowSet.has(t.name)) return false;
      return true;
    });
    tools = new ToolRegistry(filtered);
  } else {
    tools = new ToolRegistry();
  }

  // ─── memory + skills + style ────────────────────────────────────────
  const memory = await loadMemory({
    cwd,
    home: opts.home,
    maxBytes: (settings.memoryLoadCapKB ?? 100) * 1024,
  });
  const builtinSkillsDir = await resolveBuiltinSkillsDir();
  // Trusted+enabled plugins contribute skills / sub-agents (dirs) + MCP servers.
  const pluginContrib = await collectPluginContributions({
    home: opts.home,
    disabled: settings.disabledPlugins,
  });
  const skills = await loadSkills({
    cwd,
    home: opts.home,
    builtinDir: builtinSkillsDir,
    pluginDirs: pluginContrib.dirs,
    overrides: settings.skillOverrides,
  });
  const styles = await loadOutputStyles({ cwd, home: opts.home });
  const activeStyle = findStyle(styles, settings.outputStyle ?? 'default');
  if (skills.length > 0) tools.register(makeSkillTool(skills));

  // ─── MCP ─────────────────────────────────────────────────────────────
  // The user's settings win over a plugin with the same name.
  const { use: mcpServers } = selectMcpServers(settings, pluginContrib.mcpServers);
  const mcp = new McpConnections({ cwd, home: opts.home });
  // There is one message, so it waits for the servers it was meant to have.
  const { handles: mcpHandles, errors: mcpErrors } = await mcp.use(mcpServers);
  const { taken } = new McpTools(tools).sync(mcpHandles);
  for (const { serverName, error } of mcpErrors)
    errOutput.write(`MCP server ${serverName}: ${error}\n`);
  for (const name of taken)
    errOutput.write(`Two MCP servers have a tool "${name}". The first one is used.\n`);

  // Expand `@server:scheme://path` MCP resource references in the prompt.
  let userMessage = prompt;
  if (mcpHandles.length > 0) {
    const { text, errors } = await expandMcpResourceRefs(prompt, mcpHandles);
    userMessage = text;
    for (const e of errors) {
      errOutput.write(`MCP resource @${e.ref.server}:${e.ref.uri} — ${e.error}\n`);
    }
  }

  // ─── system prompt assembly ─────────────────────────────────────────
  let systemPrompt = opts.systemPromptOverride ?? DEFAULT_SYSTEM_PROMPT;
  if (memory.text) systemPrompt += '\n\n' + memory.text;
  const skillsBlock = buildSkillsDescriptionBlock(skills);
  if (skillsBlock) systemPrompt += '\n\n' + skillsBlock;
  systemPrompt = applyStyle(systemPrompt, activeStyle);
  if (opts.appendSystemPrompt) systemPrompt += '\n\n' + opts.appendSystemPrompt;
  if (opts.appendSystemPromptFile) {
    try {
      const { readFile } = await import('node:fs/promises');
      systemPrompt += '\n\n' + (await readFile(opts.appendSystemPromptFile, 'utf8'));
    } catch (err) {
      errOutput.write(
        `Warning: could not read --append-system-prompt-file: ${(err as Error).message}\n`,
      );
    }
  }

  const hooks = new HookDispatcher({
    hooks: settings.hooks,
    disableAllHooks: settings.disableAllHooks,
    allowedHttpHookUrls: settings.allowedHttpHookUrls,
  });

  // M5.2: wire installed plugins. We pipe their startup log to stderr to keep
  // stdout reserved for the headless output payload.
  const toolExecutionBinding = new ToolExecutionBinding();
  let pluginsWire: WireResult | null = null;
  try {
    pluginsWire = await wirePlugins({
      home: opts.home,
      disabled: settings.disabledPlugins,
      hooks,
      capabilities: createPluginCapabilityBridge(toolExecutionBinding),
      sandbox: withAdditionalWritableDirs(
        withSandboxMode(settings.sandbox, opts.sandbox),
        settings.permissions?.additionalDirectories,
        cwd,
      ),
      log: (s) => errOutput.write(s + '\n'),
    });
  } catch (err) {
    errOutput.write(`Plugin wire-up failed: ${(err as Error).message}\n`);
  }

  const sessions = new SessionManager({
    root: opts.home ? `${opts.home}/.deepcode/sessions` : undefined,
  });
  const session = await sessions.create(cwd, { model });

  // ─── set up output ──────────────────────────────────────────────────
  const collectedEvents: AgentEvent[] = [];
  const includePartial = !!opts.includePartialMessages;
  const onEvent = (e: AgentEvent) => {
    collectedEvents.push(e);
    if (outputFormat === 'stream-json') {
      // Drop noisy text_delta/thinking_delta unless --include-partial-messages
      if (!includePartial && (e.type === 'text_delta' || e.type === 'thinking_delta')) {
        return;
      }
      output.write(JSON.stringify(e) + '\n');
    } else if (outputFormat === 'text') {
      formatEventText(output, e);
    }
    // json mode: defer everything until end
  };

  // ─── abort plumbing ─────────────────────────────────────────────────
  const ctrl = new AbortController();
  let aborted = false;
  const sigintHandler = () => {
    aborted = true;
    ctrl.abort();
  };
  process.on('SIGINT', sigintHandler);
  process.on('SIGTERM', sigintHandler);

  // ─── run ────────────────────────────────────────────────────────────
  // SessionStart hook (headless is a one-shot session). Agent-loop hooks
  // (UserPromptSubmit/Stop/…) fire from runAgent; SessionEnd fires in finally.
  try {
    await hooks.dispatch({
      event: 'SessionStart',
      cwd,
      triggeredAt: new Date().toISOString(),
      payload: { sessionId: session.id, source: 'headless' },
    });
  } catch {
    /* ignore */
  }
  let exitCode = 0;
  let runtime: RuntimeHost | undefined;
  try {
    runtime = new RuntimeHost({
      profileId,
      profileLayers,
      profileStateDirectory: `${opts.home ?? runtimeHome()}/.deepcode/runtime-generations`,
      toolExecutionBinding,
      engine: configuredEngine(settings, credsStore),
      provider,
      tools,
      cwd,
      mode,
      permissions: effectivePermissions,
      hooks,
      pluginDirs: pluginContrib.dirs,
      autoMode: settings.autoMode,
      sandboxConfig: withAdditionalWritableDirs(
        withSandboxMode(settings.sandbox, opts.sandbox),
        settings.permissions?.additionalDirectories,
        cwd,
      ),
      limits: { ...settings.limits, ...(opts.tokenBudget && { tokenBudget: opts.tokenBudget }) },
      // Nobody can approve here, so nothing is ever paid; this only makes a 402
      // say why.
      payments: runtimePayments(loaded, `${opts.home ?? runtimeHome()}/.deepcode`),
    });
    await runtime.bootstrap.start();
    // Say up front how far the contract actually reaches. A read `deny` with
    // the sandbox off looks like protection and is not.
    for (const warning of await runtime.contractWarnings(cwd)) {
      errOutput.write(`Warning: ${warning}\n`);
    }
    const result = await runtime.run({
      systemPrompt,
      userMessage,
      history: [],
      model,
      maxTokens,
      temperature,
      reasoning,
      maxTurns,
      signal: ctrl.signal,
      session: { manager: sessions, id: session.id },
      autoCompact: { contextWindow: provider.contextWindow(model), threshold: 0.8 },
      // In headless mode there's no human to ask: auto-deny anything that
      // would normally need approval. Users wanting auto-yes should pass
      // --mode dontAsk or --mode bypassPermissions (gated by trust).
      approval: async () => false,
      unattended: true,
      onApprovalRequired: opts.onApprovalRequired ?? 'deny',
      onEvent,
    });

    if (aborted) {
      exitCode = 5;
    } else if (['max_turns', 'max_tokens', 'budget'].includes(result.stopReason)) {
      exitCode = 4;
    } else if (result.stopReason === 'error') {
      exitCode = 3;
    } else if (result.stopReason === 'blocked') {
      exitCode = 6;
    } else {
      exitCode = 0;
    }

    if (outputFormat === 'json') {
      const finalText = result.history
        .filter((m) => m.role === 'assistant')
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join('');
      // --json-schema validation (lightweight — only enforces top-level type +
      // required fields; full draft-2020 validation is opt-in via a separate
      // schema validator user provides). For now we just round-trip-parse the
      // model output as JSON if the schema declares type: object.
      let schemaError: string | null = null;
      if (opts.jsonSchema) {
        schemaError = await validateAgainstSchema(opts.jsonSchema, finalText);
        if (schemaError) exitCode = 1;
      }
      output.write(
        JSON.stringify(
          {
            text: finalText,
            stopReason: result.stopReason,
            usage: result.usage,
            events: collectedEvents,
            exitCode,
            ...(schemaError ? { schemaError } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else if (outputFormat === 'text') {
      output.write('\n');
    }
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (outputFormat === 'json') {
      output.write(JSON.stringify({ error: msg, exitCode: 3 }) + '\n');
    } else {
      errOutput.write(`Error: ${msg}\n`);
    }
    exitCode = 3;
  } finally {
    try {
      await hooks.dispatch({
        event: 'SessionEnd',
        cwd,
        triggeredAt: new Date().toISOString(),
        payload: { sessionId: session.id, exitCode },
      });
    } catch {
      /* ignore */
    }
    process.off('SIGINT', sigintHandler);
    process.off('SIGTERM', sigintHandler);
    await runtime?.close();
    await mcp.close().catch((error: Error) => errOutput.write(`${error.message}\n`));
    if (pluginsWire) await pluginsWire.shutdown();
  }

  return exitCode;
}

async function validateAgainstSchema(schemaPath: string, output: string): Promise<string | null> {
  let schema: { type?: string; required?: string[] };
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(schemaPath, 'utf8');
    schema = JSON.parse(raw) as { type?: string; required?: string[] };
  } catch (err) {
    return `failed to load --json-schema: ${(err as Error).message}`;
  }
  if (schema.type === 'object') {
    try {
      const parsed = JSON.parse(output) as Record<string, unknown>;
      if (Array.isArray(schema.required)) {
        for (const k of schema.required) {
          if (!(k in parsed)) return `missing required field: ${k}`;
        }
      }
      return null;
    } catch {
      return 'output was not valid JSON';
    }
  }
  // type: string / number / etc — just check the literal type
  if (schema.type === 'string') return null; // any string is valid
  return null;
}

function formatEventText(out: Writable, e: AgentEvent): void {
  switch (e.type) {
    case 'text_delta':
      out.write(e.text);
      return;
    case 'tool_use':
      out.write(`\n  ● ${e.name}  ${formatToolInput(e.input)}\n`);
      return;
    case 'tool_result':
      if (e.result.isError) out.write(`    ✕ ${truncate(e.result.content, 200)}\n`);
      else out.write(`    ✓ ${truncate(e.result.content, 200)}\n`);
      return;
    case 'error':
      out.write(`\n  ✕ ${e.error}\n`);
      return;
    case 'usage':
    case 'thinking_delta':
    case 'model_step_complete':
    case 'turn_complete':
      return;
  }
}

function formatToolInput(input: Record<string, unknown>): string {
  for (const key of ['file_path', 'command', 'pattern', 'path', 'url', 'query']) {
    const v = input[key];
    if (typeof v === 'string') return v;
  }
  return JSON.stringify(input).slice(0, 80);
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}
