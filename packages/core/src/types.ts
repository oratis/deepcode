// Shared types for @deepcode/core
// These are DeepCode-internal types — provider-agnostic. Each provider converts
// to/from these (DeepSeekProvider <-> OpenAI shape; future providers <-> their shape).

import type { ResultCard } from './tools/presentation.js';

/**
 * Logical "run mode" of an agent session.
 * Spec: docs/DEVELOPMENT_PLAN.md §3.8
 */
export type Mode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';

/**
 * Effort tier — controls max_tokens / temperature / multi-turn budget.
 * Spec: docs/design/effort-levels.md
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Supported DeepSeek model identifiers.
 *
 * According to https://api-docs.deepseek.com (read 2026-12-25) the API takes
 * `deepseek-flash` and `deepseek-v4-pro`. The other names are out of service;
 * settings and sessions still have them, and `deepseekModel` translates them.
 *
 * Spec: docs/DEVELOPMENT_PLAN.md §3.1
 */
export type DeepSeekModel =
  | 'deepseek-chat' // Flash without thinking
  | 'deepseek-flash'
  | 'deepseek-v4-pro'
  | 'deepseek-reasoner' // Flash
  | 'deepseek-v4-flash'; // Flash

/**
 * Hook event names — 9 events total.
 * Spec: docs/DEVELOPMENT_PLAN.md §3.6
 */
export type HookEvent =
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

/**
 * Hook handler type discriminant.
 * Spec: docs/DEVELOPMENT_PLAN.md §3.6
 */
export type HookHandlerType = 'command' | 'http' | 'mcp_tool' | 'prompt' | 'agent';

// ──────────────────────────────────────────────────────────────────────────
// Content blocks — canonical DeepCode message format
// ──────────────────────────────────────────────────────────────────────────

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
  /** For people. Providers leave it out of the request. */
  card?: ResultCard;
}

export interface ThinkingBlock {
  /** Scope continuation data to the producing model; never replay across providers. */
  provider?: string;
  model?: string;
  type: 'thinking';
  text: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ThinkingBlock;

// ──────────────────────────────────────────────────────────────────────────
// Messages & stored history
// ──────────────────────────────────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant';

export interface StoredMessage {
  role: MessageRole;
  content: ContentBlock[];
  /** ISO8601 wall-clock for the message envelope. */
  timestamp?: string;
}

// ──────────────────────────────────────────────────────────────────────────
// Tools — definition + execution context + result
// ──────────────────────────────────────────────────────────────────────────

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema describing the input shape. */
  inputSchema: Record<string, unknown>;
  /**
   * How clients should present this call. Absent means `generic`.
   *
   * Declared by the tool so every client — desktop, CLI, editor — reads one
   * answer instead of each hardcoding the same tool names. See
   * `tools/presentation.ts`.
   */
  render?: import('./tools/presentation.js').ToolRenderKind;
}

