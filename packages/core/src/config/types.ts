// settings.json schema — DeepCode runtime config.
// Spec: docs/DEVELOPMENT_PLAN.md §3.9
// Note: M2 implements the core fields. Many fields are placeholders until later milestones consume them.

import type { Effort, Mode } from '../types.js';

export interface PermissionRules {
  defaultMode?: Mode;
  allow?: string[]; // patterns like "Bash(npm test:*)" or "Read(./**)"
  /**
   * What the user answered "always allow" to, on top of `allow`. A list of its
   * own because the `allow` of a project replaces that of the user: one rule
   * added there would take away all the others.
   */
  alwaysAllow?: string[];
  ask?: string[];
  deny?: string[];
  additionalDirectories?: string[];
}

export interface HookHandler {
  type: 'command' | 'http' | 'mcp_tool' | 'prompt' | 'agent';
  command?: string;
  url?: string;
  headers?: Record<string, string>;
  server?: string;
  tool?: string;
  prompt?: string;
  agent?: string;
  timeout?: number;
  if?: string; // permission-rule-syntax filter
}

export interface HookMatcher {
  matcher?: string;
  hooks: HookHandler[];
}

export type HookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact'
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'Notification';

export type Hooks = Partial<Record<HookEventName, HookMatcher[]>>;

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: 'stdio' | 'http' | 'sse';
  headers?: Record<string, string>;
  headersHelper?: string;
  alwaysLoad?: boolean;
  /**
   * Authenticate to an http/sse server via OAuth 2.0 (authorization-code +
   * PKCE, with dynamic client registration). On first connect this opens the
   * browser; tokens persist under ~/.deepcode/mcp-auth/<server>.json and
   * auto-refresh thereafter. Ignored for stdio servers.
   */
  oauth?: boolean;
  /** OAuth scopes to request (space-joined into the authorization request). */
  oauthScopes?: string[];
}

export interface StatusLineConfig {
  type: 'command';
  command: string;
}

/**
 * How much the Bash tool may touch, independent of how tool calls get approved.
 * Mirrors the axis Codex exposes as `--sandbox`; `mode` is the modern spelling
 * and `enabled` is kept for existing settings files.
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface SandboxConfig {
  /**
   * Preferred over `enabled`. When both are set, `mode` wins.
   *   read-only          — the workspace is readable, nothing is writable
   *   workspace-write    — the workspace + temp dirs are writable
   *   danger-full-access — no sandbox at all
   */
  mode?: SandboxMode;
  /** Legacy switch: true → workspace-write, false → danger-full-access. */
  enabled?: boolean;
  /** Paths, not patterns. `~` is expanded, and a denial beats any allow. */
  filesystem?: {
    allowWrite?: string[];
    denyWrite?: string[];
    allowRead?: string[];
    denyRead?: string[];
  };
  network?: {
    allowedDomains?: string[];
    deniedDomains?: string[];
    allowUnixSockets?: boolean;
    allowLocalBinding?: boolean;
  };
  excludedCommands?: string[];
}

export interface UpdateConfig {
  channel?: 'stable' | 'beta' | 'nightly';
  checkIntervalHours?: number;
  autoDownload?: boolean;
  autoInstallOnQuit?: boolean;
}

export interface WorktreeConfig {
  baseRef?: string;
  symlinkDirectories?: string[];
  sparsePaths?: string[];
  bgIsolation?: boolean;
}

/**
 * Long-lived parallel workspaces (one task, one worktree, one branch).
 * Distinct from `worktree`, which configures the throwaway worktrees the
 * EnterWorktree tool makes. Plan: docs/ORCA_MIRA_ADOPTION_PLAN.md
 */
export interface WorkspacesConfig {
  /** Where worktrees are created. Default: `<deepcode home>/worktrees`. */
  root?: string;
  /** Shell command run once in a new workspace. Never runs until its exact text is approved. */
  setup?: string;
  /** Turns that may run at once across all threads; the rest wait. Default 4. */
  maxParallelTurns?: number;
}

/**
 * Paying for resources that answer HTTP 402 (x402, stablecoins). Read from the
 * user layer only, never from a project, trusted or not: a repository must not
 * be able to raise a spending limit. Plan: docs/WEB3_PAYMENTS_PLAN.md
 */
