// CLI argv parser — minimal, dependency-free, designed for the flag set in
// docs/DEVELOPMENT_PLAN.md §5.
// Returns a strongly-typed shape. Unknown flags are collected into `unknown` for
// graceful "did you mean..." errors.

import type { Effort, Mode, SandboxMode, RuntimeProfileId } from '@deepcode/core';
import { SANDBOX_MODES, RUNTIME_PROFILES } from '@deepcode/core';

export interface ParsedArgs {
  // Action triggers (mutually exclusive — first match wins)
  showHelp: boolean;
  showVersion: boolean;
  doctor: boolean;
  upgrade: boolean;

  // Mode of execution
  prompt?: string; // -p / --print, one-shot
  resume: boolean; // --resume (interactive picker)
  resumeId?: string; // --resume <sessionId>
  continue: boolean;
  forkSession: boolean;

  // Session shaping
  mode?: Mode;
  profile?: RuntimeProfileId;
  /** For `deepcode web`. */
  port?: number;
  /** `deepcode web`: the name under which paired devices reach this computer. */
  remote?: string;
  model?: string;
  effort?: Effort;
  maxTurns?: number;
  tokenBudget?: number;
  bare: boolean;
  /**
   * `--sandbox <mode>` — what a command may touch. Orthogonal to `--mode`,
   * which is about how a tool call gets approved.
   */
  sandbox?: SandboxMode;

  /** `-C` / `--cd <dir>`: chdir to this directory before running (Codex parity). */
  cwd?: string;

  // System prompt overrides
  systemPrompt?: string;
  appendSystemPrompt?: string;
  appendSystemPromptFile?: string;

  // Tool allow/deny lists
  allowedTools?: string[];
  disallowedTools?: string[];

  // Output (headless mode)
  outputFormat: 'text' | 'json' | 'stream-json';
  jsonSchema?: string;
  includePartialMessages: boolean;
  verbose: boolean;
  /** `--json` — machine-readable output for subcommands (plugins/skills list). */
  json: boolean;
  /** `--no-color` — never emit ANSI escapes (NO_COLOR / a non-TTY do this too). */
  noColor: boolean;
  /** `--no-thinking` — don't stream the model's reasoning in the REPL. */
  noThinking: boolean;

  // Settings overrides
  settingsFile?: string;
  agentsDir?: string;
  mcpConfig?: string;
  pluginDir?: string;
  pluginUrl?: string;
  noPlugins: boolean;
  strict: boolean;

  // Diagnostics
  unknownFlags: string[];
  /**
   * Flags that parse but have no consumer yet. They are accepted (so existing
   * scripts keep running) and reported once at startup, rather than silently
   * doing nothing — which is how `--permission-mode` shipped broken for months.
   * Not listed in `--help`: `--help` documents what works.
   */
  unimplementedFlags: string[];

  /** Everything after `workspace`, which parses its own flags. */
  workspace?: string[];

  // Positional args (rarely used)
  positional: string[];
}

