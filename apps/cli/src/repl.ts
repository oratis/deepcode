import { homedir as runtimeHome } from 'node:os';
import { loadProfileLayers, type RuntimeProfileId } from '@deepcode/core/runtime';
import { ToolExecutionBinding, createPluginCapabilityBridge } from '@deepcode/core';
import { configuredEngine } from '@deepcode/app-server';
// CLI REPL — readline-based interactive loop.
// Spec: docs/DEVELOPMENT_PLAN.md §5

import {
  CredentialsStore,
  ConfiguredProvider,
  resolveProviderConnection,
  defaultModel,
  type Provider,
  HookDispatcher,
  HookTrustStore,
  RuntimeHost,
  SessionManager,
  ShellRegistry,
  TaskManager,
  ToolRegistry,
  type CreateTaskSpec,
  type ProviderUsage,
  type TaskRunHandle,
  type TurnLimits,
  applyStyle,
  buildSkillsDescriptionBlock,
  expandMcpResourceRefs,
  getMcpPrompt,
  McpConnections,
  MessageInbox,
  resolveMcpPromptInvocation,
  selectMcpServers,
  runtimePayments,
  type McpElicitHandler,
  expandCommandBody,
  findCustomCommand,
  findStyle,
  loadMemory,
  rememberFact,
  loadOutputStyles,
  loadSettings,
  gateUntrustedSettings,
  loadSkills,
  loadSlashCommands,
  makeSkillTool,
  settingsPaths,
  wirePlugins,
  withAdditionalWritableDirs,
  withSandboxMode,
  type SandboxMode,
  collectPluginContributions,
  type Effort,
  type Mode,
  type AgentEvent,
  type SessionMeta,
  type StoredMessage,
  type WireResult,
} from '@deepcode/core';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { approvalPrompt } from './approval.js';
import { CommandRegistry, type SessionContext } from './commands.js';
import { SessionMcp } from './session-mcp.js';
import { captureVoice } from './voice-capture.js';
import { resolveEffort } from './parse-args.js';
import { TrustStore } from './trust.js';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';
import {
  ThinkingStream,
  colorEnabled,
  makePalette,
  renderApprovalPreview,
  renderToolCall,
  renderToolResult,
  type Palette,
} from './render.js';

export interface ReplOpts {
  input: Readable;
  output: Writable;
  cwd: string;
  /** Override $HOME for tests. */
  home?: string;
  profileId?: RuntimeProfileId;
  /** Initial mode (overrides settings). */
  mode?: string;
  /** Initial model (overrides settings). */
  model?: string;
  /** Initial effort (overrides settings). */
  effort?: Effort;
  // M3c CLI flag wiring
  /** Replace the default system prompt entirely. */
  systemPromptOverride?: string;
  /** Append text to the system prompt. */
  appendSystemPrompt?: string;
  /** Path to a file whose contents are appended to system prompt. */
  appendSystemPromptFile?: string;
  /** Whitelist of tool names — only these are loaded. */
  allowedTools?: string[];
  /** Blacklist of tool names — these are removed. */
  disallowedTools?: string[];
  /** Cap on agent loop turns. */
  maxTurns?: number;
  tokenBudget?: number;
  // Session resume (--resume / --continue / --fork-session)
  /** `--resume` with no id → pick a session interactively. */
  resume?: boolean;
  /** `--resume <id>` → resume this specific session (append to it). */
  resumeId?: string;
  /** `--continue` → resume the most recently updated session in this cwd. */
  continueSession?: boolean;
  /** `--fork-session` → resume into a NEW session, leaving the source intact. */
  forkSession?: boolean;
  /** `--bare` → suppress the startup banner (scripting / minimal output). */
  bare?: boolean;
  /** `--no-plugins` → skip discovering + wiring installed plugins. */
  noPlugins?: boolean;
  /** `--settings <file>` → a settings file that wins over discovered layers. */
  settingsPath?: string;
  /** `--no-color` → force plain output even on a TTY (NO_COLOR is honoured too). */
  noColor?: boolean;
  /** `--no-thinking` → don't stream the model's reasoning. */
  hideThinking?: boolean;
  /** `--sandbox <mode>` → overrides settings.sandbox.mode for this run. */
  sandbox?: SandboxMode;
}

const DEFAULT_SYSTEM_PROMPT = `You are DeepCode, an AI coding assistant powered by DeepSeek. Help the user with their codebase using the available tools (Read, Write, Edit, Bash, Grep, Glob). Be concise and accurate. When you modify files, briefly explain what you changed and why.`;

export interface SessionResolution {
  session: SessionMeta;
  /** Prior messages to seed into the agent's context (empty for a fresh session). */
  seededHistory: StoredMessage[];
  /** One-line status to print (resumed / forked / fell back to fresh). */
  notice?: string;
}

/**
 * Decide which session a REPL launch should use:
 *   - `resumeId`        → resume that exact session (append to it)
 *   - `continueSession` → resume the most-recently-updated session in `cwd`
 *   - `forkSession`     → resume into a NEW session seeded with a copy of the
 *                         source history, leaving the original untouched
 *   - otherwise         → a fresh session
 * Pure over a `SessionManager`, so it's unit-testable without a live REPL.
 */