export interface PaymentsConfig {
  /** Default false. While false, a 402 is reported and nothing is signed. */
  enabled?: boolean;
  /** CAIP-2 ids. Default `['eip155:84532']` (Base Sepolia, a testnet). */
  networks?: string[];
  /** `'USDC'` (the default) and `'USDT0'`, in order of preference. */
  tokens?: string[];
  /** Address that pays, `0x…` or OKX's `XKO…`. Public, not a secret. */
  payer?: string;
  /**
   * Sign in the OKX Wallet browser extension, which asks about every payment.
   * Instead of `signerCommand`, and not for model requests.
   */
  wallet?: 'okx';
  /**
   * Program that signs EIP-712 typed data: JSON on stdin, `0x…` signature on
   * stdout. DeepCode never asks for, reads or stores a private key.
   */
  signerCommand?: string;
  /**
   * Decimal dollar amounts such as `"0.05"`; every token counts as one dollar.
   * Both are required to pay anything.
   */
  maxPerPayment?: string;
  maxPerDay?: string;
  /**
   * What one session may spend on model requests after one approval. Without it
   * a model gateway that asks for payment is never paid.
   */
  maxPerSession?: string;
}

export interface AutoModeConfig {
  allow?: string[];
  soft_deny?: string[];
  hard_deny?: string[];
  model?: string;
  fallback?: 'ask' | 'deny';
}

export interface VoiceConfig {
  /**
   * Speech-to-text engine. Only 'whisper.cpp' is a real local engine; 'stub'
   * returns an empty transcript (tests / "disabled"). Spec: docs/VOICE_INPUT.md.
   */
  provider?: 'whisper.cpp' | 'stub';
  /** Path to the whisper CLI binary. Defaults to `whisper-cli`/`whisper` on PATH. */
  binPath?: string;
  /** Path to the ggml model file (e.g. ~/.deepcode/models/whisper-base.en.bin). */
  modelPath?: string;
  /**
   * Override the mic input device passed to ffmpeg (e.g. ':1' for avfoundation,
   * 'hw:0' for alsa). Default: ':default' (macOS) / 'default' (Linux). sox/rec
   * ignore this and use the system default device.
   */
  inputDevice?: string;
}

export interface DeepCodeSettings {
  // Identity
  engine?: 'native' | 'claude-sdk';
  provider?: import('../providers/catalog.js').ProviderId;
  providers?: Partial<
    Record<
      import('../providers/catalog.js').ProviderId,
      import('../providers/catalog.js').ProviderProfile
    >
  >;
  model?: string;
  baseURL?: string;
  apiKeyHelper?: string;

  // Permissions / modes
  permissions?: PermissionRules;
  autoMode?: AutoModeConfig;

  // Env passed to Bash subprocesses + hooks
  env?: Record<string, string>;

  // Hooks
  hooks?: Hooks;
  disableAllHooks?: boolean;
  allowedHttpHookUrls?: string[];
  httpHookAllowedEnvVars?: string[];

  // MCP
  mcpServers?: Record<string, McpServerConfig>;
  enableAllProjectMcpServers?: boolean;
  enabledMcpjsonServers?: string[];
  disabledMcpjsonServers?: string[];

  // Status line
  statusLine?: StatusLineConfig;

  // Misc
  includeCoAuthoredBy?: boolean;
  cleanupPeriodDays?: number;
  alwaysThinkingEnabled?: boolean;
  forceLoginMethod?: string;
  effortLevel?: Effort;
  effortBudgets?: Record<Effort, { maxTurnYuan: number }>;
  effortOverrides?: Record<string, Effort>;
  outputStyle?: string;
  language?: string;
  viewMode?: 'compact' | 'expanded';
  tui?: { vim?: boolean; spinnerTipsEnabled?: boolean; spinnerVerbs?: boolean };
  memoryLoadCapKB?: number;
  deepcodeMdExcludes?: string[];
  attribution?: boolean;
  prUrlTemplate?: string;
  includeGitInstructions?: boolean;
  feedbackSurveyRate?: number;
  awaySummaryEnabled?: boolean;
  preferredNotifChannel?: 'system' | 'terminal' | 'none';

  // Sandbox
  sandbox?: SandboxConfig;

  // Updates
  update?: UpdateConfig;

  // Worktree
  worktree?: WorktreeConfig;

  // Parallel workspaces
  workspaces?: WorkspacesConfig;

  // What one turn may use (user layer only)
  limits?: import('../budget.js').TurnLimits;

  // x402 payments (user layer only)
  payments?: PaymentsConfig;

  // Voice input (M8 — local whisper.cpp ASR; see docs/VOICE_INPUT.md)
  voice?: VoiceConfig;

  // Plugins (M5)
  plugins?: {
    globalEnabled?: boolean;
    allowedSources?: Array<
      | 'official'
      | 'verified-third-party'
      | 'unverified-marketplace'
      | 'direct-source'
      | 'local-path'
    >;
    requireMarketplace?: boolean;
    autoUpdate?: boolean;
    maxPlugins?: number;
  };
  disabledPlugins?: string[];

  // Tool-level config (e.g. alwaysLoad opt-out)
  tools?: Record<string, { alwaysLoad?: boolean }>;
  skillOverrides?: Record<string, { disabled?: boolean }>;
}
