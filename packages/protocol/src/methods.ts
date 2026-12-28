// What each request takes and gives back. The one place that says so: the
// clients, the SDK and the list of known methods all follow from it.

import type {
  AttemptsKeepParams,
  AttemptsKeepResult,
  AttemptsReadParams,
  AttemptsReadResult,
  AttemptsStartParams,
  AttemptsStartResult,
} from './attempts.js';
import type { AttentionListResult } from './attention.js';
import type { GoalResult, GoalsCloseParams, GoalsParams, GoalsStartParams } from './goals.js';
import type { McpListParams, McpListResult, McpReconnectParams } from './mcp.js';
import type { PluginsInspectParams, PluginsInspectResult, PluginsListResult } from './plugins.js';
import type { ThreadClaimResult } from './owners.js';
import type {
  RewindApplyParams,
  RewindConflicts,
  RewindPlanResult,
  RewindResult,
  RewindUndoParams,
} from './rewind.js';
import type {
  JobParams,
  JobsListParams,
  JobsListResult,
  JobsOutputResult,
  JobsStopResult,
} from './jobs.js';
import type { TurnSteerParams, TurnSteerResult } from './steering.js';
import type {
  ChangesCommitParams,
  ChangesCommitResult,
  ChangesGitHubResult,
  ChangesPullRequestParams,
  ChangesPushParams,
  ChangesStatusResult,
  ConfigDiagnosticsResult,
  DiagnosticExportResult,
  InitializeResult,
  RuntimeCapabilitiesResult,
  SessionSnapshotEntry,
  ThreadListResult,
  ThreadSnapshot,
  TurnSnapshot,
  WorkspaceDiffParams,
  WorkspaceDiffResult,
} from './types.js';
import type { UsageSummaryResult } from './usage.js';
import type {
  WorkspaceArchiveResult,
  WorkspaceCreateParams,
  WorkspaceListResult,
  WorkspaceRecord,
  WorkspaceStatusResult,
} from './workspaces.js';

/** What the user says, and how DeepCode goes about it. The settings fill in the rest. */
export interface TurnInput {
  text: string;
  model?: string;
  effort?: string;
  mode?: string;
}

/** `always` also stores the rule for the project. */
export type ApprovalDecision = 'allow' | 'deny' | 'always';

interface OfThread {
  threadId: string;
}
interface OfTurn extends OfThread {
  turnId: string;
}
interface Interaction extends OfTurn {
  requestId: string;
}
type Nothing = Record<string, never>;