const VALID_MODES: Mode[] = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
];
const VALID_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Flags of one subcommand, which reads them itself. */
const COMMAND_FLAGS: Partial<Record<string, string[]>> = {
  contract: ['--force'],
  hooks: ['--all'],
  ledger: ['--kind', '--limit', '--out', '--and-later', '--skip-conflicts'],
  plugins: ['--yes', '-y'],
  sessions: ['--dry-run'],
  trust: ['--plan-only', '--remove', '--list'],
};

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    showHelp: false,
    showVersion: false,
    doctor: false,
    upgrade: false,
    resume: false,
    continue: false,
    forkSession: false,
    bare: false,
    outputFormat: 'text',
    includePartialMessages: false,
    verbose: false,
    json: false,
    noPlugins: false,
    strict: false,
    noColor: false,
    noThinking: false,
    unknownFlags: [],
    unimplementedFlags: [],
    positional: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string | undefined => argv[++i];

    switch (true) {
      case a === '-h' || a === '--help':
        out.showHelp = true;
        break;
      case a === '-v' || a === '--version':
        out.showVersion = true;
        break;
      case a === 'doctor':
        out.doctor = true;
        break;
      case a === 'upgrade':
        out.upgrade = true;
        break;
      case a === 'workspace' && out.positional.length === 0:
        out.workspace = argv.slice(i + 1);
        return out;
      // Known flags only: a misspelled `trust --remove` must not grant trust.
      case COMMAND_FLAGS[out.positional[0] ?? '']?.includes(a):
        out.positional.push(a);
        break;
      case a === '-p' || a === '--print':
        out.prompt = next();
        break;
      case a === '--resume' || a === '-r': {
        const maybeId = argv[i + 1];
        if (maybeId && !maybeId.startsWith('-')) {
          out.resumeId = maybeId;
          i++;
        }
        out.resume = true;
        break;
      }
      case a === '--continue' || a === '-c':
        out.continue = true;
        break;
      case a === '--fork-session':
        out.forkSession = true;
        break;
      case a === '--mode': {
        const v = next();
        if (v && (VALID_MODES as string[]).includes(v)) out.mode = v as Mode;
        else out.unknownFlags.push(`--mode ${v ?? ''}`);
        break;
      }
      // Claude Code alias for --mode: set out.mode directly so it's actually
      // wired through cli.ts (which only forwards args.mode). Last flag wins if
      // both --mode and --permission-mode are given.
      case a === '--permission-mode': {
        const v = next();
        if (v && (VALID_MODES as string[]).includes(v)) out.mode = v as Mode;
        else out.unknownFlags.push(`--permission-mode ${v ?? ''}`);
        break;
      }
      case a === '--port': {
        const value = next();
        if (value && /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) < 65_536)
          out.port = Number(value);
        else out.unknownFlags.push(`--port ${value ?? ''}`);
        break;
      }
      case a === '--remote': {
        const name = hostName(next());
        if (name) out.remote = name;
        else out.unknownFlags.push('--remote (needs a name like my-mac.example.com)');
        break;
      }
      case a === '--profile': {
        const value = next();
        if (value && (RUNTIME_PROFILES as readonly string[]).includes(value))
          out.profile = value as RuntimeProfileId;
        else out.unknownFlags.push(`--profile ${value ?? ''}`);
        break;
      }
      case a === '--model':
        out.model = next();
        break;
      case a === '--effort': {
        const v = next();
        if (v && (VALID_EFFORTS as string[]).includes(v)) out.effort = v as Effort;
        else out.unknownFlags.push(`--effort ${v ?? ''}`);
        break;
      }
      case a === '--max-turns': {
        const v = next();
        const n = v ? Number.parseInt(v, 10) : NaN;
        if (Number.isFinite(n) && n > 0) out.maxTurns = n;
        else out.unknownFlags.push(`--max-turns ${v ?? ''}`);
        break;
      }
      case a === '--token-budget': {
        const v = next();
        if (v && /^[1-9]\d*$/.test(v)) out.tokenBudget = Number(v);
        else out.unknownFlags.push(`--token-budget ${v ?? ''}`);
        break;
      }
      case a === '--bare':
        out.bare = true;
        break;
      case a === '--sandbox': {
        const v = next();
        if (v && (SANDBOX_MODES as string[]).includes(v)) out.sandbox = v as SandboxMode;
        else out.unknownFlags.push(`--sandbox ${v ?? ''}`);
        break;
      }
      case a === '-C' || a === '--cd':
        out.cwd = next();
        break;
      case a === '--system-prompt':
        out.systemPrompt = next();
        break;
      case a === '--append-system-prompt':
        out.appendSystemPrompt = next();
        break;
      case a === '--append-system-prompt-file':
        out.appendSystemPromptFile = next();
        break;
      case a === '--allowedTools': {
        const v = next();
        if (v)
          out.allowedTools = v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        break;
      }
      case a === '--disallowedTools': {
        const v = next();
        if (v)
          out.disallowedTools = v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        break;
      }
      case a === '--output-format': {
        const v = next();
        if (v === 'text' || v === 'json' || v === 'stream-json') out.outputFormat = v;
        else out.unknownFlags.push(`--output-format ${v ?? ''}`);
        break;
      }
      case a === '--json-schema':
        out.jsonSchema = next();
        break;
      case a === '--include-partial-messages':
        out.includePartialMessages = true;
        break;
      case a === '--json':
        out.json = true;
        break;
      case a === '--verbose':
        out.verbose = true;
        break;
      case a === '--no-color':
        out.noColor = true;
        break;
      case a === '--no-thinking':
        out.noThinking = true;
        break;
      case a === '--settings':
        out.settingsFile = next();
        break;
      // The four override flags below and `--strict` are still parsed so old
      // invocations don't hard-fail, but nothing consumes them yet. Record them
      // so the CLI can say so instead of pretending they took effect.
      case a === '--agents':
        out.agentsDir = next();
        out.unimplementedFlags.push('--agents');
        break;
      case a === '--mcp-config':
        out.mcpConfig = next();
        out.unimplementedFlags.push('--mcp-config');
        break;
      case a === '--plugin-dir':
        out.pluginDir = next();
        out.unimplementedFlags.push('--plugin-dir');
        break;
      case a === '--plugin-url':
        out.pluginUrl = next();
        out.unimplementedFlags.push('--plugin-url');
        break;
      case a === '--no-plugins':
        out.noPlugins = true;
        break;
      case a === '--strict':
        out.strict = true;
        out.unimplementedFlags.push('--strict');
        break;
      case a.startsWith('--'):
        out.unknownFlags.push(a);
        break;
      case a.startsWith('-'):
        out.unknownFlags.push(a);
        break;
      default:
        out.positional.push(a);
        break;
    }
  }

  return out;
}

/** The host in it, as a browser sends it: lower case, and without port 443. */
function hostName(value: string | undefined): string | undefined {
  try {
    const url = new URL(value!.includes('://') ? value! : `https://${value}`);
    const plain = url.protocol === 'https:' && url.href === `https://${url.host}/`;
    return plain ? url.host : undefined;
  } catch {
    return undefined;
  }
}