export interface ToolContext {
  /** Working directory for relative path resolution. */
  cwd: string;
  /** Where to write session-scoped artifacts (snapshots, bg task logs, etc.). */
  sessionDir?: string;
  /** Root holding every session, for tools that read past ones. */
  sessionsRoot?: string;
  /** Id of the running session — excluded from its own search results. */
  sessionId?: string;
  /**
   * How far session search may reach. Defaults to the current workspace.
   * Widening it is a user setting, never a tool argument: a scope parameter
   * would let the model consent to reading another project's history on the
   * user's behalf.
   */
  sessionSearchScope?: import('./sessions/search.js').SessionSearchScope;
  /**
   * Shells that outlive one tool call. Absent when the host owns no registry,
   * in which case the shell tools say so instead of silently doing nothing.
   */
  shells?: import('./shell/registry.js').ShellRegistry;
  /** Canonical app-server turn associated with session-scoped mutations. */
  turnId?: string;
  /** Abort signal propagated from the agent loop. */
  signal?: AbortSignal;
  /** Optional platform sandbox config — passed through to Bash tool (M3.5). */
  sandboxConfig?: import('./config/types.js').SandboxConfig;
  /**
   * Path-axis rules, for tools that emit paths the pre-call gate never saw.
   * Grep and Glob adjudicate their search *root* before running and their
   * *results* after; everything else is decided entirely by the dispatcher.
   */
  contract?: import('./config/file-contract.js').FileContract;
  /** Sandbox mode used when `sandboxConfig` names none (hosts: workspace-write). */
  sandboxDefaultMode?: import('./config/types.js').SandboxMode;
  /**
   * Host callback for interactive prompts (AskUserQuestion). Returns undefined
   * in headless mode. Called by the AskUserQuestion tool with the question +
   * options; resolves to the chosen label (or 'Other: <text>' if free input).
   */
  askUser?: (req: {
    question: string;
    options: Array<{ label: string; description: string }>;
    multiSelect?: boolean;
  }) => Promise<string>;
  /**
   * Mutable host state that the EnterPlanMode / ExitPlanMode tools flip. The
   * agent-loop owner reads this after the run and changes the active mode
   * accordingly (plan ⇄ default).
   */
  modeSignal?: { exitPlanMode?: boolean; enterPlanMode?: boolean };
  /**
   * Run a sub-agent (the Task tool). Supplied by the agent loop when sub-agent
   * recursion depth allows; absent in the renderer or at max depth (so a
   * sub-agent can't spawn further sub-agents). Resolves to the sub-agent's
   * final assistant text, and why there is no more of it if it did not finish.
   */
  runSubAgent?: (opts: {
    prompt: string;
    agentType?: string;
    description?: string;
    /** Per-call abort (used by background tasks so TaskStop can cancel one). */
    signal?: AbortSignal;
    /** Hears what the sub-agent says and does. */
    onProgress?: (text: string) => void;
  }) => Promise<{ text: string; turnsUsed: number; agentType: string; unfinished?: string }>;
  /**
   * Active git worktree the agent has entered via EnterWorktree. While set,
   * `cwd` points into the worktree; ExitWorktree reads this to remove the
   * worktree and restore the original cwd. Mutated in place by those tools.
   */
  worktree?: { path: string; branch: string; source: string; originalCwd: string };
  /**
   * Background-task manager (the TaskCreate family + Monitor). Supplied by the
   * agent loop at the top level; absent in sub-agents (so a background task
   * can't spawn more) and in the renderer.
   */
  tasks?: import('./tasks/manager.js').TaskManager;
  /**
   * Present only when the user has turned payments on. A tool that was answered
   * with HTTP 402 may ask for a payment here; policy, approval, limits and the
   * signer are on the other side. Supplied by ToolExecutionService alone.
   */
  payments?: import('./payments/port.js').ToolPayments;
}

export interface ToolResult {
  content: string;
  /** Optional structured payload — used for UI rendering (e.g. diff blocks). */
  data?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolHandler {
  name: string;
  definition: ToolDefinition;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

// ──────────────────────────────────────────────────────────────────────────
// Agent loop events — streamed to UI / persisted to session
// ──────────────────────────────────────────────────────────────────────────

/**
 * Why a run ended. `blocked`: an unattended run needed an approval while
 * configured with `onApprovalRequired: 'abort'`. `budget`: its token budget is
 * used up.
 */
export type StopReason =
  | 'end_turn'
  | 'stop_sequence'
  | 'max_tokens'
  | 'max_turns'
  | 'budget'
  | 'aborted'
  | 'error'
  | 'blocked';

export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; result: ToolResult }
  /** One provider round-trip completed; a user turn may contain many steps. */
  | { type: 'model_step_complete'; step: number; message: StoredMessage }
  /** The whole user turn reached one terminal state. Emitted exactly once. */
  | {
      type: 'turn_complete';
      stopReason: StopReason;
      message?: StoredMessage;
    }
  | {
      type: 'usage';
      /** The model asked, when it is not the one of the run. */
      model?: string;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      /** A summary or a sub-agent: it costs, but says nothing about the size of the context. */
      aside?: true;
    }
  /** The model gets this message of the user, written during the turn, with the next request. */
  | { type: 'user_message'; id: string; text: string }
  /** The model is done, and the turn waits for background tasks it started. */
  | { type: 'waiting'; tasks: number }
  | { type: 'error'; error: string };

/**
 * Result of running ToolDispatcher.evaluate().
 * Spec: docs/design/sandbox-plan-worktree.md §5.1
 */
export interface ToolVerdict {
  allow: boolean;
  reason?: string;
}
