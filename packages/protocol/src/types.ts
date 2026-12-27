import type { Rewound } from './rewind.js';
import type { McpChangedEvent } from './mcp.js';
import type { TurnSteeredEvent } from './steering.js';
import type { ShellsChangedEvent } from './shells.js';
import type { HostInfo, ThreadOwnerEvent } from './owners.js';

export const PROTOCOL_VERSION = 1 as const;

export type TurnStatus = 'in_progress' | 'completed' | 'interrupted' | 'failed';
export type CompletedItemType =
  | 'user_message'
  | 'assistant_message'
  | 'tool_call'
  | 'tool_result'
  | 'approval'
  | 'ask_user'
  | 'review_finding'
  | 'review_action'
  /**
   * From here on the model gets a summary in place of older messages. Those
   * messages stay in the thread, so a client that ignores this loses nothing.
   */
  | 'compaction'
  /** Old tool output was left out of what the model gets. The items keep it. */
  | 'pruning'
  | 'error';

export interface CompletedItem {
  id: string;
  type: CompletedItemType;
  payload: Record<string, unknown>;
  completedAt: string;
}

/** What requests to one model add up to. */
export interface ModelUsage {
  model: string;
  /** Includes `cacheReadTokens`. */
  inputTokens: number;
  cacheReadTokens: number;
  /** Includes `reasoningTokens`. */
  outputTokens: number;
  reasoningTokens: number;
}

/** What a turn used, sub-agents included. */
export interface TurnUsage {
  models: ModelUsage[];
  /** The last request of the conversation and its answer: about what the context holds. */
  contextTokens: number;
}

export interface TurnSnapshot {
  id: string;
  /** Host-generated correlation id. Optional when reading pre-tracing snapshots. */
  traceId?: string;
  threadId: string;
  status: TurnStatus;
  startedAt: string;
  completedAt?: string;
  items: CompletedItem[];
  /**
   * Set when the turn ends. Absent when no request was made or reported, when
   * the server stopped first, and in turns recorded by earlier versions.
   */
  usage?: TurnUsage;
}

export interface ThreadSnapshot {
  title?: string;
  id: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  turns: TurnSnapshot[];
  /** Turns that a rewind took out, without their items. They were paid for all the same. */
  removedTurns?: TurnSnapshot[];
  rewound?: Rewound;
}

export type DurableProtocolEvent =
  | { type: 'thread.started'; traceId?: string; thread: ThreadSnapshot }
  | { type: 'turn.started'; traceId?: string; threadId: string; turn: TurnSnapshot }
  | {
      type: 'item.completed';
      traceId?: string;
      threadId: string;
      turnId: string;
      item: CompletedItem;
    }
  | { type: 'turn.completed'; traceId?: string; threadId: string; turn: TurnSnapshot }
  | { type: 'turn.interrupted'; traceId?: string; threadId: string; turn: TurnSnapshot }
  | { type: 'turn.failed'; traceId?: string; threadId: string; turn: TurnSnapshot };