export async function resolveSession(
  sessions: SessionManager,
  cwd: string,
  model: string,
  opts: { resumeId?: string; continueSession?: boolean; forkSession?: boolean },
): Promise<SessionResolution> {
  let sourceId = opts.resumeId;

  if (!sourceId && opts.continueSession) {
    // Most recent session in THIS directory (list() is updatedAt-desc).
    const inCwd = (await sessions.list()).filter((m) => m.cwd === cwd);
    if (inCwd.length === 0) {
      return {
        session: await sessions.create(cwd, { model }),
        seededHistory: [],
        notice: 'No previous session in this directory — starting a new one.',
      };
    }
    sourceId = inCwd[0]!.id;
  }

  if (sourceId) {
    const loaded = await sessions.load(sourceId);
    if (!loaded) {
      return {
        session: await sessions.create(cwd, { model }),
        seededHistory: [],
        notice: `Session ${sourceId} not found — starting a new one.`,
      };
    }
    const n = loaded.messages.length;
    const plural = n === 1 ? '' : 's';
    if (opts.forkSession) {
      await sessions.assertForkable(sourceId);
      const forked = await sessions.create(cwd, {
        model: loaded.meta.model ?? model,
        title: loaded.meta.title,
      });
      for (const m of loaded.messages) await sessions.append(forked.id, m);
      return {
        session: forked,
        seededHistory: loaded.messages,
        notice: `⎇ Forked ${sourceId} → ${forked.id} (${n} message${plural} copied).`,
      };
    }
    return {
      session: loaded.meta,
      seededHistory: loaded.messages,
      notice: `↻ Resumed ${sourceId} (${n} message${plural}).`,
    };
  }

  return { session: await sessions.create(cwd, { model }), seededHistory: [] };
}

/**
 * Interactive `--resume` with no id: list recent sessions and read a choice.
 * Returns the chosen session id, or undefined to start fresh.
 */
async function pickSessionId(
  sessions: SessionManager,
  input: Readable,
  output: Writable,
): Promise<string | undefined> {
  const list = (await sessions.list()).slice(0, 20);
  if (list.length === 0) {
    output.write('  No sessions to resume — starting a new one.\n');
    return undefined;
  }
  output.write('\n  Resume which session?\n');
  list.forEach((m, i) => {
    const when = m.updatedAt.slice(0, 16).replace('T', ' ');
    const label = m.title?.trim() ? m.title.trim() : m.id;
    output.write(`    ${String(i + 1).padStart(2)}. ${label}  ·  ${when}\n`);
  });
  const picker = createInterface({ input, output, terminal: false });
  const answer = (await picker.question('  Number (blank = new session): ')).trim();
  picker.close();
  const n = Number(answer);
  if (!Number.isInteger(n) || n < 1 || n > list.length) {
    if (answer) output.write('  No match — starting a new one.\n');
    return undefined;
  }
  return list[n - 1]!.id;
}

/**
 * Run the interactive REPL.
 *
 * The persistent-shell registry is owned here, one per REPL session, so a shell
 * the agent opens in one turn is still there in the next — which is the whole
 * point of a shell that keeps its working directory. The wrapper closes every
 * one of them on the way out, including when the session throws: these are real
 * OS processes in their own process group, so they do not die with the CLI and
 * "the loop will remember" is not a guarantee.
 *
 * @param opts REPL configuration.
 * @returns Process exit code.
 */
export async function startRepl(opts: ReplOpts): Promise<number> {
  const owned: SessionWork = { shells: new ShellRegistry() };
  try {
    return await runReplSession(opts, owned);
  } finally {
    // Already done, unless the session threw. Its error is the one to report.
    await owned.tasks?.stopAll().catch(() => undefined);
    await Promise.all([owned.shells.closeAll(), owned.mcp?.close()]);
  }
}

/** What goes on between turns, and ends with the session. */
interface SessionWork {
  shells: ShellRegistry;
  tasks?: TaskManager;
  mcp?: SessionMcp;
}

