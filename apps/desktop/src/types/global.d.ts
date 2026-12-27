// Canonical renderer types. Window.deepcode is installed at runtime by
// src/lib/window-shim.ts (which uses Tauri's invoke() under the hood).

import type {
  AttemptsKeepParams,
  AttemptsKeepResult,
  AttemptsReadParams,
  AttemptsReadResult,
  AttemptsStartParams,
  AttemptsStartResult,
  AttentionListResult,
  ConfigDiagnosticsResult,
  GoalResult,
  GoalsCloseParams,
  GoalsParams,
  GoalsStartParams,
  Job,
  JobParams,
  JobsOutputResult,
  McpListParams,
  McpReconnectParams,
  McpServer,
  PluginsInspectParams,
  PluginsInspectResult,
  PluginsListResult,
  UsageSummaryResult,
  WorkspaceArchiveResult,
  WorkspaceCreateParams,
  WorkspaceRecord,
  WorkspaceStatusResult,
} from '@deepcode/protocol';
import type {
  DesktopProtocolAgent,
  OptionalCapabilities,
  ThreadActivity,
} from '../lib/protocol-agent.js';

export interface SessionListEntry {
  id: string;
  title?: string;
  cwd: string;
  updatedAt: string;
  model?: string;
  /** Why it cannot be read. Such a session can only be named, and not opened. */
  problem?: string;
}

export interface SkillRow {
  name: string;
  description: string;
  source: 'builtin' | 'user' | 'project' | 'plugin';
  path: string;
}

