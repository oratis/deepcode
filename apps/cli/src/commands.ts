// CLI slash commands — pure functions over a session context.
// Spec: docs/DEVELOPMENT_PLAN.md §3.6 (30+ commands; M2 ships a core subset)

import type {
  ContentBlock,
  CredentialsStore,
  DeepCodeSettings,
  Provider,
  SessionManager,
  SessionMeta,
  Snapshot,
  StoredMessage,
  ShellRegistry,
  TaskManager,
  VoiceStatus,
} from '@deepcode/core';
import {
  describeSandboxMode,
  validModelId,
  ModelCatalog,
  resolveSandboxMode,
  estimateCost,
  redact,
  writeSettings,
  VERSION,
  type Credentials,
  type Effort,
} from '@deepcode/core';
import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { SessionMcp } from './session-mcp.js';

const execFileAsync = promisify(execFile);

/** Environment for spawning git: strips inherited GIT_* (e.g. a GIT_DIR leaked
 *  from a parent git hook) so the call targets `cwd`, not the hook's repo. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return env;
}

/** Run a git subcommand in `cwd`, never throwing. */
async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env: gitEnv(),
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? 'git failed' };
  }
}

/** Run a `gh` (GitHub CLI) subcommand in `cwd`, never throwing. `code` is the
 *  spawn errno (e.g. 'ENOENT' when gh isn't installed). */
async function runGh(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string; code?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('gh', args, {
      cwd,
      env: gitEnv(),
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: string };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? 'gh failed',
      code: e.code,
    };
  }
}

/** PR comments payload from `gh pr view --json`. */
interface PrCommentsData {
  number: number;
  title: string;
  comments?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }>;
}

/** Render the `gh pr view` comments JSON into display lines (pure — unit-tested). */
export function formatPrComments(data: PrCommentsData): string[] {
  const comments = data.comments ?? [];
  if (comments.length === 0) {
    return [`PR #${data.number} — ${data.title}`, '', 'No comments yet.'];
  }
  const lines: string[] = [
    `PR #${data.number} — ${data.title}  (${comments.length} comment${comments.length === 1 ? '' : 's'})`,
    '',
  ];
  for (const c of comments) {
    const who = c.author?.login ? `@${c.author.login}` : '(unknown)';
    const when = c.createdAt ? ` · ${c.createdAt.slice(0, 10)}` : '';
    lines.push(`${who}${when}`);
    for (const ln of (c.body ?? '').trim().split('\n')) lines.push(`  ${ln}`);
    lines.push('');
  }
  return lines;
}

/** Set a possibly-dotted key path on an object, creating intermediate objects. */
function setDeep(obj: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i]!;
    if (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) o[k] = {};
    o = o[k] as Record<string, unknown>;
  }
  o[keys[keys.length - 1]!] = value;
}

export interface SessionContext {
  cwd: string;
  model: string;
  mode: string;
  effort: string;
  settings: DeepCodeSettings;
  creds: Credentials;
  /** Credentials store (REPL-injected) — backs /login and /logout. */
  credsStore?: CredentialsStore;
  /** User settings.json path (REPL-injected, honors --home) — backs /config set. */
  userSettingsPath?: string;
  /** Home dir override (REPL-injected from --home) — backs default-path lookups
   *  like /voice's `~/.deepcode/models/...` model probe. Defaults to os.homedir(). */
  home?: string;
  /**
   * Interactive voice capture, wired by the REPL (it owns readline + the mic):
   * record → press Enter to stop → transcribe → return the text + display lines.
   * `transcript` is null on cancel / not-ready / error. Absent in headless mode.
   */
  voiceCapture?: () => Promise<{ transcript: string | null; lines: string[] }>;
  /** Set by /voice — the REPL pre-fills the next input line with this text. */
  prefillInput?: string;
  /** Null means cumulative usage spans models and cannot be repriced as one model. */
  costModel?: string | null;
  sessionId: string;
  sessions: SessionManager;
  /** Input and output of the latest step: about what the next request starts with. */
  contextTokens?: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
  };
  /** Set true to terminate the REPL after this command. */
  exitRequested?: boolean;
  /** Replace history entirely (used by /clear, /resume). */
  clearHistory?: boolean;
  /** The MCP servers of the session (REPL-injected) — backs /mcp. */
  mcp?: SessionMcp;
  /** Plugins that successfully wired up (M5.2). */
  wiredPlugins?: Array<{
    name: string;
    version: string;
    contributedHookEvents: string[];
  }>;
  /** Plugin discover/wire warnings (hash drift, spawn failure). */
  pluginWarnings?: string[];
  /**
   * Optional initFlow callback — wired by REPL bootstrap so the /init slash
   * command can drive a multi-phase interactive flow (explore → propose →
   * approve → write). Returns the path written, or null if user cancelled.
   */
  initFlow?: () => Promise<string | null>;
  /** Current conversation history — REPL refreshes this before each command call. */
  history?: StoredMessage[];
  /** Cancellation of a slash command that invokes a provider. */
  signal?: AbortSignal;
  /** Provider for commands that need to call the LLM (e.g. /rewind summarize). */
  provider?: Provider;
  /** Set by /rewind to request history replacement. REPL applies after run. */
  newHistory?: StoredMessage[];
  /** Session-scoped background-task manager (REPL-injected) — backs /tasks and
   *  /background. The agent loop makes its own out of it, so tasks the agent
   *  starts are visible here and vice-versa. */
  tasks?: TaskManager;
  /** Session-scoped persistent shells (REPL-injected) — backs /shells. Same
   *  instance the agent loop uses, so a shell the agent opened is listed here
   *  and closing one here really closes it. */
  shells?: ShellRegistry;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  /** Returns the lines to print after the command runs (or empty array). */
  run(args: string[], ctx: SessionContext): Promise<string[]> | string[];
}

// ──────────────────────────────────────────────────────────────────────────
// Built-in commands (M2 subset of the 30+ planned)
// ──────────────────────────────────────────────────────────────────────────

export const HelpCommand: SlashCommand = {
  name: '/help',
  aliases: ['/?'],
  description: 'Show available commands.',
  run() {
    const lines = ['Available commands:'];
    for (const cmd of BUILTIN_COMMANDS) {
      const aliases = cmd.aliases?.length ? `  (${cmd.aliases.join(', ')})` : '';
      lines.push(`  ${cmd.name.padEnd(12)} ${cmd.description}${aliases}`);
    }
    lines.push('');
    lines.push("Type your message to chat. Use '@' for files, '/' for commands, '#' to remember.");
    lines.push('Press Ctrl+C twice to exit.');
    return lines;
  },
};

export const ClearCommand: SlashCommand = {
  name: '/clear',
  description: 'Clear conversation history (SDK starts a new session).',
  async run(_args, ctx) {
    if (ctx.settings.engine === 'claude-sdk') {
      ctx.sessionId = (await ctx.sessions.create(ctx.cwd)).id;
    }
    ctx.clearHistory = true;
    return ['Conversation history cleared.'];
  },
};

export const ExitCommand: SlashCommand = {
  name: '/exit',
  aliases: ['/quit'],
  description: 'Exit DeepCode.',
  run(_args, ctx) {
    ctx.exitRequested = true;
    return ['Bye.'];
  },
};

export const StatusCommand: SlashCommand = {
  name: '/status',
  aliases: ['/doctor'],
  description: 'Show session + environment info.',
  async run(_args, ctx) {
    const sessionMetas: SessionMeta[] = await ctx.sessions.list();
    return [
      `Session   : ${ctx.sessionId}`,
      `CWD       : ${ctx.cwd}`,
      `Model     : ${ctx.model}`,
      `Mode      : ${ctx.mode}`,
      `Sandbox   : ${describeSandboxMode(resolveSandboxMode(ctx.settings.sandbox))}`,
      `Effort    : ${ctx.effort}`,
      `API key   : ${redact(ctx.creds.apiKey ?? ctx.creds.authToken)}`,
      `Base URL  : ${ctx.creds.baseURL ?? 'https://api.deepseek.com/v1'}`,
      `Sessions  : ${sessionMetas.length} total`,
      ``,
      `Usage this session: ${ctx.usage.inputTokens} in / ${ctx.usage.outputTokens} out / ${ctx.usage.reasoningTokens} reasoning`,
    ];
  },
};