export interface ToolStartedEvent {
  type: 'tool.started';
  traceId?: string;
  threadId: string;
  turnId: string;
  itemId: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolCompletedEvent {
  type: 'tool.completed';
  traceId?: string;
  threadId: string;
  turnId: string;
  itemId: string;
  /**
   * `data` is the tool's structured payload (core `ToolResult.data`), passed
   * through verbatim — the server has always serialized the whole result, so
   * declaring it here documents the wire rather than widening it. Clients use
   * it for richer rendering (e.g. Grep/Glob attach `locations`); it is
   * transient and not part of the persisted thread snapshot.
   */
  result: { content: string; isError?: boolean; data?: Record<string, unknown> };
}

export interface UsageUpdatedEvent {
  type: 'usage.updated';
  traceId?: string;
  threadId: string;
  turnId: string;
  usage: {
    /** Absent from servers before 0.7. */
    model?: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
    /** A summary or a sub-agent: it costs, but says nothing about the size of the context. */
    aside?: true;
  };
}

export interface ApprovalRequestedEvent {
  type: 'approval.requested';
  traceId?: string;
  threadId: string;
  turnId: string;
  requestId: string;
  toolName: string;
  reason: string;
  /**
   * The tool call it is about. Absent from earlier servers. A client has not
   * heard of the calls that a sub-agent makes, so it may not know this one.
   */
  itemId?: string;
  /**
   * The permission rule that "always" would store for this project. Absent when
   * the call cannot be allowed for good. Show it, and send it back with the
   * decision: `always` without the same rule allows this one call only.
   */
  rule?: string;
}

export interface UserInputRequestedEvent {
  type: 'user-input.requested';
  traceId?: string;
  threadId: string;
  turnId: string;
  requestId: string;
  question: string;
  options: Array<{ label: string; description: string }>;
  multiSelect?: boolean;
}

export interface TransientDeltaEvent {
  type: 'item.delta';
  traceId?: string;
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

/**
 * A reasoning delta from a model that produces one (DeepSeek's reasoner).
 *
 * Separate from `item.delta` rather than a flag on it: reasoning is not the
 * answer, it is never persisted as a completed item, and a client that doesn't
 * understand it must be able to drop it without accidentally rendering it as
 * assistant text. Gated by the `reasoningDeltas` capability.
 */
export interface ReasoningDeltaEvent {
  type: 'reasoning.delta';
  traceId?: string;
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

/**
 * The needs-me queue changed. A signal, not a payload: clients re-read
 * `attention/list`, so a dropped or reordered event cannot leave a stale
 * approval on screen. Sent only when the `attention` capability is on.
 */
export interface AttentionChangedEvent {
  type: 'attention.changed';
  traceId?: string;
  revision: number;
}

export type TransientProtocolEvent =
  | AttentionChangedEvent
  | ShellsChangedEvent
  | McpChangedEvent
  | ThreadOwnerEvent
  | TurnSteeredEvent
  | TransientDeltaEvent
  | ReasoningDeltaEvent
  | ToolStartedEvent
  | ToolCompletedEvent
  | UsageUpdatedEvent
  | ApprovalRequestedEvent
  | UserInputRequestedEvent;

export type ProtocolEvent = DurableProtocolEvent | TransientProtocolEvent;

export interface InitializeResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  capabilities: {
    threadResume: true;
    turnInterrupt: true;
    completedItemPersistence: true;
    transientDeltas: true;
    structuredToolEvents: true;
    interactiveRequests: true;
    configDiagnostics: boolean;
    diagnosticExport: boolean;
    workspaceDiff: boolean;
    reviewActions: boolean;
    /** Server streams `reasoning.delta` for models that emit reasoning. */
    reasoningDeltas: boolean;
    /**
     * `thread/list`, `thread/fork`, `thread/archive` and `thread/delete` are
     * served. Without these a client has to read the session directory itself,
     * which is how the desktop ended up with two ways to see the same threads —
     * and, for delete, two ways to remove a file the app-server owns.
     */
    threadManagement: boolean;
    /** Journal-backed rename and private snapshot projections. Older servers omit it. */
    sessionJournal?: boolean;
    /**
     * `runtime/capabilities` is served. Distinct from the flags above: those
     * say which protocol features exist, this one says what the runtime will
     * write and what it always stops to ask about.
     */
    runtimeCapabilities: boolean;
    /** `workspaces/*` is served. Servers without it omit the flag. */
    workspaces?: boolean;
    /** `attention/*` is served and `attention.changed` is emitted. */
    attention?: boolean;
    /** `usage/summary` is served. */
    usage?: boolean;
    /** `changes/*` is served, and `workspace/diff` knows `base: 'start'`. */
    changes?: boolean;
    /** `rewind/*` is served. */
    rewind?: boolean;
    /**
     * Shells stay open between turns, `shells/*` is served and `shells.changed`
     * is emitted. Without it they end with the turn that opened them.
     */
    shells?: boolean;
    /** `mcp/*` is served and `mcp.changed` is emitted. */
    mcp?: boolean;
    /** `turn/steer` is served and `turn.steered` is emitted. */
    steering?: boolean;
    /**
     * The host has several clients. A running turn answers to one of them,
     * `thread/claim` is served and `thread.owner` is emitted.
     */
    owners?: boolean;
  };
  /** With `capabilities.owners`. */
  host?: HostInfo;
}

/**
 * What the runtime may write, and which actions always need a human.
 *
 * Deliberately not folded into `InitializeResult.capabilities`. That object
 * answers "which protocol methods work"; this one answers "what is this
 * runtime allowed to do to my machine". Keeping them apart is what stops the
 * next field from landing in the wrong one.
 */
export interface RuntimeCapabilitiesResult {
  writeScope: string[];
  confirmationRequired: string[];
  sandbox: { mode: string; effective: boolean };
  permissions: {
    mode: string;
    fileContract: 'absent' | 'loaded' | 'invalid';
    ruleCounts: { allow: number; ask: number; deny: number };
  };
  ledger: { enabled: boolean; path: string };
  modules: Record<string, 'enabled' | 'disabled'>;
}

export type ConfigLayerName = 'user' | 'project' | 'local' | 'override';

export interface ConfigDiagnosticsResult {
  cwd: string;
  trustStatus: 'trusted' | 'plan-only' | 'untrusted';
  layers: Array<{
    layer: ConfigLayerName;
    path: string;
    present: boolean;
    trusted: boolean;
  }>;
  provenance: Record<string, { layer: ConfigLayerName; path: string }>;
  gated: string[];
  issues: Array<{
    severity: 'info' | 'warning' | 'error';
    code: string;
    message: string;
    pointer?: string;
    source?: { layer: ConfigLayerName; path: string };
  }>;
}

export interface DiagnosticExportResult {
  path: string;
  generatedAt: string;
  recordCount: number;
}

export type WorkspaceFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted';
export type WorkspaceDiffLineKind = 'context' | 'addition' | 'deletion';

export interface WorkspaceDiffLine {
  kind: WorkspaceDiffLineKind;
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface WorkspaceDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: WorkspaceDiffLine[];
}

export interface WorkspaceDiffFile {
  path: string;
  previousPath?: string;
  status: WorkspaceFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  hunks: WorkspaceDiffHunk[];
}

export interface WorkspaceDiffResult {
  repository: boolean;
  /** `start` is where the work on this branch began. */
  base: 'HEAD' | 'start' | 'empty' | null;
  files: WorkspaceDiffFile[];
  truncated: boolean;
  /** The top folder of the checkout, where every path starts. */
  root?: string;
  /** What a commit could add now, whatever `base` is. */
  uncommitted?: UncommittedFile[];
}

/** What to compare the working tree with, and optionally which files only. */
export interface WorkspaceDiffParams {
  threadId: string;
  /** Default `HEAD`. Where nothing is known about the start, `HEAD` is used too. */
  base?: 'HEAD' | 'start';
  /** For the files whose diff was left out of a large result. */
  paths?: string[];
}

export interface UncommittedFile {
  path: string;
  previousPath?: string;
  status: WorkspaceFileStatus;
  /**
   * Different once the file is; `changes/commit` wants it back. Absent for another
   * repository inside this one, which can't be committed here.
   */
  version?: string;
}

export interface ChangesRemote {
  name: string;
  /** Where a push goes, without credentials. Absent if DeepCode can't push there. */
  address?: string;
  host?: string;
  /** `owner/name`, if the address has that form. */
  repository?: string;
  /** This branch there, as last seen. Absent if it was never pushed or fetched. */
  tip?: string;
  /** Commits here that are not there, and the other way round. */
  ahead: number;
  behind: number;
  defaultBranch?: string;
}

export interface ChangesStatusResult {
  repository: boolean;
  /** Absent while no branch is checked out. */
  branch?: string;
  /** Absent before the first commit. */
  head?: string;
  start?: { commit: string; ref?: string };
  /** Commits since `start`, newest first and at most 50; `ahead` counts them all. */
  commits: Array<{ id: string; subject: string }>;
  ahead: number;
  /** The first one is where the branch belongs. */
  remotes: ChangesRemote[];
  /** Hooks of this repository that DeepCode does not run. */
  skippedHooks: string[];
  /** Why DeepCode won't do it here. */
  refused: { commit?: string; push?: string };
}

// What the user confirms names what the user saw. The server refuses if that is
// no longer so, which is why none of these fields is optional.

export interface ChangesCommitParams {
  threadId: string;
  branch: string;
  /** The commit it goes on top of; '' for the first one. */
  head: string;
  message: string;
  files: Array<{ path: string; version: string }>;
}

export interface ChangesCommitResult {
  commit: string;
  warning?: string;
}

export interface ChangesPushParams {
  threadId: string;
  branch: string;
  commit: string;
  remote: string;
  address: string;
}

export interface GitHubPullRequest {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  repository: string;
  base: string;
}

export interface GitHubCheck {
  id: string;
  name: string;
  state: 'pending' | 'passed' | 'failed' | 'skipped';
  url?: string;
  summary?: string;
  /** Whether `changes/check-log` has something to read. */
  log: boolean;
}

export interface ChangesGitHubResult {
  pullRequest?: GitHubPullRequest;
  /** Where a pull request can go. A fork's original comes first. */
  targets: Array<{ repository: string; defaultBranch: string }>;
  template?: string;
  /** The commit the checks ran on, and the repository they belong to. */
  commit?: string;
  repository: string;
  checks: GitHubCheck[];
}

export interface ChangesPullRequestParams {
  threadId: string;
  remote: string;
  branch: string;
  commit: string;
  /** One of `targets`, and a branch there. */
  repository: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface ReviewFindingPayload {
  findingId: string;
  title: string;
  body: string;
  path: string;
  startLine: number;
  endLine: number;
  priority: 0 | 1 | 2 | 3;
  replacement?: string;
}

export type ReviewActionRequest =
  | { kind: 'apply'; findingIds: string[] }
  | { kind: 'revert'; sourceActionId: string; findingIds: string[] };

export type ReviewActionPayload = ReviewActionRequest & { actionId: string };

/** A thread as it appears in a list — enough to render a picker, no turns. */
export interface ThreadListEntry {
  id: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  /** First user message, truncated — absent for a thread with no turns yet. */
  title?: string;
  turnCount: number;
  archived?: boolean;
}

export interface ThreadListResult {
  threads: ThreadListEntry[];
}

export type ProtocolMethod =
  | 'initialize'
  | 'runtime/capabilities'
  | 'config/diagnostics'
  | 'diagnostics/export'
  | 'workspace/diff'
  | 'review/apply'
  | 'review/revert'
  | 'thread/rename'
  | 'session/snapshots'
  | 'thread/start'
  | 'thread/read'
  | 'thread/resume'
  | 'thread/list'
  | 'thread/fork'
  | 'thread/archive'
  | 'thread/delete'
  | 'thread/claim'
  | 'turn/start'
  | 'turn/interrupt'
  | 'turn/steer'
  | 'approval/respond'
  | 'user-input/respond'
  | 'workspaces/list'
  | 'workspaces/create'
  | 'workspaces/status'
  | 'workspaces/archive'
  | 'attention/list'
  | 'attention/ack'
  | 'usage/summary'
  | 'changes/status'
  | 'changes/commit'
  | 'changes/push'
  | 'changes/github'
  | 'changes/pull-request'
  | 'changes/check-log'
  | 'rewind/plan'
  | 'rewind/apply'
  | 'rewind/undo'
  | 'shells/list'
  | 'shells/close'
  | 'mcp/list'
  | 'mcp/reconnect';

export interface ProtocolRequest {
  id: string | number;
  method: ProtocolMethod;
  params: Record<string, unknown>;
}

export interface ProtocolResponse {
  id: string | number | null;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface ProtocolNotification {
  method: 'event';
  params: ProtocolEvent;
}

export interface SessionSnapshotEntry {
  seq: number;
  capturedAtMs: number;
  reason: string;
  hash: string;
  content: string;
}