export function helpText(version: string): string {
  return `DeepCode v${version} — DeepSeek-powered AI coding agent

USAGE
  deepcode                              Interactive REPL
  deepcode -p "<prompt>"                Headless one-shot
  deepcode --resume, -r [<id>]          Resume a session (picker if no id)
  deepcode --continue, -c               Continue most recent session here
  deepcode --resume <id> --fork-session Resume into a new session (keep original)
  deepcode doctor                       Diagnostic checks
  deepcode upgrade                      Self-update (CLI; Mac client auto-updates)
  deepcode setup-token [<token>]        Store a long-lived DeepSeek auth token (CI)
  deepcode cron <cmd>                   Scheduled tasks: install/uninstall/list/status
  deepcode contract <show|init|check>   Inspect or create the path-axis file contract
  deepcode ledger <cmd>                 What the agent changed: list/show/export/rollback
  deepcode requests [<session>] [<n>]   What was sent to the model: the list, or one in full
  deepcode sessions [<session>]         Whether each session can be read and continued
  deepcode sessions import <session>    Take one over from DeepCode 0.4 or earlier (--dry-run)
  deepcode workspace <cmd>              Parallel workspaces: create/list/status/archive/setup
  deepcode payments <status|history>    x402 payment limits and past payments
  deepcode scheduler run                Run due scheduled jobs (invoked by launchd)
  deepcode mcp serve                    Expose DeepCode tools as an MCP server (stdio)
  deepcode web [--port <n>]             Your sessions in a browser on this computer
  deepcode web --port <n> --remote <name>  Also let paired phones answer, through your tunnel
  deepcode web pair|devices|forget <id>    Pair a phone, list them, take one's access back
  deepcode acp                          For editors with the Agent Client Protocol (stdio)
  deepcode app-server                  Run the experimental lifecycle server (JSONL stdio)
  deepcode diagnostics export           Write a redacted app-server support bundle
  deepcode trust [--plan-only]          Trust this directory's project config (hooks/MCP/...)
  deepcode trust --remove | --list      Take that back, or list trusted directories
  deepcode hooks list|trust|revoke      Review exact project command-hook definitions
  deepcode plugins list [--json]        List installed plugins
  deepcode plugins inspect <spec>       What a plugin can do (gh:owner/repo | name@npm | ./path)
  deepcode plugins install <spec>       Show that, ask, and install it (--yes: don't ask)
  deepcode plugins update <name>        The same with its newest version
  deepcode plugins rollback <name>      Back to the version before
  deepcode plugins uninstall <name>     Remove an installed plugin
  deepcode plugins new <folder>         Start writing a plugin
  deepcode plugins test <folder> [<tool> ['<json>']]  Check it, or call one of its tools
  deepcode skills list [--json]         List available skills
  deepcode completion <shell>           Print a bash/zsh/fish shell-completion script

MODE
  --mode <name>                         default / acceptEdits / plan / auto / dontAsk / bypassPermissions
  --permission-mode <name>              Alias for --mode (Claude Code compatibility)
  --bare                                Suppress the REPL startup banner (scripting / minimal output)

WORKING DIRECTORY
  -C, --cd <dir>                        Change to <dir> before running (default: current dir)

SANDBOX (what commands may touch — independent of --mode, which is how they're approved)
  --sandbox <mode>                      read-only | workspace-write | danger-full-access
                                        Default: workspace-write

MODEL & EFFORT
  --profile <name>                     Composition profile; inspect with profile inspect
  --model <id>                          deepseek-chat | deepseek-flash | deepseek-v4-pro
  --effort <tier>                       low | medium | high | xhigh | max
  --max-turns <n>                       Cap agent loop turns
  --token-budget <n>                    Cap tokens per turn, sub-agents included

SYSTEM PROMPT
  --system-prompt "<text>"              Replace default system prompt
  --append-system-prompt "<text>"       Append to default
  --append-system-prompt-file <path>    Append from a file

TOOLS
  --allowedTools "Tool,..."             Whitelist
  --disallowedTools "Tool,..."          Blacklist

HEADLESS / CI (-p mode only)
  --output-format text|json|stream-json Default text. json = single object at exit; stream-json = NDJSON events.
  --json-schema <path>                  Constrain final output to a JSON schema
  --include-partial-messages            Stream partial deltas
  --verbose                             Print LLM/tool call traces

Exit codes (headless): 0 ok · 1 generic · 2 bad-input · 3 api/auth · 4 max-turns or budget · 5 aborted

OVERRIDES
  --settings <path>                     Override settings.json discovery (highest-precedence layer)
  --no-plugins                          Disable all plugins for this run

TERMINAL OUTPUT
  --no-color                            No ANSI colour (NO_COLOR / a pipe do this too)
  --no-thinking                         Hide the model's reasoning stream

DIAGNOSTICS
  -h, --help                            Show this
  -v, --version                         Show version

Configuration:  ~/.deepcode/settings.json  ·  <project>/.deepcode/settings.json  ·  <project>/.deepcode/settings.local.json
Credentials:    macOS Keychain (service=deepcode)  ·  ~/.deepcode/credentials.json (chmod 600)
Sessions:       ~/.deepcode/sessions/
Docs:           https://github.com/oratis/deepcode#docs
`;
}