export const ModelCommand: SlashCommand = {
  name: '/model',
  description: 'Switch model: /model <model-id>',
  run(args, ctx) {
    if (args.length === 0) {
      const catalog = new ModelCatalog(ctx.settings);
      const of = (id: string) => catalog.models.filter(({ provider }) => provider === id);
      return [
        `Current model: ${ctx.model}`,
        ...catalog.providers.map(
          (id) =>
            `  ${catalog.nameOf(id)}: ${of(id)
              .map((model) => model.id)
              .join(', ')}`,
        ),
      ];
    }
    const next = args[0]!;
    if (!validModelId(next)) {
      return [
        `Invalid model ID. Known: ${new ModelCatalog(ctx.settings).models.map(({ id }) => id).join(' | ')}`,
      ];
    }
    if (ctx.settings.engine === 'claude-sdk' && ctx.history?.length && next !== ctx.model)
      return [
        'Claude SDK fixes the model per session. Use /clear, then /model to choose a new model.',
      ];
    ctx.model = next;
    return [`Model switched to ${next}.`];
  },
};

export const ModeCommand: SlashCommand = {
  name: '/mode',
  description: 'Switch mode: /mode default|acceptEdits|plan|auto|dontAsk|bypassPermissions',
  run(args, ctx) {
    const valid = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
    if (args.length === 0) return [`Current mode: ${ctx.mode}`];
    const next = args[0]!;
    if (!valid.includes(next)) return [`Unknown mode "${next}". Valid: ${valid.join(' | ')}`];
    ctx.mode = next;
    return [`Mode switched to ${next}.`];
  },
};

export const PlanCommand: SlashCommand = {
  name: '/plan',
  description: 'Enter plan mode (read-only exploring; same as /mode plan).',
  run(args, ctx) {
    // `/plan off` reads as the obvious way back out, so honor it rather than
    // teaching one more incantation. Anything else after /plan is a mistake —
    // the prompt itself is typed as a normal message once the mode is set.
    if (args.length > 0 && args[0] !== 'off') {
      return ['/plan takes no prompt. Enter plan mode first, then type your message.'];
    }
    const next = args[0] === 'off' ? 'default' : 'plan';
    if (ctx.mode === next) return [`Already in ${next} mode.`];
    ctx.mode = next;
    return [`Mode switched to ${next}.`];
  },
};

// Effort tier UI metadata surfaced by `/effort` with no args.
// why: the maxTokens/temperature numbers are NOT defined here — they are read
// from ModelCatalog in @deepcode/core, the single source of truth the REPL and
// headless paths actually send to the provider. A divergent hardcoded table
// here previously told users "max = 32768 tokens, temp 0.7" while the provider
// sent max_tokens=8192, temp=0.8 — pure misinformation. Only the human-readable
// use-case hint is CLI-local; everything quantitative is derived.
const EFFORT_ORDER: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_USE: Record<Effort, string> = {
  low: 'Quick targeted fixes. Cheap.',
  medium: 'Default. Most tasks.',
  high: 'Multi-step refactors.',
  xhigh: 'Plans, architecture decisions.',
  max: 'Open-ended exploration. Burns tokens.',
};

export const EffortCommand: SlashCommand = {
  name: '/effort',
  description:
    'Set effort tier (interactive picker if no arg): /effort [low|medium|high|xhigh|max]',
  run(args, ctx) {
    const catalog = new ModelCatalog(ctx.settings);
    const tiers = EFFORT_ORDER.map((name) => ({
      name,
      ...catalog.parameters(ctx.model, name),
      use: EFFORT_USE[name],
    }));
    if (args.length === 0) {
      // Selector UI — show the table; user picks via `/effort <name>` next turn.
      const lines = [`Current effort: ${ctx.effort}`, ''];
      lines.push('Available tiers:');
      lines.push('  Tier      maxTokens  temperature  Use case');
      for (const t of tiers) {
        const marker = t.name === ctx.effort ? '●' : ' ';
        lines.push(
          `  ${marker} ${t.name.padEnd(7)} ${String(t.maxTokens).padStart(7)}  ${(t.temperature?.toFixed(1) ?? 'default').padStart(11)}  ${t.use}`,
        );
      }
      lines.push('');
      lines.push('Switch with: /effort <tier>');
      return lines;
    }
    const next = args[0]!;
    const tier = tiers.find((t) => t.name === next);
    if (!tier) {
      return [`Unknown effort "${next}". Valid: ${tiers.map((t) => t.name).join(' | ')}`];
    }
    ctx.effort = next;
    return [
      `Effort switched to ${next}. (maxTokens=${tier.maxTokens}, temperature=${tier.temperature ?? 'default'}, ${tier.use})`,
    ];
  },
};

export const CostCommand: SlashCommand = {
  name: '/cost',
  aliases: ['/usage'],
  description: 'Show token usage and cost estimate.',
  run(_args, ctx) {
    // The session adds up tokens, not when each was used, and DeepSeek charges
    // double at peak times. So this gives the two totals it lies between.
    const model = ctx.costModel ?? ctx.model;
    const c = estimateCost(ctx.usage, model, 'off-peak');
    const peak = estimateCost(ctx.usage, model, 'peak');
    if (!c.available || ctx.costModel === null)
      return [
        `Tokens — in: ${ctx.usage.inputTokens}, out: ${ctx.usage.outputTokens}`,
        `Cost unavailable for ${ctx.costModel === null ? 'mixed-model usage' : ctx.model}; consult the provider usage dashboard.`,
      ];
    const cacheHits = Math.min(ctx.usage.cacheReadTokens, ctx.usage.inputTokens);
    const hitPct = (c.cacheHitRate * 100).toFixed(0);
    const lines = [
      `Tokens — in: ${ctx.usage.inputTokens.toLocaleString()} (cache hits: ${cacheHits.toLocaleString()}, ${hitPct}%), out: ${ctx.usage.outputTokens.toLocaleString()}, reasoning: ${ctx.usage.reasoningTokens.toLocaleString()}`,
      `Estimate — input ¥${(c.cacheMissYuan + c.cacheHitYuan).toFixed(4)} (miss ¥${c.cacheMissYuan.toFixed(4)} + cache ¥${c.cacheHitYuan.toFixed(4)}), output ¥${c.outputYuan.toFixed(4)}`,
      `Total this session: ¥${c.totalYuan.toFixed(4)} off-peak, ¥${peak.totalYuan.toFixed(4)} at peak times (weekdays 9–12 and 14–18 in Beijing)`,
    ];
    if (c.cacheSavingsYuan > 0) {
      lines.push(`Prompt cache saved ¥${c.cacheSavingsYuan.toFixed(4)} vs no caching.`);
    }
    return lines;
  },
};

export const ContextCommand: SlashCommand = {
  name: '/context',
  description: 'Show context window usage.',
  run(_args, ctx) {
    const used = ctx.contextTokens ?? 0;
    const ctxMax = new ModelCatalog(ctx.settings).contextWindow(ctx.model);
    const pct = ((used / ctxMax) * 100).toFixed(1);
    return [
      `Context: ${used.toLocaleString()} / ${ctxMax.toLocaleString()} (${pct}%)`,
      `Next compaction threshold: ${Math.round(ctxMax * 0.8).toLocaleString()} (80%) — M3 feature`,
    ];
  },
};