async function runReplSession(opts: ReplOpts, owned: SessionWork): Promise<number> {
  const { shells } = owned;
  const { output, cwd } = opts;

  // Load config + creds. Trust-gate first: in an untrusted directory, project
  // /local hooks·mcpServers·apiKeyHelper·statusLine are stripped (the user-global
  // layer is always trusted) so a freshly-cloned repo can't run code on launch.
  const loaded = await loadSettings({ cwd, home: opts.home, settingsPath: opts.settingsPath });
  const trustStore = new TrustStore({ home: opts.home });
  const trustStatus = await trustStore.statusFor(cwd);
  const profileId = opts.profileId ?? 'interactive';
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
    output.write(
      `  ⚠ Untrusted directory — ignoring project ${gated.join(', ')} (can execute code).\n` +
        `    Run \`deepcode trust\` here to enable them.\n`,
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
    output.write(
      `  ⚠ ${pendingHooks.length} project command hook(s) disabled; review with \`deepcode hooks list\`.\n`,
    );
  }
  const credsStore = new CredentialsStore({ home: opts.home });
  const model = opts.model ?? defaultModel(settings);
  let connection;
  try {
    connection = await resolveProviderConnection({ settings, store: credsStore }, model);
  } catch (error) {
    output.write(`${(error as Error).message}\n`);
    return 1;
  }
  const creds = { apiKey: connection.apiKey, baseURL: connection.baseURL };

  const mode = (opts.mode ?? settings.permissions?.defaultMode ?? 'default') as Mode;
  // Precedence: --effort flag → DEEPCODE_EFFORT_LEVEL env → settings.effortLevel → default.
  // Spec: docs/DEVELOPMENT_PLAN.md §3.13c. (/effort runtime switch and skill
  // frontmatter override happen later in the loop, not at construction time.)
  const effort = resolveEffort({
    cliFlag: opts.effort,
    envVar: process.env.DEEPCODE_EFFORT_LEVEL,
    settingsLevel: settings.effortLevel,
  });

  const sessions = new SessionManager({
    root: opts.home ? `${opts.home}/.deepcode/sessions` : undefined,
  });
  // Resolve which session to use: resume an explicit id, continue the most
  // recent in this cwd, fork either into a new session, or start fresh.
  let resumeId = opts.resumeId;
  if (opts.resume && !resumeId && !opts.continueSession) {
    resumeId = await pickSessionId(sessions, opts.input, output);
  }
  const resolved = await resolveSession(sessions, cwd, model, {
    resumeId,
    continueSession: opts.continueSession,
    forkSession: opts.forkSession,
  });
  const session = resolved.session;
  if (resolved.notice) output.write(`  ${resolved.notice}\n`);

  const provider = new ConfiguredProvider({ settings, store: credsStore });
  // M3c: --allowedTools / --disallowedTools filtering BEFORE registry construction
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
  const commands = new CommandRegistry();
  // Trusted+enabled plugins contribute skills / sub-agents / commands (their
  // dirs) + MCP servers. Hooks are merged separately by wirePlugins.
  // `--no-plugins` skips discovery entirely (faster start / bypass a bad plugin).
  const emptyContrib: Awaited<ReturnType<typeof collectPluginContributions>> = {
    dirs: [],
    mcpServers: {},
  };
  const pluginContrib = opts.noPlugins
    ? emptyContrib
    : await collectPluginContributions({
        home: opts.home,
        disabled: settings.disabledPlugins,
      });
  // Custom prompt-template commands from plugin + user + project commands dirs.
  const customCommands = await loadSlashCommands({
    cwd,
    home: opts.home,
    pluginDirs: pluginContrib.dirs,
  });

  // M5: load memory, skills, output style — assemble final system prompt
  const memory = await loadMemory({
    cwd,
    home: opts.home,
    maxBytes: (settings.memoryLoadCapKB ?? 100) * 1024,
  });
  // Locate built-in skills dir (packaged with @deepcode/core)
  const builtinSkillsDir = await resolveBuiltinSkillsDir();
  const skills = await loadSkills({
    cwd,
    home: opts.home,
    builtinDir: builtinSkillsDir,
    pluginDirs: pluginContrib.dirs,
    overrides: settings.skillOverrides,
  });
  const styles = await loadOutputStyles({ cwd, home: opts.home });
  const activeStyle = findStyle(styles, settings.outputStyle ?? 'default');

  // Register Skill tool (M5)
  if (skills.length > 0) {
    tools.register(makeSkillTool(skills));
  }

  // Asks the user for what an MCP server wants to know, once there is a readline
  // interface (below). Until then nothing can be asked.
  const elicitHolder: { fn?: McpElicitHandler } = {};
  const elicit: McpElicitHandler = (req) =>
    elicitHolder.fn ? elicitHolder.fn(req) : Promise.resolve({ action: 'cancel' });
  const mcp = new SessionMcp(
    tools,
    // The user's settings win over a plugin with the same name.
    selectMcpServers(settings, pluginContrib.mcpServers),
    new McpConnections({ cwd, home: opts.home, elicit }),
  );
  owned.mcp = mcp;
  for (const problem of await mcp.refresh()) output.write(`  ⚠ ${problem}\n`);
  for (const line of mcp.summary()) output.write(`  ⊞ ${line}\n`);

  // Build the composite system prompt
  // M3c: honor --system-prompt (replaces default) + --append-system-prompt /
  // --append-system-prompt-file (appended after memory/skills/style).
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
      output.write(`⚠ Could not read --append-system-prompt-file: ${(err as Error).message}\n`);
    }
  }

  // Hook dispatcher (M3 + M3c-ext)
  const hooks = new HookDispatcher({
    hooks: settings.hooks,
    disableAllHooks: settings.disableAllHooks,
    allowedHttpHookUrls: settings.allowedHttpHookUrls,
  });

  // M5.2: wire installed plugins (discover + spawn + merge contributed hooks).
  // `--no-plugins` skips this entirely.
  const toolExecutionBinding = new ToolExecutionBinding();
  let pluginsWire: WireResult | null = null;
  if (!opts.noPlugins) {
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
        log: (s) => output.write(s + '\n'),
      });
    } catch (err) {
      output.write(`  ⊞ Plugins: wire-up failed — ${(err as Error).message}\n`);
    }
  }

  let history: StoredMessage[] = resolved.seededHistory;
  const limits: TurnLimits = {
    ...settings.limits,
    ...(opts.tokenBudget && { tokenBudget: opts.tokenBudget }),
  };
  const runtime = new RuntimeHost({
    profileId,
    profileLayers,
    profileStateDirectory: `${opts.home ?? runtimeHome()}/.deepcode/runtime-generations`,
    toolExecutionBinding,
    engine: configuredEngine(settings, credsStore),
    provider,
    tools,
    cwd,
    mode,
    permissions: settings.permissions,
    hooks,
    pluginDirs: pluginContrib.dirs,
    autoMode: settings.autoMode,
    sandboxConfig: withAdditionalWritableDirs(
      withSandboxMode(settings.sandbox, opts.sandbox),
      settings.permissions?.additionalDirectories,
      cwd,
    ),
    home: opts.home,
    limits,
    payments: runtimePayments(loaded, `${opts.home ?? runtimeHome()}/.deepcode`),
  });
  await runtime.bootstrap.start();
  // Surfaced at startup rather than on first refusal: a read `deny` running with
  // the sandbox off looks like protection and is not, and the user should learn
  // that before they rely on it.
  for (const warning of await runtime.contractWarnings(cwd)) {
    output.write(`Warning: ${warning}\n`);
  }
  const ctx: SessionContext = {
    cwd,
    model,
    mode,
    effort,
    settings,
    creds,
    credsStore,
    userSettingsPath: settingsPaths({ cwd, home: opts.home }).userPath,
    home: opts.home,
    sessionId: session.id,
    sessions,
    usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0 },
    mcp,
    wiredPlugins: pluginsWire?.plugins.map((p) => ({
      name: p.plugin.manifest.name,
      version: p.plugin.manifest.version,
      contributedHookEvents: p.contributedHookEvents,
    })),
    pluginWarnings: [
      ...(pluginsWire?.hashMismatches ?? []),
      ...(pluginsWire?.spawnFailures.map((n) => `${n}: failed to start`) ?? []),
    ],
    initFlow: () =>
      runInitFlow({
        cwd,
        output,
        rl: { question: (q) => rl.question(q, { signal: ctx.signal }) },
        provider,
        model: ctx.model,
        ...provider.parameters(ctx.model, ctx.effort as Effort),
        signal: ctx.signal,
      }),
    // M8: /voice records from the mic + transcribes via whisper.cpp, then the
    // loop pre-fills the next input line with the transcript (rl is created below).
    voiceCapture: () => captureVoice({ rl, output, settings, home: opts.home }),
    // M7: /rewind needs access to history + provider.
    provider,
    history,
  };

  // Session-scoped background-task manager (M3.15.3 / parity: /tasks, /background).
  // One manager for the whole session, so that slash commands and the agent see
  // all of its tasks. Those that the agent starts belong to its turn. This runner
  // is for `/background`: the prompt runs as a depth-1 sub-agent (clean context,
  // no nested tasks) with a token budget of its own, whatever turns come and go.
  // ctx.model/ctx.mode are read live so /model and /mode switches are honored.
  const tasks = new TaskManager(startTask, { maxRunning: limits.backgroundTasks });
  owned.tasks = tasks;
  function startTask(spec: CreateTaskSpec): TaskRunHandle {
    const ac = new AbortController();
    const done = runtime
      .run({
        systemPrompt,
        userMessage: spec.prompt,
        model: ctx.model,
        ...provider.parameters(ctx.model, ctx.effort as Effort),
        cwd: ctx.cwd,
        signal: ac.signal,
        modeOverride: ctx.mode as Mode,
        subAgentDepth: 1,
        systemReminders: false,
      })
      .then((r) => {
        addUsage(ctx.usage, r.usage);
        const text = assistantText(r.history);
        if (r.stopReason === 'end_turn' || r.stopReason === 'stop_sequence') return text;
        throw new Error(`it did not finish (${r.stopReason}).${text && `\n\n${text}`}`);
      });
    return { done, abort: () => ac.abort() };
  }
  ctx.tasks = tasks;
  ctx.shells = shells;

  // Colour resolves once: a --no-color flag, NO_COLOR/FORCE_COLOR, or whether
  // stdout is actually a terminal. Piped output stays plain.
  const palette = makePalette(
    !opts.noColor && colorEnabled(process.env, (output as { isTTY?: boolean }).isTTY === true),
  );

  if (!opts.bare) {
    output.write(
      `\n  ▎ DeepCode  ·  ${ctx.model}  ·  mode: ${ctx.mode}  ·  effort: ${ctx.effort}\n`,
    );
    output.write(`  Working in ${cwd}\n`);
    output.write(`  Type /help for commands, /exit to quit.\n\n`);
  }

  const rl = createInterface({ input: opts.input, output, terminal: true });
  // A turn and its background tasks may ask at the same time. A second question
  // would replace the first one, which then never gets an answer.
  let asking: Promise<unknown> = Promise.resolve();
  let openQuestion: string | undefined;
  const oneAtATime = <T>(ask: () => Promise<T>): Promise<T> => {
    const next = asking.then(ask);
    asking = next.catch(() => undefined);
    return next;
  };

  // Now that readline exists, let MCP servers elicit structured input from the
  // user: print the server's message, prompt for each requested field.
  elicitHolder.fn = (req) =>
    oneAtATime(async () => {
      output.write(`\n  ⊞ ${req.server} requests input: ${req.message}\n`);
      const props = (req.requestedSchema.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      const content: Record<string, string> = {};
      for (const [key, spec] of Object.entries(props)) {
        const label = spec.description ? `${key} (${spec.description})` : key;
        const ans = (await rl.question(`     ${label}: `)).trim();
        if (ans) content[key] = ans;
      }
      return Object.keys(content).length > 0 ? { action: 'accept', content } : { action: 'cancel' };
    });

  let ctrlCCount = 0;
  let activeTurn: AbortController | undefined;
  rl.on('close', () => activeTurn?.abort());
  rl.on('SIGINT', () => {
    if (activeTurn && !activeTurn.signal.aborted) {
      activeTurn.abort();
      output.write('\nCancelling the current turn…\n');
      return;
    }
    ctrlCCount++;
    if (ctrlCCount >= 2) {
      output.write('\nGoodbye.\n');
      rl.close();
      return;
    }
    output.write('\n(Press Ctrl+C again to exit.)\n');
    setTimeout(() => {
      ctrlCCount = 0;
    }, 2000);
  });

  // Session-lifecycle hooks (the agent loop fires the per-turn ones).
  const fireLifecycle = async (
    event: 'SessionStart' | 'SessionEnd' | 'Notification',
    payload: Record<string, unknown> = {},
  ): Promise<void> => {
    try {
      await hooks.dispatch({
        event,
        cwd: ctx.cwd,
        triggeredAt: new Date().toISOString(),
        payload,
      });
    } catch {
      /* hook failure must not break the REPL */
    }
  };
  await fireLifecycle('SessionStart', { sessionId: session.id, source: 'cli' });

  // Text to inject into the next prompt's input buffer (e.g. a /voice transcript
  // the user can edit before submitting). Written right after the prompt renders.
  let pendingPrefill: string | undefined;

  // What is typed while a turn runs. readline hands it over here when no question
  // is waiting for it. A message goes into the turn; a command waits for its end.
  const inbox = new MessageInbox();
  /** Messages given to a turn that has not read them. */
  const unread = new Map<string, string>();
  /** Typed during a turn, for after it. */
  let upNext: string[] = [];
  let takesInput = false;
  let typed = 0;
  rl.on('line', (line) => {
    const text = line.trim();
    // An answer to a question that isn't there is not something to say.
    if (!rl.terminal || !takesInput || !text || /^(y|yes|n|no|a|always|\d)$/i.test(text)) return;
    const id = String(++typed);
    const later = /^[/#]/.test(text) || !inbox.put({ id, text: line });
    if (later) upNext.push(line);
    else unread.set(id, line);
    output.write(`  ${palette.dim(later ? '↳ after this turn' : '↳ read after this step')}\n`);
  });

  while (true) {
    let userInput: string;
    try {
      const next = upNext.shift();
      if (next !== undefined) output.write(`› ${next}\n`);
      const question = next ?? rl.question('› ');
      if (next === undefined && pendingPrefill !== undefined) {
        rl.write(pendingPrefill);
        pendingPrefill = undefined;
      }
      userInput = await question;
    } catch {
      break;
    }
    ctrlCCount = 0;

    if (!userInput.trim()) continue;

    // `#<text>` — remember a fact to project memory (no agent turn).
    if (userInput.trim().startsWith('#')) {
      const fact = userInput.trim().slice(1).trim();
      if (fact) {
        try {
          const path = await rememberFact(ctx.cwd, fact, opts.home);
          output.write(`  ✓ Remembered to ${path}\n\n`);
        } catch (e) {
          output.write(`  ⚠ Could not save memory: ${(e as Error).message}\n\n`);
        }
      }
      continue;
    }

    // Slash command?
    const match = commands.match(userInput);
    if (match) {
      // Refresh ctx.history snapshot before running — /rewind reads it.
      ctx.history = history;
      activeTurn = new AbortController();
      ctx.signal = activeTurn.signal;
      const lines = await Promise.resolve()
        .then(() => match.cmd.run(match.args, ctx))
        .catch((error: Error) => [`Command stopped: ${error.message}`])
        .finally(() => {
          activeTurn = undefined;
          ctx.signal = undefined;
        });
      for (const line of lines) output.write(line + '\n');
      output.write('\n');
      if (ctx.clearHistory) {
        history = [];
        ctx.contextTokens = 0;
        ctx.clearHistory = false;
      }
      if (ctx.newHistory) {
        history = ctx.newHistory;
        ctx.newHistory = undefined;
      }
      if (ctx.prefillInput) {
        pendingPrefill = ctx.prefillInput;
        ctx.prefillInput = undefined;
      }
      if (ctx.exitRequested) break;
      continue;
    }

    // A server that was lost is connected again, and one that has other tools now
    // offers those.
    const connecting = new AbortController();
    activeTurn = connecting;
    try {
      for (const problem of await mcp.refresh(connecting.signal)) output.write(`  ⚠ ${problem}\n`);
    } catch (error) {
      if (connecting.signal.aborted) continue;
      output.write(`  ⚠ ${(error as Error).message}\n`);
    } finally {
      activeTurn = undefined;
    }

    // MCP prompt command (`/mcp__<server>__<prompt> [args]`)? Fetch the rendered
    // prompt from the server and submit it as the user prompt.
    if (userInput.trim().startsWith('/mcp__') && mcp.handles.length > 0) {
      const inv = resolveMcpPromptInvocation(userInput, mcp.handles);
      if (inv) {
        try {
          userInput = await getMcpPrompt(inv.handle, inv.prompt, inv.args);
          output.write(`  ▸ /mcp__${inv.handle.serverName}__${inv.prompt} (MCP prompt)\n\n`);
        } catch (err) {
          output.write(`  ⚠ MCP prompt failed: ${(err as Error).message}\n`);
          continue;
        }
      }
    }

    // Custom prompt-template command (.deepcode/commands/<name>.md)? Expand its
    // body with the args and submit it to the agent as the user prompt.
    if (userInput.trim().startsWith('/')) {
      const parts = userInput.trim().split(/\s+/);
      const custom = findCustomCommand(customCommands, parts[0]!);
      if (custom) {
        userInput = expandCommandBody(custom.body, parts.slice(1));
        output.write(`  ▸ ${custom.name} (${custom.source} command)\n\n`);
      }
    }

    // Expand `@server:scheme://path` MCP resource references — read each resource
    // and append its content as a tagged block the model can use.
    const withResources = async (message: string): Promise<string> => {
      if (mcp.handles.length === 0) return message;
      const { text, resolved, errors } = await expandMcpResourceRefs(message, mcp.handles);
      for (const r of resolved) output.write(`  ⊞ resource @${r.server}:${r.uri}\n`);
      for (const e of errors) {
        output.write(`  ⚠ resource @${e.ref.server}:${e.ref.uri} — ${e.error}\n`);
      }
      return text;
    };
    userInput = await withResources(userInput);

    // One reasoning stream per turn: it owns the "am I mid-line inside the
    // thinking gutter" state, which must not leak across turns.
    const thinking = opts.hideThinking ? null : new ThinkingStream(palette);

    // Otherwise: send to agent (with mode/permission/hooks gating from M3b)
    const turnController = new AbortController();
    activeTurn = turnController;
    takesInput = true;
    const result = await runtime
      .run({
        signal: turnController.signal,
        systemPrompt,
        userMessage: userInput,
        history,
        inbox: {
          arrival: (signal) => inbox.arrival(signal),
          close: () => inbox.close(),
          take: () =>
            Promise.all(
              inbox.take().map(async (message) => ({
                ...message,
                prompt: await withResources(message.text).catch(() => message.text),
              })),
            ),
        },
        model: ctx.model,
        ...provider.parameters(ctx.model, ctx.effort as Effort),
        maxTurns: opts.maxTurns,
        cwd: ctx.cwd,
        // ctx.sessionId (not the launch `session.id`) so a live `/resume <id>`
        // switch redirects new messages to the resumed session.
        session: { manager: sessions, id: ctx.sessionId },
        modeOverride: ctx.mode as Mode,
        autoCompact: { contextWindow: provider.contextWindow(ctx.model), threshold: 0.8 },
        // Session-scoped manager: the agent's TaskCreate calls land here too, so
        // background tasks persist across turns and show up in /tasks.
        taskManager: tasks,
        // Session-scoped too, for the same reason: a shell opened this turn has to
        // still be there next turn or it is just a slower Bash. Deliberately NOT
        // given to the background-task runner below — two agents interleaving
        // commands in one shell would each be wrong about its state.
        shells,
        approval: (tool, input, verdict) =>
          oneAtATime(async () => {
            const { signal } = turnController;
            if (signal.aborted) return false;
            const ask = approvalPrompt({
              output,
              palette,
              cwd: ctx.cwd,
              question: async (text) => {
                openQuestion = text;
                try {
                  return await rl.question(text, { signal });
                } finally {
                  openQuestion = undefined;
                }
              },
            });
            try {
              return await ask(tool, input, verdict);
            } catch (error) {
              if (signal.aborted) return false;
              throw error;
            }
          }),
        askUser: (req) =>
          oneAtATime(async () => {
            output.write(`\n  ❓ ${req.question}\n`);
            const opts = req.options ?? [];
            opts.forEach((o, i) => {
              output.write(
                `     ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}\n`,
              );
            });
            if (opts.length === 0) {
              return (await rl.question('     Answer: ', { signal: turnController.signal })).trim();
            }
            const reply = (
              await rl.question(`     Pick 1-${opts.length} (or type free text): `, {
                signal: turnController.signal,
              })
            ).trim();
            const n = Number(reply);
            if (Number.isInteger(n) && n >= 1 && n <= opts.length) {
              return opts[n - 1]!.label;
            }
            return `Other: ${reply}`;
          }),
        onEvent: (e: AgentEvent) => {
          // A summary or a sub-agent has a context of its own.
          if (e.type === 'usage' && !e.aside) ctx.contextTokens = e.inputTokens + e.outputTokens;
          formatEvent(output, e, palette, thinking);
          if (e.type === 'user_message') unread.delete(e.id);
          // What a task asked may be far up by now, and all waits for the answer.
          if (e.type === 'waiting' && openQuestion) output.write(openQuestion);
        },
      })
      .catch((error: Error) => {
        output.write(`  Run could not start: ${error.message}\n`);
        return null;
      })
      .finally(() => {
        activeTurn = undefined;
        takesInput = false;
      });
    if (thinking) output.write(thinking.close());
    // What the turn did not get to read: the next message, or after a turn that
    // did not work out one to look at again.
    const notSent = [...unread.values(), ...upNext];
    inbox.take();
    unread.clear();
    upNext = [];
    if (result?.stopReason === 'end_turn') upNext = notSent;
    else {
      if (notSent.length > 0) pendingPrefill = notSent.join(' ');
    }
    if (!result) continue;
    history = result.history;
    ctx.costModel =
      ctx.costModel === undefined ? ctx.model : ctx.costModel === ctx.model ? ctx.model : null;
    addUsage(ctx.usage, result.usage);
    // M3c-rest: honor ExitPlanMode tool signal — flip plan → default
    if (result.modeSignal?.exitPlanMode && ctx.mode === 'plan') {
      ctx.mode = 'default';
      output.write('\n  ▶ Exited plan mode (agent will now execute).\n');
    }
    // Honor EnterPlanMode tool signal — flip into plan mode (writes blocked).
    if (result.modeSignal?.enterPlanMode && ctx.mode !== 'plan') {
      ctx.mode = 'plan';
      output.write('\n  ◐ Entered plan mode (write tools blocked until you exit).\n');
    }
    output.write('\n');
    if (
      result.stopReason === 'max_tokens' ||
      result.stopReason === 'max_turns' ||
      result.stopReason === 'blocked'
    ) {
      output.write(`  Run stopped: ${result.stopReason}. Continue when ready.\n`);
    }
    if (result.stopReason === 'budget') {
      output.write('  Run stopped: this turn used up its token budget. Send a message to go on.\n');
    }
    if (result.stopReason === 'error') {
      output.write('  ✕ Error during agent loop. Try again or /status to inspect.\n\n');
    }
    // Notification hook — the turn finished and control returns to the user.
    await fireLifecycle('Notification', {
      message: 'DeepCode finished responding — awaiting your input.',
      stopReason: result.stopReason,
    });
  }

  const running = tasks.list().filter(({ status }) => status === 'running').length;
  if (running > 0) output.write(`  Stopping ${running} background task(s)…\n`);
  await tasks.stopAll().catch((error: Error) => output.write(`  ⚠ ${error.message}\n`));
  await fireLifecycle('SessionEnd', { sessionId: session.id });
  rl.close();
  await mcp.close().catch((error: Error) => output.write(`  ⚠ ${error.message}\n`));
  // Shut down plugin subprocesses
  await runtime.close();
  if (pluginsWire) await pluginsWire.shutdown();
  return 0;
}

/**
 * Renders one agent event. Reasoning is a dim side channel that has to be
 * closed before anything else prints, so this needs the per-turn
 * `ThinkingStream` rather than being a pure function of the event.
 */
function formatEvent(
  out: Writable,
  e: AgentEvent,
  palette: Palette,
  thinking: ThinkingStream | null,
): void {
  const closeThinking = (): void => {
    if (thinking) out.write(thinking.close());
  };

  switch (e.type) {
    case 'text_delta':
      closeThinking();
      out.write(e.text);
      return;
    case 'thinking_delta':
      if (thinking) out.write(thinking.delta(e.text));
      return;
    case 'tool_use':
      closeThinking();
      out.write(renderToolCall(e.name, e.input, palette));
      // Show the change itself, not just "Edit src/a.ts" — in acceptEdits mode
      // there is no approval prompt, so this is the only place the user sees it.
      if (e.name === 'Edit' || e.name === 'Write') {
        out.write(renderApprovalPreview(e.name, e.input, palette));
      }
      return;
    case 'tool_result':
      closeThinking();
      out.write(renderToolResult(e.result.content, e.result.isError === true, palette));
      return;
    case 'user_message':
      closeThinking();
      out.write(`\n  ${palette.dim('↳ read:')} ${e.text}\n\n`);
      return;
    case 'waiting':
      closeThinking();
      out.write(`\n  ${palette.dim(`Waiting for ${e.tasks} background task(s)…`)}\n`);
      return;
    case 'usage':
    case 'model_step_complete':
      return;
    case 'error':
      closeThinking();
      out.write(`\n  ${palette.red('✕')} ${e.error}\n`);
      return;
    case 'turn_complete':
      return;
  }
}

function addUsage(total: ProviderUsage, more: ProviderUsage): void {
  total.inputTokens += more.inputTokens;
  total.outputTokens += more.outputTokens;
  total.reasoningTokens += more.reasoningTokens;
  total.cacheReadTokens += more.cacheReadTokens;
}

/** Flatten an agent run's assistant text — the result of a background task. */
function assistantText(history: StoredMessage[]): string {
  return history
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.content)
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/**
 * Multi-phase /init flow — scans the project, asks the LLM to draft an
 * AGENTS.md, shows the draft, and asks the user to approve. Returns the
 * path written, or null if the user said no.
 */
async function runInitFlow(args: {
  cwd: string;
  output: Writable;
  rl: { question: (q: string) => Promise<string> };
  provider: Provider;
  model: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { cwd, output, rl, provider, model, maxTokens, temperature } = args;
  const path = await import('node:path');
  const fsp = await import('node:fs/promises');
  const target = path.join(cwd, 'AGENTS.md');

  // Phase 1: scan
  output.write('  ▎ /init — Phase 1/3: scanning project...\n');
  const summary = await buildProjectSummary(cwd);

  // Phase 2: propose
  output.write('  ▎ /init — Phase 2/3: asking model to draft AGENTS.md...\n');
  const draft = await draftAgentsMd(provider, model, summary, maxTokens, temperature, args.signal);
  args.signal?.throwIfAborted();

  // Phase 3: approve
  output.write('\n  ▎ Proposed AGENTS.md:\n');
  output.write('  ┌─────────────────────────────────────────\n');
  for (const line of draft.split('\n').slice(0, 40)) {
    output.write(`  │ ${line}\n`);
  }
  if (draft.split('\n').length > 40) output.write('  │ ... (truncated)\n');
  output.write('  └─────────────────────────────────────────\n');

  let exists = false;
  try {
    await fsp.access(target);
    exists = true;
  } catch {
    /* none */
  }
  const verb = exists ? 'Overwrite' : 'Write';
  const ans = (await rl.question(`     ${verb} ${target}? [y]es / [n]o: `)).trim().toLowerCase();
  if (ans !== 'y' && ans !== 'yes') return null;
  args.signal?.throwIfAborted();
  await fsp.writeFile(target, draft, 'utf8');
  return target;
}

async function buildProjectSummary(cwd: string): Promise<string> {
  const path = await import('node:path');
  const fsp = await import('node:fs/promises');
  const parts: string[] = [];
  // Top-level listing
  try {
    const entries = await fsp.readdir(cwd, { withFileTypes: true });
    parts.push('Top-level entries:');
    for (const e of entries.slice(0, 40)) {
      parts.push(`  ${e.isDirectory() ? 'd' : '-'} ${e.name}`);
    }
  } catch {
    /* ignore */
  }
  // Pick up to 3 well-known files
  for (const f of ['package.json', 'README.md', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
    try {
      const raw = await fsp.readFile(path.join(cwd, f), 'utf8');
      parts.push(`\n=== ${f} (first 30 lines) ===`);
      parts.push(raw.split('\n').slice(0, 30).join('\n'));
    } catch {
      /* not present */
    }
  }
  return parts.join('\n');
}

async function draftAgentsMd(
  provider: Provider,
  model: string,
  summary: string,
  maxTokens?: number,
  temperature?: number,
  signal?: AbortSignal,
): Promise<string> {
  const sys = `You are drafting an AGENTS.md (the per-project agent-instructions file). Output ONLY the Markdown — no preface, no fences. Sections to include:

1. Project name and one-line description
2. Tech stack
3. How to install / build / test
4. Code style conventions (if discernible)
5. Where the entry points / important files live
6. Any "do/don't" notes specific to this project

Keep it under 80 lines.`;
  const r = await provider.runTurn({
    signal,
    model,
    systemPrompt: sys,
    tools: [],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: `Project scan:\n${summary}` }],
      },
    ],
    maxTokens: maxTokens ?? 2048,
    temperature: temperature ?? 0.3,
  });
  const text = r.content
    .filter((c) => c.type === 'text')
    .map((c) => (c as { text: string }).text)
    .join('');
  return text.trim() || '# AGENTS.md\n\n(The model returned an empty draft.)\n';
}

/**
 * Build the capability bridge passed to plugin subprocesses (M5.2).
 *
 * Each capability invokes the host's existing tool implementation — which
 * means plugin calls flow through the SAME read/write/exec gates as the
 * agent. (mode + permissions + sandbox come from the ToolContext we pass in.)
 *
 * NOTE: this bridge does NOT carry mode/permissions yet — that's M5.2-ext.
 * Today the plugin's `bash` calls are unsandboxed because we don't have a
 * sandboxConfig in ctx here. Callers wanting hardening should set
 * settings.sandbox.enabled and pass sandboxConfig in a later iteration.
 */

/**
 * Find the bundled built-in skills directory.
 * In dev: <repo>/packages/core/skills/.
 * In published package: packaged inside @deepcode/core/skills/.
 * Returns undefined if not found.
 */