export interface ProtocolMethods {
  initialize: { params: Nothing; result: InitializeResult };
  'runtime/capabilities': { params: { cwd: string }; result: RuntimeCapabilitiesResult };
  'config/diagnostics': { params: { cwd: string }; result: ConfigDiagnosticsResult };
  'diagnostics/export': { params: { cwd: string }; result: DiagnosticExportResult };
  'workspace/diff': { params: WorkspaceDiffParams; result: WorkspaceDiffResult };
  'review/apply': { params: OfThread & { findingIds: string[] }; result: TurnSnapshot };
  'review/revert': { params: OfThread & { actionId: string }; result: TurnSnapshot };
  'thread/start': { params: { cwd: string }; result: ThreadSnapshot };
  /** Null if there is no such thread. */
  'thread/read': { params: OfThread; result: ThreadSnapshot | null };
  'thread/resume': { params: OfThread; result: ThreadSnapshot };
  'thread/list': { params: Nothing; result: ThreadListResult };
  'thread/fork': { params: OfThread; result: ThreadSnapshot };
  'thread/rename': { params: OfThread & { title: string }; result: { renamed: true } };
  'thread/archive': { params: OfThread; result: { archived: boolean } };
  'thread/delete': { params: OfThread; result: { deleted: boolean } };
  'thread/claim': { params: OfThread; result: ThreadClaimResult };
  'session/snapshots': { params: OfThread & { path: string }; result: SessionSnapshotEntry[] };
  'turn/start': { params: OfThread & { input: TurnInput }; result: TurnSnapshot };
  'turn/interrupt': { params: OfTurn; result: { interrupted: boolean } };
  'turn/steer': { params: TurnSteerParams; result: TurnSteerResult };
  'approval/respond': {
    params: Interaction & {
      decision: ApprovalDecision;
      /** The one that was asked with, for `always`. */
      rule?: string;
    };
    result: { accepted: true };
  };
  'user-input/respond': { params: Interaction & { answer: string }; result: { accepted: true } };
  'workspaces/list': { params: Nothing; result: WorkspaceListResult };
  'workspaces/create': { params: WorkspaceCreateParams; result: WorkspaceRecord };
  'workspaces/status': { params: { workspaceId: string }; result: WorkspaceStatusResult };
  'workspaces/archive': { params: { workspaceId: string }; result: WorkspaceArchiveResult };
  'attempts/start': { params: AttemptsStartParams; result: AttemptsStartResult };
  'attempts/read': { params: AttemptsReadParams; result: AttemptsReadResult };
  'attempts/keep': { params: AttemptsKeepParams; result: AttemptsKeepResult };
  'goals/read': { params: GoalsParams; result: GoalResult };
  /** From now on, the agent of the session can propose a spec. */
  'goals/draft': { params: GoalsParams; result: GoalResult };
  'goals/start': { params: GoalsStartParams; result: GoalResult };
  'goals/stop': { params: GoalsParams; result: GoalResult };
  'goals/close': { params: GoalsCloseParams; result: GoalResult };
  'attention/list': { params: Nothing; result: AttentionListResult };
  'attention/ack': { params: { id: string }; result: { acknowledged: true } };
  'usage/summary': { params: Nothing; result: UsageSummaryResult };
  'changes/status': { params: OfThread; result: ChangesStatusResult };
  'changes/commit': { params: ChangesCommitParams; result: ChangesCommitResult };
  'changes/push': { params: ChangesPushParams; result: { commit: string } };
  'changes/github': { params: OfThread & { remote: string }; result: ChangesGitHubResult };
  'changes/pull-request': {
    params: ChangesPullRequestParams;
    result: { number: number; url: string };
  };
  'changes/check-log': {
    params: OfThread & { remote: string; repository: string; checkId: string };
    result: { text: string; shortened: boolean };
  };
  'rewind/plan': { params: OfTurn; result: RewindPlanResult };
  'rewind/apply': { params: RewindApplyParams; result: RewindResult };
  'rewind/undo': { params: RewindUndoParams; result: RewindResult | RewindConflicts };
  'jobs/list': { params: JobsListParams; result: JobsListResult };
  'jobs/output': { params: JobParams; result: JobsOutputResult };
  'jobs/stop': { params: JobParams; result: JobsStopResult };
  'mcp/list': { params: McpListParams; result: McpListResult };
  'mcp/reconnect': { params: McpReconnectParams; result: McpListResult };
  'plugins/list': { params: Nothing; result: PluginsListResult };
  'plugins/inspect': { params: PluginsInspectParams; result: PluginsInspectResult };
  'plugins/install': { params: { id: string }; result: PluginsListResult };
  /** Of what is being looked at, or fetched for that. */
  'plugins/discard': { params: Nothing; result: { discarded: true } };
  'plugins/rollback': { params: { name: string }; result: PluginsListResult };
  'plugins/uninstall': { params: { name: string }; result: PluginsListResult };
}

export type ProtocolMethod = keyof ProtocolMethods;
export type ProtocolResult<M extends ProtocolMethod> = ProtocolMethods[M]['result'];
/** The parameters, which can be left out where a method has none. */
export type ProtocolArguments<M extends ProtocolMethod> =
  Nothing extends ProtocolMethods[M]['params']
    ? [params?: ProtocolMethods[M]['params']]
    : [params: ProtocolMethods[M]['params']];
/** Something that sends a request, whatever is in between. */
export type ProtocolRequester = <M extends ProtocolMethod>(
  method: M,
  ...params: ProtocolArguments<M>
) => Promise<ProtocolResult<M>>;