export const ConfigCommand: SlashCommand = {
  name: '/config',
  description: 'Show settings, or `/config set <key> <value>` to edit (dotted keys ok).',
  async run(args, ctx) {
    if (args[0] === 'set') {
      const key = args[1]?.trim();
      const valueRaw = args.slice(2).join(' ').trim();
      if (!key || !valueRaw) {
        return [
          'Usage: /config set <key> <value>',
          '  key may be dotted (e.g. permissions.defaultMode); value is parsed as JSON, else kept as a string.',
        ];
      }
      if (!ctx.userSettingsPath) return ['(/config set is unavailable here.)'];
      let value: unknown;
      try {
        value = JSON.parse(valueRaw);
      } catch {
        value = valueRaw;
      }
      let current: Record<string, unknown> = {};
      try {
        current = JSON.parse(await readFile(ctx.userSettingsPath, 'utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        /* missing/empty → start fresh */
      }
      setDeep(current, key, value);
      await writeSettings(ctx.userSettingsPath, current as DeepCodeSettings);
      return [
        `Set ${key} = ${JSON.stringify(value)}`,
        `→ ${ctx.userSettingsPath}`,
        'Applies to new sessions (model / mode / effort change live via /model, /mode, /effort).',
      ];
    }
    const out = ['Current settings (merged):'];
    out.push(JSON.stringify(ctx.settings, null, 2).split('\n').slice(0, 40).join('\n'));
    out.push('');
    out.push('Edit with `/config set <key> <value>`, or ~/.deepcode/settings.json directly.');
    return out;
  },
};

export const AddDirCommand: SlashCommand = {
  name: '/add-dir',
  description: 'Add a directory the sandboxed Bash tool may write to (persists to settings).',
  async run(args, ctx) {
    const current = ctx.settings.permissions?.additionalDirectories ?? [];
    if (args.length === 0) {
      return current.length > 0
        ? ['Additional writable directories:', ...current.map((d) => `  ${d}`)]
        : ['No additional directories yet. Usage: /add-dir <path>'];
    }
    if (!ctx.userSettingsPath) return ['(/add-dir is unavailable here.)'];

    // Store an absolute path: the sandbox profile writers require one, and a
    // relative entry would otherwise resolve against whatever cwd a later
    // session happens to start in.
    const dir = isAbsolute(args[0]!) ? args[0]! : resolve(ctx.cwd, args[0]!);
    try {
      if (!(await stat(dir)).isDirectory()) return [`Not a directory: ${dir}`];
    } catch {
      return [`No such directory: ${dir}`];
    }

    let onDisk: Record<string, unknown> = {};
    try {
      onDisk = JSON.parse(await readFile(ctx.userSettingsPath, 'utf8')) as Record<string, unknown>;
    } catch {
      /* missing or unreadable → start fresh */
    }
    const perms = (onDisk.permissions ?? {}) as Record<string, unknown>;
    const existing = Array.isArray(perms.additionalDirectories)
      ? (perms.additionalDirectories as string[])
      : [];
    if (existing.includes(dir)) return [`${dir} is already an additional writable directory.`];
    perms.additionalDirectories = [...existing, dir];
    onDisk.permissions = perms;
    await writeSettings(ctx.userSettingsPath, onDisk as DeepCodeSettings);

    return [
      `Added ${dir} as an additional writable directory.`,
      'Applies to the sandboxed Bash tool in new sessions (CLI, desktop, VS Code and LSP).',
    ];
  },
};

export const ResumeCommand: SlashCommand = {
  name: '/resume',
  description: 'List recent sessions, or `/resume <id|number>` to switch live.',
  async run(args, ctx) {
    const sessions = await ctx.sessions.list();
    if (args[0]) {
      // Accept a full id, or a 1-based index into the recent list below.
      let id = args[0].trim();
      const n = Number(id);
      if (Number.isInteger(n) && n >= 1 && n <= sessions.length) id = sessions[n - 1]!.id;
      const loaded = await ctx.sessions.load(id);
      if (!loaded) return [`Session ${id} not found. Run /resume to list recent sessions.`];
      // Swap the live conversation (REPL applies newHistory) + the append target.
      ctx.sessionId = id;
      ctx.newHistory = loaded.messages;
      const c = loaded.messages.length;
      return [
        `↻ Switched to session ${id} (${c} message${c === 1 ? '' : 's'}).`,
        'New messages now append to this session.',
      ];
    }
    if (sessions.length === 0) return ['No previous sessions.'];
    const top = sessions.slice(0, 10);
    return [
      'Recent sessions (top 10):',
      ...top.map(
        (s, i) => `  ${String(i + 1).padStart(2)}. ${s.id}  ${s.title ?? s.cwd}  (${s.updatedAt})`,
      ),
      '',
      'Switch live with `/resume <id-or-number>`, or `deepcode --resume <id>` at launch.',
    ];
  },
};

export const InitCommand: SlashCommand = {
  name: '/init',
  description: 'Interactive: explore project, propose AGENTS.md, ask user to approve.',
  async run(_args, ctx) {
    if (!ctx.initFlow) {
      return [
        'Init flow is only available in the interactive REPL.',
        'Run `deepcode` (no args) then type /init.',
      ];
    }
    const path = await ctx.initFlow();
    if (!path) return ['Cancelled — no file written.'];
    return [`✓ Wrote ${path}.`];
  },
};

export const McpCommand: SlashCommand = {
  name: '/mcp',
  description: 'List MCP servers and their tools, or `/mcp reconnect <name>`.',
  async run([action, name], ctx) {
    if (!ctx.mcp) return ['(MCP servers are unavailable here.)'];
    if (action === undefined) return ctx.mcp.describe();
    if (action === 'reconnect' && name) return ctx.mcp.reconnect(name, ctx.signal);
    return ['Usage: /mcp [reconnect <name>]'];
  },
};

export const TodosCommand: SlashCommand = {
  name: '/todos',
  description: 'Show active TODO list (TodoWrite tool — M3c-rest).',
  async run(_args, ctx) {
    try {
      const { readTodos } = await import('@deepcode/core');
      const path = await import('node:path');
      const dir = path.join(ctx.sessions.root, ctx.sessionId);
      const todos = await readTodos(dir);
      if (todos.length === 0) return ['No active todos.'];
      const lines = [`Todos (${todos.length}):`];
      for (const t of todos) {
        const marker = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '●' : '○';
        const text = t.status === 'in_progress' ? t.activeForm : t.content;
        lines.push(`  ${marker} ${text}`);
      }
      return lines;
    } catch (err) {
      return [`(Error reading todos: ${(err as Error).message})`];
    }
  },
};

export const KeybindingsCommand: SlashCommand = {
  name: '/keybindings',
  description: 'List configured key bindings.',
  async run() {
    const { loadKeybindings, DEFAULT_KEYBINDINGS } = await import('@deepcode/core');
    try {
      const { config, bindings } = await loadKeybindings();
      const lines = [
        `Keybindings — enabled: ${config.enabled ? 'yes' : 'no'} · vim: ${config.vim ? 'on' : 'off'}`,
        '',
        `Defaults (${DEFAULT_KEYBINDINGS.length}):`,
      ];
      for (const b of bindings.slice(0, 20)) {
        const when = b.when ? ` [${b.when}]` : '';
        const desc = b.description ? ` — ${b.description}` : '';
        lines.push(`  ${b.key.padEnd(14)} ${b.action}${when}${desc}`);
      }
      if (bindings.length > 20) lines.push(`  ... and ${bindings.length - 20} more`);
      lines.push('');
      lines.push('Edit ~/.deepcode/keybindings.json to add custom bindings.');
      return lines;
    } catch (err) {
      return [`(Error loading keybindings: ${(err as Error).message})`];
    }
  },
};

export const VimCommand: SlashCommand = {
  name: '/vim',
  description: 'Toggle Vim mode on/off (persisted to ~/.deepcode/keybindings.json).',
  async run() {
    const { loadKeybindings, saveKeybindings } = await import('@deepcode/core');
    try {
      const { config } = await loadKeybindings();
      const next = !config.vim;
      await saveKeybindings({ ...config, vim: next });
      return [
        `Vim mode is now ${next ? 'ON' : 'OFF'}.`,
        next
          ? 'Press Esc to enter NORMAL mode; press i / a / v to navigate.'
          : 'Emacs-style bindings are active. Run /vim again to re-enable.',
      ];
    } catch (err) {
      return [`(Error toggling vim: ${(err as Error).message})`];
    }
  },
};

export const PluginsCommand: SlashCommand = {
  name: '/plugins',
  description: 'List wired plugins and what they contribute.',
  run(_args, ctx) {
    const plugins = ctx.wiredPlugins ?? [];
    const warnings = ctx.pluginWarnings ?? [];
    const lines: string[] = [];
    if (plugins.length === 0 && warnings.length === 0) {
      lines.push('No plugins installed.');
      lines.push('');
      lines.push('Install one in a terminal:  deepcode plugins install <spec>');
      return lines;
    }
    if (plugins.length > 0) {
      lines.push(`Active plugins (${plugins.length}):`);
      for (const p of plugins) {
        const events = p.contributedHookEvents.length
          ? `  hooks: ${p.contributedHookEvents.join(', ')}`
          : '';
        lines.push(`  ● ${p.name}@${p.version}${events}`);
      }
    }
    if (warnings.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(`Warnings:`);
      for (const w of warnings) lines.push(`  ⚠ ${w}`);
    }
    return lines;
  },
};

export const RewindCommand: SlashCommand = {
  name: '/rewind',
  description:
    'Go back to before a change: /rewind [<seq> code|file|conversation|both|summarize-from|summarize-up-to] [--skip-conflicts]',
  async run(args, ctx) {
    const { compact } = await import('@deepcode/core');
    const snaps = await ctx.sessions.snapshots(ctx.sessionId);

    if (snaps.length === 0) {
      return [
        'No snapshots in this session yet.',
        'Snapshots are captured automatically around every change to a file, by an edit or a command.',
      ];
    }

    // No args → list changes in reverse chrono so the latest is at top.
    if (args.length === 0) {
      const real = await realpath(ctx.cwd).catch(() => ctx.cwd);
      const changes = listChanges(snaps, [ctx.cwd, real]);
      const lines = [`Changes (${changes.length}):`, ''];
      lines.push(...changes.slice(-20).reverse());
      if (changes.length > 20) lines.push(`  ... and ${changes.length - 20} older`);
      lines.push('');
      lines.push('Rewind to before a change: /rewind <seq> <action>');
      lines.push('Actions:');
      lines.push('  code             — undo this change to the files, and every later one');
      lines.push('  file             — the same, but only for the file of this change');
      lines.push('  conversation     — trim history to before this change');
      lines.push('  both             — code + conversation');
      lines.push('  summarize-from   — keep history up to here; summarize the rest');
      lines.push('  summarize-up-to  — summarize history up to here; keep the rest');
      lines.push(
        'Files that you changed since are never overwritten. If there are any, nothing is',
      );
      lines.push('undone, unless you add --skip-conflicts to leave out just those.');
      return lines;
    }

    const skipConflicts = args.includes('--skip-conflicts');
    const [seqText = '', actionText = 'code'] = args.filter((arg) => arg !== '--skip-conflicts');
    const seqArg = Number.parseInt(seqText, 10);
    if (!Number.isFinite(seqArg)) {
      return [`Bad seq "${seqText}". Run /rewind to list the changes.`];
    }
    const target = snaps.find((s) => s.seq === seqArg);
    if (!target) {
      return [`No snapshot with seq #${seqArg}. Run /rewind to list the changes.`];
    }

    const action = actionText.toLowerCase();
    if (ctx.settings.engine === 'claude-sdk' && action !== 'code' && action !== 'file')
      return [
        'Claude SDK owns its conversation history. Use /clear to start a new session; file-only rewind remains available.',
      ];
    const cutoffMs = Date.parse(target.capturedAt);
    const currentHistory = ctx.history ?? [];

    switch (action) {
      case 'code':
        return (await rewindFiles(ctx, target.seq, { skipConflicts })).lines;
      case 'file':
        if (target.kind === 'command' || target.kind === 'git')
          return [`#${target.seq} is a command. Use \`code\` to undo what it changed.`];
        return (await rewindFiles(ctx, target.seq, { skipConflicts, file: target.filePath })).lines;
      case 'conversation': {
        const kept = trimHistoryBefore(currentHistory, cutoffMs);
        ctx.newHistory = kept;
        return [
          `✓ Rewound conversation to snapshot #${target.seq} (kept ${kept.length} of ${currentHistory.length} messages).`,
        ];
      }
      case 'both': {
        const files = await rewindFiles(ctx, target.seq, { skipConflicts });
        // Half of it would leave the conversation and the files telling different stories.
        if (!files.done) return [...files.lines, 'The conversation was left as it is, too.'];
        const kept = trimHistoryBefore(currentHistory, cutoffMs);
        ctx.newHistory = kept;
        return [
          ...files.lines,
          `✓ Rewound conversation (kept ${kept.length} of ${currentHistory.length} messages).`,
        ];
      }
      case 'summarize-from': {
        if (!ctx.provider)
          return ['(/rewind summarize-from requires a provider — none configured.)'];
        const kept = trimHistoryBefore(currentHistory, cutoffMs);
        const tail = currentHistory.slice(kept.length);
        if (tail.length === 0) {
          return [`Nothing after snapshot #${target.seq} to summarize.`];
        }
        const result = await compact(tail, {
          provider: ctx.provider,
          summarizerModel: ctx.model,
          signal: ctx.signal,
        });
        // New history: head (verbatim) + the compacted tail
        ctx.newHistory = [...kept, ...result.history];
        return [
          `✓ Summarized ${tail.length} messages after snapshot #${target.seq} → ${result.history.length} kept.`,
        ];
      }
      case 'summarize-up-to': {
        if (!ctx.provider)
          return ['(/rewind summarize-up-to requires a provider — none configured.)'];
        const head = trimHistoryBefore(currentHistory, cutoffMs);
        const tail = currentHistory.slice(head.length);
        if (head.length === 0) {
          return [`Nothing before snapshot #${target.seq} to summarize.`];
        }
        const result = await compact(head, {
          provider: ctx.provider,
          summarizerModel: ctx.model,
          signal: ctx.signal,
        });
        // New history: compacted head + tail (verbatim)
        ctx.newHistory = [...result.history, ...tail];
        return [
          `✓ Summarized ${head.length} messages up to snapshot #${target.seq} → ${result.history.length} kept.`,
        ];
      }
      default:
        return [
          `Unknown action "${action}".`,
          'Valid: code | file | conversation | both | summarize-from | summarize-up-to',
        ];
    }
  },
};

/** Keep messages with timestamp < cutoffMs. Falls back to a simple length-based
 *  heuristic if messages don't carry timestamps. */
function trimHistoryBefore(history: StoredMessage[], cutoffMs: number): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (const msg of history) {
    const ts = msg.timestamp ? Date.parse(msg.timestamp) : NaN;
    if (Number.isFinite(ts) && ts < cutoffMs) {
      out.push(msg);
    } else if (!Number.isFinite(ts)) {
      // No timestamp: include — better to over-keep than to drop a turn the
      // user didn't intend to lose. The conversation can be re-trimmed.
      out.push(msg);
    }
  }
  return withoutOpenCalls(out);
}

/**
 * A change is recorded in the middle of a step: the model has asked for the tool,
 * and its result is cut away. Providers refuse a conversation that ends like this.
 */
function withoutOpenCalls(history: StoredMessage[]): StoredMessage[] {
  const answered = new Set(
    history.flatMap(({ content }) =>
      content.flatMap((block) => (block.type === 'tool_result' ? [block.tool_use_id] : [])),
    ),
  );
  const last = history.at(-1);
  if (last?.role !== 'assistant') return history;
  const content = last.content.filter(
    (block) => block.type !== 'tool_use' || answered.has(block.id),
  );
  if (content.length === last.content.length) return history;
  const said = content.some((block) => block.type === 'text' || block.type === 'tool_use');
  return [...history.slice(0, -1), ...(said ? [{ ...last, content }] : [])];
}

function trimMiddle(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  const keep = Math.floor((maxLen - 1) / 2);
  return s.slice(0, keep) + '…' + s.slice(s.length - keep);
}

/** One line per change, oldest first, each with the number to go back to. */
function listChanges(snaps: Snapshot[], folders: string[]): string[] {
  const inCwd = (path: string) =>
    folders
      .map((folder) => relative(folder, path))
      .find((from) => from && !from.startsWith('..') && !isAbsolute(from)) ?? path;
  const filesOf = new Map<string, string[]>();
  for (const { change, kind, reason, filePath } of snaps)
    if (change && !kind && reason.startsWith('pre-'))
      filesOf.set(change, [...(filesOf.get(change) ?? []), inCwd(filePath)]);
  const listed = new Set<string>();
  return snaps.flatMap((s) => {
    const { change, kind } = s;
    if (s.reason.startsWith('post-') || (change && listed.has(change))) return [];
    if (change) listed.add(change);
    let what: string;
    if (kind === 'git') what = '(a checkpoint of an older version; it can no longer be restored)';
    else if (s.unknown !== undefined) what = `(not known what changed: ${s.unknown})`;
    else {
      const files = change ? (filesOf.get(change) ?? []) : [inCwd(s.filePath)];
      const shown = files.slice(0, 3).map((file) => trimMiddle(file, 50));
      what = files.length ? shown.join(', ') : '(no files)';
      if (files.length > 3) what += ` and ${files.length - 3} more`;
    }
    const when = s.capturedAt.slice(11, 19); // HH:MM:SS
    return [`  #${String(s.seq).padStart(3)}  ${when}  ${s.reason.slice(4).padEnd(10)} ${what}`];
  });
}

/** Undo what this session did to the files since a snapshot. */
async function rewindFiles(
  ctx: SessionContext,
  seq: number,
  { skipConflicts, file }: { skipConflicts: boolean; file?: string },
): Promise<{ done: boolean; lines: string[] }> {
  const { planRollbackOf } = await import('@deepcode/core');
  const plan = await planRollbackOf({
    manager: ctx.sessions,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    select: { since: seq },
    ...(file && { file }),
  });
  const conflicts = plan.files.filter(({ conflict }) => conflict !== undefined);
  const left = conflicts.map(({ path, conflict }) => `  ${path}: ${conflict}`);
  const notes: string[] = [];
  if (plan.gaps.length)
    notes.push(
      `It isn't known what ${plan.gaps.length} of the commands changed (${plan.gaps[0]}). That is not undone.`,
    );
  if (plan.moved)
    notes.push('A command also made a commit or changed the branch. That is not undone.');
  if (conflicts.length && !skipConflicts)
    return {
      done: false,
      lines: [
        `Nothing was undone. ${conflicts.length} of ${plan.files.length} file(s) can't be put back:`,
        ...left,
        `To undo the rest, run /rewind ${seq} ${file ? 'file' : 'code'} --skip-conflicts`,
      ],
    };
  if (conflicts.length === plan.files.length)
    return {
      done: !conflicts.length,
      lines: [
        ...(conflicts.length
          ? ['Nothing was undone:', ...left]
          : [`✓ The files are already as they were before #${seq}.`]),
        ...notes,
      ],
    };
  const { files, seq: undo } = await plan.apply({ skipConflicts });
  const shown = files.slice(0, 4).join(', ');
  const more = files.length > 4 ? ` (+${files.length - 4} more)` : '';
  return {
    done: true,
    lines: [
      `✓ Restored ${files.length} file(s) to before #${seq}: ${shown}${more}`,
      ...(left.length ? ['Left alone:', ...left] : []),
      ...notes,
      `To undo this: /rewind ${undo} code`,
    ],
  };
}

export const HooksCommand: SlashCommand = {
  name: '/hooks',
  description: 'List hooks configured in settings.json.',
  run(_args, ctx) {
    const hooks = ctx.settings.hooks ?? {};
    const events = Object.keys(hooks);
    if (events.length === 0) {
      return ['No hooks configured.', '', 'Add them in settings.json under "hooks".'];
    }
    const lines = ['Configured hooks:'];
    for (const event of events) {
      const matchers = hooks[event as keyof typeof hooks] ?? [];
      lines.push(`  ${event}:`);
      for (const m of matchers) {
        const match = m.matcher ? ` (match: ${m.matcher})` : '';
        const types = m.hooks.map((h) => h.type).join(', ');
        lines.push(`     - ${types}${match}`);
      }
    }
    return lines;
  },
};

export const PermissionsCommand: SlashCommand = {
  name: '/permissions',
  description: 'Show permission rules from settings.json.',
  run(_args, ctx) {
    const p = ctx.settings.permissions;
    if (!p) return ['No permission rules configured (DeepCode asks before risky tools).'];
    const lines = ['Permissions:'];
    if (p.defaultMode) lines.push(`  default mode: ${p.defaultMode}`);
    for (const kind of ['allow', 'ask', 'deny'] as const) {
      const rules = [...(p[kind] ?? []), ...(kind === 'allow' ? (p.alwaysAllow ?? []) : [])];
      if (rules.length > 0) {
        lines.push(`  ${kind}:`);
        for (const r of rules) lines.push(`     ${r}`);
      }
    }
    if ((p.additionalDirectories ?? []).length > 0) {
      lines.push(`  additionalDirectories: ${p.additionalDirectories!.join(', ')}`);
    }
    return lines.length === 1 ? ['Permissions: (no rules; default mode only)'] : lines;
  },
};

export const AgentsCommand: SlashCommand = {
  name: '/agents',
  description: 'List available sub-agents (.deepcode/agents/*.md).',
  async run(_args, ctx) {
    try {
      const { loadSubAgents } = await import('@deepcode/core');
      const agents = await loadSubAgents({ cwd: ctx.cwd });
      if (agents.length === 0) {
        return [
          'No sub-agents found.',
          'Add one as .deepcode/agents/<name>.md with a name/description frontmatter.',
        ];
      }
      const lines = [`Sub-agents (${agents.length}):`];
      for (const a of agents) {
        lines.push(
          `  ${a.qualifiedName}  [${a.source}]` +
            (a.frontmatter.description ? ` — ${a.frontmatter.description}` : ''),
        );
      }
      return lines;
    } catch (err) {
      return [`(Error loading sub-agents: ${(err as Error).message})`];
    }
  },
};

export const SkillsCommand: SlashCommand = {
  name: '/skills',
  description: 'List available skills (built-in + user + project).',
  async run(_args, ctx) {
    try {
      const { listSkills } = await import('./list-cmd.js');
      const rows = await listSkills({ cwd: ctx.cwd });
      if (rows.length === 0) return ['No skills found.'];
      const lines = [`Skills (${rows.length}):`];
      for (const s of rows) {
        lines.push(`  ${s.name}  [${s.source}]` + (s.description ? ` — ${s.description}` : ''));
      }
      return lines;
    } catch (err) {
      return [`(Error loading skills: ${(err as Error).message})`];
    }
  },
};

export const ExportCommand: SlashCommand = {
  name: '/export',
  description: 'Export the current conversation to a markdown file (/export [path]).',
  async run(args, ctx) {
    const history = ctx.history ?? [];
    if (history.length === 0) return ['Nothing to export yet.'];
    try {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      const target = args[0]
        ? path.resolve(ctx.cwd, args[0])
        : path.join(ctx.cwd, `deepcode-${ctx.sessionId}.md`);
      await fs.writeFile(target, historyToMarkdown(history), 'utf8');
      return [`✓ Exported ${history.length} messages → ${target}`];
    } catch (err) {
      return [`(Export failed: ${(err as Error).message})`];
    }
  },
};

export const CompactCommand: SlashCommand = {
  name: '/compact',
  description: 'Summarize the conversation so far to free up context.',
  async run(_args, ctx) {
    if (ctx.settings.engine === 'claude-sdk')
      return ['Claude SDK manages context compaction. Use /clear for a new session.'];
    if (!ctx.provider) return ['(/compact needs a provider — none configured.)'];
    const history = ctx.history ?? [];
    if (history.length === 0) return ['Nothing to compact yet.'];
    try {
      const { compact } = await import('@deepcode/core');
      const result = await compact(history, {
        provider: ctx.provider,
        summarizerModel: ctx.model,
        signal: ctx.signal,
      });
      if (result.messagesRemoved === 0) {
        return ['Conversation is already short enough — nothing to compact.'];
      }
      ctx.newHistory = result.history;
      return [`✓ Compacted ${result.messagesRemoved} messages → ${result.history.length} kept.`];
    } catch (err) {
      return [`(Compaction failed: ${(err as Error).message})`];
    }
  },
};

/** Render a conversation as readable markdown (text + tool calls). */
function historyToMarkdown(history: StoredMessage[]): string {
  const out: string[] = ['# DeepCode conversation export', ''];
  for (const msg of history) {
    out.push(`## ${msg.role === 'user' ? 'User' : 'Assistant'}`, '');
    for (const block of msg.content) {
      if (block.type === 'text') out.push(block.text, '');
      else if (block.type === 'thinking') out.push(`> _(thinking)_ ${block.text}`, '');
      else if (block.type === 'tool_use')
        out.push(
          '```json',
          `// tool: ${block.name}`,
          JSON.stringify(block.input, null, 2),
          '```',
          '',
        );
      else if (block.type === 'tool_result')
        out.push(
          '```',
          `// result${block.is_error ? ' (error)' : ''}`,
          block.content.slice(0, 4000),
          '```',
          '',
        );
    }
  }
  return out.join('\n');
}

export const DiffCommand: SlashCommand = {
  name: '/diff',
  description: 'Show uncommitted changes in the working tree (git diff + untracked files).',
  async run(_args, ctx) {
    const inside = await runGit(ctx.cwd, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return ['Not a git repository (or git is unavailable) — nothing to diff.'];
    }
    const status = await runGit(ctx.cwd, ['status', '--short']);
    if (status.ok && status.stdout.trim() === '') {
      return ['Working tree clean — no uncommitted changes.'];
    }
    const lines: string[] = ['Uncommitted changes:', ''];
    if (status.stdout.trim()) {
      lines.push(...status.stdout.trimEnd().split('\n'), '');
    }
    // `diff HEAD` covers staged + unstaged edits to tracked files. It fails in a
    // repo with no commits yet (no HEAD) — that's fine, status/untracked still show.
    const diff = await runGit(ctx.cwd, ['--no-pager', 'diff', 'HEAD']);
    const MAX = 300;
    if (diff.ok && diff.stdout.trim()) {
      const diffLines = diff.stdout.split('\n');
      lines.push(...diffLines.slice(0, MAX));
      if (diffLines.length > MAX) {
        lines.push(`… (${diffLines.length - MAX} more lines — run \`git diff\` for the full diff)`);
      }
    }
    const untracked = await runGit(ctx.cwd, ['ls-files', '--others', '--exclude-standard']);
    if (untracked.ok && untracked.stdout.trim()) {
      lines.push('', 'Untracked files:');
      for (const f of untracked.stdout.trim().split('\n')) lines.push(`  ? ${f}`);
    }
    return lines;
  },
};

export const ReleaseNotesCommand: SlashCommand = {
  name: '/release-notes',
  description: 'Show the latest CHANGELOG entry.',
  async run(_args, ctx) {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    // Walk up from cwd looking for CHANGELOG.md (repo root may be above cwd).
    let dir = ctx.cwd;
    let changelog: string | null = null;
    for (let i = 0; i < 8; i++) {
      try {
        changelog = await fs.readFile(path.join(dir, 'CHANGELOG.md'), 'utf8');
        break;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    if (!changelog) {
      return ['No CHANGELOG.md found (searched from cwd up to the filesystem root).'];
    }
    const all = changelog.split('\n');
    const firstH2 = all.findIndex((l) => l.startsWith('## '));
    if (firstH2 === -1) return all.slice(0, 40);
    const afterFirst = all.slice(firstH2 + 1);
    const nextRel = afterFirst.findIndex((l) => l.startsWith('## '));
    const end = nextRel === -1 ? all.length : firstH2 + 1 + nextRel;
    const section = all.slice(firstH2, end);
    while (section.length && section[section.length - 1]!.trim() === '') section.pop();
    return section;
  },
};

export const BugCommand: SlashCommand = {
  name: '/bug',
  aliases: ['/feedback'],
  description: 'Report a bug or give feedback (prints a prefilled GitHub issue link).',
  run(args, ctx) {
    const title = args.join(' ').trim();
    const params = new URLSearchParams();
    if (title) params.set('title', title);
    params.set(
      'body',
      `<!-- Describe the issue above. -->\n\n---\nModel: ${ctx.model} · Mode: ${ctx.mode} · Effort: ${ctx.effort}`,
    );
    return [
      'Report a bug or request a feature:',
      `  https://github.com/oratis/deepcode/issues/new?${params.toString()}`,
      '',
      'Or browse existing issues: https://github.com/oratis/deepcode/issues',
    ];
  },
};

export const RecapCommand: SlashCommand = {
  name: '/recap',
  description: 'Summarize the conversation so far.',
  async run(_args, ctx) {
    if (!ctx.provider) return ['(/recap requires a provider — none configured.)'];
    const history = ctx.history ?? [];
    if (history.length === 0) return ['Nothing to recap yet — the conversation is empty.'];
    const result = await ctx.provider.runTurn({
      model: ctx.model,
      systemPrompt:
        'Recap this coding session for the user: the goal, what was explored or changed ' +
        '(files, key findings), decisions made, and what is still in progress. Use short ' +
        'bullet points. No preamble.',
      tools: [],
      messages: [
        ...history,
        {
          role: 'user',
          content: [{ type: 'text', text: 'Recap where we are in this session so far.' }],
        },
      ],
    });
    const text = result.content
      .filter((b: ContentBlock) => b.type === 'text')
      .map((b: ContentBlock) => (b as { text: string }).text)
      .join('\n')
      .trim();
    return text ? text.split('\n') : ['(no recap produced)'];
  },
};

export const LoginCommand: SlashCommand = {
  name: '/login',
  description: 'Set or replace the stored DeepSeek API key.',
  async run(args, ctx) {
    if (!ctx.credsStore) return ['(/login unavailable — no credentials store.)'];
    const key = args[0]?.trim();
    if (!key) {
      const authed = !!(ctx.creds?.apiKey || ctx.creds?.authToken);
      return [
        authed ? 'Authenticated with a DeepSeek API key.' : 'Not authenticated.',
        'Usage: /login <DEEPSEEK_API_KEY>   — stores a new key (applies on next launch).',
      ];
    }
    await ctx.credsStore.save({ ...ctx.creds, apiKey: key });
    return [
      'Saved a new DeepSeek API key.',
      'Restart `deepcode` for it to take effect in a new session.',
    ];
  },
};

export const LogoutCommand: SlashCommand = {
  name: '/logout',
  description: 'Clear stored DeepSeek credentials and exit.',
  async run(_args, ctx) {
    if (!ctx.credsStore) return ['(/logout unavailable — no credentials store.)'];
    await ctx.credsStore.clear();
    ctx.exitRequested = true;
    return [
      'Logged out — stored DeepSeek credentials cleared.',
      'Run `deepcode` to sign in again.',
    ];
  },
};

export const PrCommentsCommand: SlashCommand = {
  name: '/pr_comments',
  description: "Show comments on the current branch's pull request (needs gh).",
  async run(_args, ctx) {
    const res = await runGh(ctx.cwd, ['pr', 'view', '--json', 'number,title,comments']);
    if (!res.ok) {
      if (res.code === 'ENOENT') {
        return ['/pr_comments needs the GitHub CLI (`gh`). Install: https://cli.github.com'];
      }
      const err = res.stderr.trim();
      if (/no (pull requests|default remote|open)|not found|no git remotes/i.test(err)) {
        return ['No open pull request found for the current branch.'];
      }
      return [`/pr_comments failed: ${err || 'unknown error'}`];
    }
    let data: PrCommentsData;
    try {
      data = JSON.parse(res.stdout) as PrCommentsData;
    } catch {
      return ['/pr_comments: could not parse gh output.'];
    }
    return formatPrComments(data);
  },
};

export const UpgradeCommand: SlashCommand = {
  name: '/upgrade',
  description: 'Show the current version and how to update.',
  run() {
    return [
      `DeepCode CLI v${VERSION}`,
      'Update the CLI:  npm i -g @oratis/deepcode@latest',
      'The macOS desktop app auto-updates via GitHub Releases.',
    ];
  },
};

export const PrivacySettingsCommand: SlashCommand = {
  name: '/privacy-settings',
  description: 'Show where your data lives and what is sent to DeepSeek.',
  run(_args, ctx) {
    const base = ctx.creds?.baseURL || 'https://api.deepseek.com';
    return [
      'Privacy — DeepCode is local-first:',
      '  • Credentials: ~/.deepcode/credentials.json (chmod 600), or an OS keychain via apiKeyHelper.',
      '  • Sessions, history & snapshots: ~/.deepcode/sessions/ — local files on this machine.',
      `  • Prompts, file contents & tool output are sent to the DeepSeek API (${base}) to generate responses, handled per DeepSeek's policy.`,
      '  • Plugin / hook subprocesses run with DeepSeek credentials stripped from their env.',
      '  • Full threat model: docs/security-model.md.',
    ];
  },
};

export const BtwCommand: SlashCommand = {
  name: '/btw',
  description: 'Add a "by the way" note to the context (no agent turn fired).',
  run(args, ctx) {
    const note = args.join(' ').trim();
    if (!note) {
      return ['Usage: /btw <note> — queues a side-note the agent sees with your next message.'];
    }
    const base = ctx.history ?? [];
    ctx.newHistory = [
      ...base,
      { role: 'user', content: [{ type: 'text', text: `(By the way: ${note})` }] },
    ];
    return [`Noted — the agent will see this with your next message.`];
  },
};

export const TasksCommand: SlashCommand = {
  name: '/tasks',
  description:
    'List background tasks this session; `/tasks <id>` shows one, `/tasks stop <id>` ends it.',
  async run(args, ctx) {
    if (!ctx.tasks) return ['(Background tasks are unavailable here.)'];
    if (args[0] === 'stop') {
      const id = args[1]?.trim();
      if (!id) return ['Usage: /tasks stop <id>'];
      if (ctx.tasks.get(id)?.status !== 'running')
        return [`No running task "${id}". Run /tasks to list them.`];
      return [
        (await ctx.tasks.stopAndWait(id))
          ? `Stopped ${id}.`
          : `${id} was told to stop, but has not ended yet.`,
      ];
    }
    // `/tasks <id>` → show that task's status + output so far.
    if (args[0]) {
      const id = args[0].trim();
      const task = ctx.tasks.get(id);
      if (!task) return [`No task "${id}". Run /tasks to list them.`];
      const out = (task.output || '').trim();
      return [
        `${task.id}  [${task.status}]  ${task.description}`,
        `  created ${task.createdAt}${task.finishedAt ? ` · finished ${task.finishedAt}` : ''}`,
        '',
        out || `(no output yet — task is ${task.status})`,
      ];
    }
    const tasks = ctx.tasks.list();
    if (tasks.length === 0) {
      return ['No background tasks yet.', 'Start one with `/background <prompt>`.'];
    }
    const lines = [`Background tasks (${tasks.length}):`];
    for (const t of tasks) lines.push(`  ${t.id}  [${t.status}]  ${t.description}`);
    lines.push('');
    lines.push(
      'Show one with `/tasks <id>`, end one with `/tasks stop <id>`. All of them end when this session does.',
    );
    return lines;
  },
};

export const ShellsCommand: SlashCommand = {
  name: '/shells',
  description: 'List open shells and background commands, or `/shells close <id>` to end one.',
  async run(args, ctx) {
    if (!ctx.shells) return ['(Persistent shells are unavailable here.)'];

    if (args[0] === 'close') {
      const id = args[1]?.trim();
      if (!id) return ['Usage: /shells close <id>'];
      return [
        (await ctx.shells.close(id))
          ? `Closed ${id} and anything still running in it.`
          : `No open shell or running command "${id}". Run /shells to list them.`,
      ];
    }
    if (args[0]) return [`Unknown argument "${args[0]}". Usage: /shells [close <id>]`];

    const shells = ctx.shells.list();
    const commands = ctx.shells.commands();
    const lines: string[] = [];
    if (shells.length === 0) {
      lines.push(
        'No persistent shells open.',
        'The agent opens one with its ShellOpen tool when commands need to build on each other.',
      );
    } else {
      lines.push(`Persistent shells (${shells.length}):`);
      for (const s of shells) {
        lines.push(`  ${s.id}  ${s.cwd}  last used ${s.lastUsedAt}${s.busy ? '  [running]' : ''}`);
      }
    }
    if (commands.length > 0) {
      lines.push('', 'Commands in the background:');
      for (const c of commands) {
        const state = !c.endedAt
          ? 'running'
          : c.stopped
            ? 'stopped'
            : `exit ${c.exitCode ?? 'by a signal'}`;
        lines.push(`  ${c.id}  [${state}]  ${c.command}`, `    output: ${c.logPath}`);
        if (c.url) lines.push(`    address: ${c.url}`);
      }
    }
    if (shells.length > 0 || commands.some((c) => !c.endedAt)) {
      lines.push('');
      lines.push('Close one with `/shells close <id>`. All of them close when this session ends.');
    }
    return lines;
  },
};

/** "Ready" status lines for /voice (non-interactive / headless fallback). */
export function voiceReadyLines(status: VoiceStatus): string[] {
  return [
    '🎙  Voice input is ready — whisper.cpp, fully local (no audio leaves your machine).',
    `      binary: ${status.binPath}`,
    `      model:  ${status.modelPath}`,
    '',
    'Type /voice in the interactive REPL to dictate (record → Enter to stop → transcribe).',
  ];
}

/** Setup/troubleshooting instructions for /voice, driven by a detection result. */
export function voiceSetupLines(status: VoiceStatus): string[] {
  const lines: string[] = [
    status.ready
      ? '🎙  Voice input is ready. Setup reference below.'
      : '🎙  Voice input is not set up yet. Enable local dictation (whisper.cpp — no cloud):',
    '',
    'Detected:',
    `  ${status.binPath ? '✓' : '✗'} whisper binary  ${status.binPath ?? '(not found)'}`,
    `  ${status.modelPath ? '✓' : '✗'} model           ${status.modelPath ?? '(not found)'}`,
  ];
  if (status.problems.length) {
    lines.push('', 'Issues:');
    for (const p of status.problems) lines.push(`  • ${p}`);
  }
  lines.push(
    '',
    'Setup:',
    '  1. Install whisper.cpp',
    '       macOS:  brew install whisper-cpp',
    '       Linux:  build https://github.com/ggerganov/whisper.cpp, put `whisper` on PATH',
    '  2. Download a model (base.en ≈ 140 MB is a good default) and save it:',
    '       mkdir -p ~/.deepcode/models',
    '       cp ggml-base.en.bin ~/.deepcode/models/whisper-base.en.bin',
    '  3. Install a mic recorder (either):  brew install ffmpeg   ·   brew install sox',
    '  4. (optional) Point DeepCode at custom paths in ~/.deepcode/settings.json:',
    '       { "voice": { "binPath": "/opt/homebrew/bin/whisper-cli",',
    '                    "modelPath": "~/.deepcode/models/whisper-base.en.bin" } }',
    '',
    'Full guide: docs/VOICE_INPUT.md',
  );
  return lines;
}

export const VoiceCommand: SlashCommand = {
  name: '/voice',
  description:
    'Dictate via local whisper.cpp (record → Enter → transcribe); `/voice setup` for steps.',
  async run(args, ctx) {
    const forceSetup = (args[0] ?? '').toLowerCase() === 'setup';

    // Interactive REPL: record + transcribe via the wired callback, then let the
    // REPL pre-fill the input line with the transcript for the user to edit.
    if (!forceSetup && ctx.voiceCapture) {
      const r = await ctx.voiceCapture();
      if (r.transcript) ctx.prefillInput = r.transcript;
      return r.lines;
    }

    // Headless / `/voice setup`: report readiness or print setup instructions.
    const { detectVoice } = await import('@deepcode/core');
    const status = await detectVoice(ctx.settings.voice, { home: ctx.home });
    if (status.ready && !forceSetup) return voiceReadyLines(status);
    return voiceSetupLines(status);
  },
};

export const BackgroundCommand: SlashCommand = {
  name: '/background',
  aliases: ['/bg'],
  description: 'Run a prompt as a background sub-agent while you keep working.',
  run(args, ctx) {
    if (!ctx.tasks) return ['(Background tasks are unavailable here.)'];
    const prompt = args.join(' ').trim();
    if (!prompt) {
      return ['Usage: /background <prompt> — runs <prompt> as a background sub-agent.'];
    }
    try {
      const task = ctx.tasks.create({ description: prompt.slice(0, 60), prompt });
      return [
        `Started background task ${task.id}: “${task.description}”.`,
        'It runs while you keep chatting. Check it with `/tasks` (or `/tasks ' + task.id + '`).',
        'It can’t ask you: what needs your approval is refused. `/rewind` doesn’t undo what it changes.',
      ];
    } catch (err) {
      return [`Could not start background task: ${(err as Error).message}`];
    }
  },
};

/**
 * `/combo [name]` — distil the current thread into a SKILL.md draft.
 *
 * Two properties this deliberately keeps:
 *
 *   - `allowed-tools` comes from what the thread actually called, not from a
 *     guess. Hand-written skills are almost always broader than needed.
 *   - Nothing is written without the user seeing the draft first, and a second
 *     `/combo <name> --write` is what commits it. `/combo` alone previews.
 */
export const ComboCommand: SlashCommand = {
  name: '/combo',
  description: 'Distil this thread into a reusable skill draft (/combo [name] [--write]).',
  async run(args, ctx) {
    const history = ctx.history ?? [];
    if (history.length === 0) return ['Nothing to distil yet — do some work first.'];

    const { distillSkill, loadFileContract, FileLedger } = await import('@deepcode/core');
    const fs = await import('node:fs/promises');
    const path = await import('node:path');

    const write = args.includes('--write');
    const name = args.find((a) => !a.startsWith('--'));
    const contract = await loadFileContract({ cwd: ctx.cwd, home: ctx.home });

    const skill = distillSkill({
      history,
      ...(name ? { name } : {}),
      cwd: ctx.cwd,
      ...(contract.contract ? { contract: contract.contract } : {}),
      model: ctx.model,
      effort: ctx.effort,
    });

    const target = path.join(ctx.cwd, '.deepcode', 'skills', skill.name, 'SKILL.md');
    const lines: string[] = [];

    if (!write) {
      // Preview first. A skill is a shareable artifact assembled from a
      // transcript, so the user reads it before it exists on disk.
      lines.push(`Draft skill "${skill.name}" → ${target}`, '');
      lines.push(`allowed-tools (from actual use): ${skill.allowedTools.join(', ') || 'none'}`);
      if (skill.paths.length > 0) lines.push(`files: ${skill.paths.join(', ')}`);
      for (const note of skill.redactions) lines.push(`withheld: ${note}`);
      lines.push('', '---8<---', skill.content.trimEnd(), '---8<---', '');
      lines.push(`Write it with: /combo ${skill.name} --write`);
      return lines;
    }

    try {
      await fs.access(target);
      return [`${target} already exists — rename with /combo <other-name> --write.`];
    } catch {
      /* absent, which is the normal path */
    }

    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, skill.content, 'utf8');
    } catch (err) {
      return [`(Could not write the skill: ${(err as Error).message})`];
    }

    // Creating a skill changes what future runs may do, which puts it on the
    // governance timeline rather than the ordinary change stream.
    await new FileLedger({ cwd: ctx.cwd, ...(ctx.home ? { home: ctx.home } : {}) }).append(
      'governance',
      {
        actor: 'user',
        intent: `distil thread ${ctx.sessionId} into a skill`,
        paths: [path.relative(ctx.cwd, target)],
        summary: `created skill "${skill.name}" from a thread`,
        rollbackHint: { kind: 'manual', ref: `delete ${target}` },
      },
    );

    lines.push(`✓ Wrote ${target}`);
    lines.push(`  allowed-tools: ${skill.allowedTools.join(', ') || 'none'}`);
    for (const note of skill.redactions) lines.push(`  withheld: ${note}`);
    lines.push('  Review it before relying on it — it was generated from a transcript.');
    return lines;
  },
};

export const BUILTIN_COMMANDS: SlashCommand[] = [
  HelpCommand,
  ClearCommand,
  ExitCommand,
  StatusCommand,
  ModelCommand,
  ModeCommand,
  PlanCommand,
  EffortCommand,
  CostCommand,
  ContextCommand,
  ConfigCommand,
  AddDirCommand,
  ResumeCommand,
  InitCommand,
  McpCommand,
  TodosCommand,
  PluginsCommand,
  KeybindingsCommand,
  VimCommand,
  RewindCommand,
  HooksCommand,
  PermissionsCommand,
  AgentsCommand,
  SkillsCommand,
  ComboCommand,
  ExportCommand,
  CompactCommand,
  DiffCommand,
  ReleaseNotesCommand,
  BugCommand,
  RecapCommand,
  LoginCommand,
  LogoutCommand,
  PrCommentsCommand,
  UpgradeCommand,
  PrivacySettingsCommand,
  BtwCommand,
  TasksCommand,
  BackgroundCommand,
  ShellsCommand,
  VoiceCommand,
];

// ──────────────────────────────────────────────────────────────────────────
// Registry — dispatch by name OR alias
// ──────────────────────────────────────────────────────────────────────────

export class CommandRegistry {
  private readonly byName = new Map<string, SlashCommand>();

  constructor(initial: SlashCommand[] = BUILTIN_COMMANDS) {
    for (const c of initial) this.register(c);
  }

  register(cmd: SlashCommand): void {
    this.byName.set(cmd.name, cmd);
    for (const a of cmd.aliases ?? []) this.byName.set(a, cmd);
  }

  list(): SlashCommand[] {
    return [...new Set(this.byName.values())];
  }

  match(line: string): { cmd: SlashCommand; args: string[] } | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith('/')) return null;
    const parts = trimmed.split(/\s+/);
    const name = parts[0]!;
    const cmd = this.byName.get(name);
    if (!cmd) return null;
    return { cmd, args: parts.slice(1) };
  }
}