export interface DeepCodeAPI {
  version: () => Promise<string>;
  /** Features this app-server may or may not serve. Hide the entry when it does not. */
  capabilities: () => Promise<OptionalCapabilities>;
  creds: {
    load: () => Promise<{ hasKey: boolean; baseURL?: string }>;
    save: (args: { apiKey: string; baseURL?: string }) => Promise<boolean>;
  };
  settings: {
    load: () => Promise<Record<string, unknown>>;
    diagnostics: (args: { cwd: string }) => Promise<ConfigDiagnosticsResult>;
  };
  sessions: {
    list: (args?: { limit?: number }) => Promise<SessionListEntry[]>;
    /**
     * Resumes the protocol thread and returns its snapshot. `history` remains
     * the canonical message projection for legacy threads that have no items.
     * `activity` is present while the thread has a turn running.
     */
    resume: (args: { id: string }) => Promise<{
      history: unknown[];
      sessionId: string;
      thread?: unknown;
      activity?: ThreadActivity;
    }>;
    /** Move a thread out of the listing. Reversible on disk. */
    archive: (args: { id: string }) => Promise<void>;
    /** Start a new thread from a copy of this one. Both use the same folder. */
    fork: (args: { id: string }) => Promise<{ id: string }>;
    /** Go back to before a message. Only when `capabilities().rewind`. */
    rewind: DesktopProtocolAgent['rewind'];
    /** Irreversibly drop a thread and everything it owns. */
    delete: (args: { id: string }) => Promise<void>;
  };
  /** Only when `capabilities().workspaces`. */
  workspaces: {
    list: () => Promise<WorkspaceRecord[]>;
    create: (args: WorkspaceCreateParams) => Promise<WorkspaceRecord>;
    status: (args: { workspaceId: string }) => Promise<WorkspaceStatusResult>;
    /** Removes a clean worktree and keeps its branch; rejects with the reason otherwise. */
    archive: (args: { workspaceId: string }) => Promise<WorkspaceArchiveResult>;
  };
  /** One task several times over. Only when `capabilities().attempts`. */
  attempts: {
    start: (args: AttemptsStartParams) => Promise<AttemptsStartResult>;
    read: (args: AttemptsReadParams) => Promise<AttemptsReadResult>;
    /** Puts the others away. Each says if it could not be. */
    keep: (args: AttemptsKeepParams) => Promise<AttemptsKeepResult>;
  };
  /** What a session is to reach, turn after turn. Only when `capabilities().goals`. */
  goals: {
    read: (args: GoalsParams) => Promise<GoalResult>;
    /** From now on, the agent can propose one. */
    draft: (args: GoalsParams) => Promise<GoalResult>;
    /** Also goes on with one that stopped. */
    start: (args: GoalsStartParams) => Promise<GoalResult>;
    stop: (args: GoalsParams) => Promise<GoalResult>;
    close: (args: GoalsCloseParams) => Promise<GoalResult>;
  };
  /** Only when `capabilities().attention`. */
  attention: {
    list: () => Promise<AttentionListResult>;
    /** Clear a finished or failed item. */
    ack: (args: { id: string }) => Promise<void>;
  };
  /** Shells, commands and sub-agents. Only when `capabilities().jobs`. */
  jobs: {
    /** Of every session, oldest first. */
    list: () => Promise<Job[]>;
    output: (args: JobParams) => Promise<JobsOutputResult>;
    /** Ends everything that runs in it. */
    stop: (args: JobParams) => Promise<void>;
  };
  /** What the recorded turns used. Rejects where the server cannot say. */
  usage: () => Promise<UsageSummaryResult>;
  plugins: {
    list: () => Promise<PluginsListResult>;
    /** Gets it, and says what it does. Nothing is installed. */
    inspect: (args: PluginsInspectParams) => Promise<PluginsInspectResult>;
    /** What `inspect` showed last. */
    install: (args: { id: string }) => Promise<PluginsListResult>;
    /** Ends the last look, also while it is still on its way. */
    discard: () => Promise<void>;
    /** To the version before. */
    rollback: (args: { name: string }) => Promise<PluginsListResult>;
    uninstall: (args: { name: string }) => Promise<PluginsListResult>;
  };
  mcp: {
    /** Of a session, or of a folder before it has one. */
    list: (args: McpListParams) => Promise<McpServer[]>;
    /** Resolves once it is under way. */
    reconnect: (args: McpReconnectParams) => Promise<void>;
  };
  skills: {
    list: () => Promise<SkillRow[]>;
    body: (args: { path: string }) => Promise<string>;
  };
  agent: {
    /** Create the thread a new conversation will run in. */
    createSession: (args: { cwd: string }) => Promise<{ sessionId: string }>;
    start: (args: {
      sessionId: string;
      userMessage: string;
      mode?: string;
      model?: string;
      /** 'low' | 'medium' | 'high' | 'xhigh' | 'max' — controls
       *  maxTokens + temperature. Defaults to 'medium'. */
      effort?: string;
    }) => Promise<{ turnId: string }>;
    abort: (args: { turnId: string }) => Promise<boolean>;
    /** Add a message to a running turn; false if it is over. A `steered` event says when
     *  it was read. Only when `capabilities().steering`. */
    steer: (args: { turnId: string; messageId: string; text: string }) => Promise<boolean>;
    /** Resolve an in-flight permission_request event. `always` stores `rule` for
     *  this project; it must be the one the request offered, or the call is only
     *  allowed once. The thread and turn must be the ones that asked. */
    approve: (args: {
      requestId: string;
      decision: 'allow' | 'deny' | 'always';
      rule?: string;
      threadId: string;
      turnId: string;
    }) => Promise<void>;
    /** Resolve an in-flight ask_user event with the chosen option label / text. */
    answer: (args: {
      requestId: string;
      answer: string;
      threadId: string;
      turnId: string;
    }) => Promise<void>;
    /** Agent events for every thread, each naming its own. */
    onEvent: (cb: (e: unknown) => void) => () => void;
  };
  /** Tauri-only: open a URL in the user's default browser. */
  openUrl?: (url: string) => Promise<void>;
}

declare global {
  interface Window {
    deepcode: DeepCodeAPI;
  }
}
export {};
