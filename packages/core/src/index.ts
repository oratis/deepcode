// What the clients of DeepCode use of core, and nothing else: `pnpm lint` fails
// for a name that nothing outside of core needs. Inside, modules import each other.
// So a client cannot reach a tool, a server or a sandbox past the one place that
// asks the permission rules. Docs: docs/core-api.md

// The string `deepcode --version`, `--help`, `/upgrade` and `/bug` all print.
// Kept in lockstep with apps/cli/package.json by scripts/version-consistency.test.ts,
// and rewritten from the tag by .github/workflows/release.yml at publish time —
// before this it stayed at 0.1.0 while the CLI shipped as 0.1.6.
export const VERSION = '0.6.1';

// Types
export type * from './types.js';

// Providers
export {
  EFFORT_PARAMS,
  estimateCost,
  type Provider,
  type ProviderResult,
  type ProviderRunOpts,
  type ProviderUsage,
} from './providers/index.js';

export {
  ConfiguredProvider,
  resolveProviderConnection,
  defaultModel,
  validateEndpoint,
  isBuiltinProvider,
  ModelCatalog,
  PROVIDERS,
  validModelId,
} from './providers/index.js';

// Tools
export {
  WriteTool,
  BashTool,
  RestoreReviewActionTool,
  readTodos,
  ToolRegistry,
  BUILTIN_TOOLS,
  presentToolCall,
  readResultCard,
  readToolLocations,
  toolResultBlock,
  type ReviewFinding,
} from './tools/index.js';

// Sessions
export {
  SessionManager,
  defaultSessionsDir,
  recordedSteps,
  rebuildRequest,
  planImport,
  inspectSession,
  inspectSessions,
  type SessionReport,
  type RecordedStep,
  type SessionMeta,
  type Snapshot,
} from './sessions/index.js';

export { replaceFile } from './sessions/lease.js';
export { stillRuns, thisProcess, withLock, type ProcessId } from './process-lock.js';

// Agent loop
export { runAgent } from './agent.js';
export type { RunAgentOptions, RunAgentResult, TranscriptEntry } from './agent.js';
export { TokenBudget, type TurnLimits } from './budget.js';

// Settings and permissions
export {
  loadSettings,
  writeSettings,
  settingsPaths,
  appendAllowMatcher,
  gateUntrustedSettings,
  HookTrustStore,
  allowRuleFor,
  evaluatePermission,
  matchRule,
  type DeepCodeSettings,
  type PermissionRules,
  type LoadedSettings,
  type McpServerConfig,
  type SandboxMode,
} from './config/index.js';

// File contract — permission rules for paths
export {
  evaluatePath,
  normalizeContractPath,
  fileContractPaths,
  loadFileContract,
  RECOMMENDED_FILE_CONTRACT,
  type ContractAction,
  contractGovernedTools,
  fileContractWarnings,
} from './config/index.js';

// Credentials
export { CredentialsStore, redact, type Credentials } from './credentials/index.js';

// Modes
export { isPermissiveMode } from './modes/index.js';

// Hooks
export { HookDispatcher } from './hooks/index.js';

// Memory
export { rememberFact } from './memory/index.js';

// The answer of the permission rules
export { runStatusLine, type DispatchVerdict } from './harness/index.js';

// Long conversations
export { applyCompaction, compact, type Compaction } from './compaction/index.js';
export { applyPruning, type Pruning } from './compaction/prune.js';
export { MessageInbox, type TurnInbox } from './inbox.js';

// Persistent shells
export { ShellRegistry } from './shell/index.js';

export type { ApprovalCallback } from './agent.js';

// Runtime safety policy shared by non-interactive hosts.
export { effectivePermissions, RuntimeHost } from './runtime/index.js';

// Skills
export { loadSkills } from './skills/index.js';

// Sandbox modes. Commands get their sandbox from the execution service.
export {
  allClausesExcluded,
  withAdditionalWritableDirs,
  SANDBOX_MODES,
  resolveSandboxMode,
  describeSandboxMode,
  withSandboxMode,
} from './sandbox/index.js';

// MCP connections, and `mcp serve`
export {
  McpConnections,
  selectMcpServers,
  buildMcpGate,
  serveMcpOverStdio,
  mcpServableTools,
  getMcpPrompt,
  mcpPromptCommands,
  resolveMcpPromptInvocation,
  type McpClientHandle,
  type ServeMcpStdioOpts,
  type McpElicitHandler,
} from './mcp/index.js';

// Plugins
export {
  discoverPlugins,
  collectPluginContributions,
  computeSourceHash,
  saveTrustState,
  listPlugins,
  preparePlugin,
  preparePluginUpdate,
  rollbackPlugin,
  uninstallPlugin,
  isPluginName,
  PluginProgram,
  pluginToolName,
  describePermission,
  type PluginManifest,
  type PluginCandidate,
  type PluginPermission,
} from './plugins/index.js';

export { DirectoryTrustStore, diagnoseSettings, type DirectoryTrustState } from './config/index.js';

// Background tasks
export { TaskManager, type TaskRunHandle, type CreateTaskSpec } from './tasks/manager.js';

// Voice input
export {
  WhisperCppProvider,
  detectVoice,
  detectRecorder,
  recordToWav,
  type VoiceStatus,
} from './voice/index.js';

// Parallel workspaces — long-lived worktrees, one per task (ADR 0004)
export {
  WorkspaceManager,
  WorkspaceError,
  PORT_BLOCK,
  enterWorkspace,
  findRepository,
  repositoryFolders,
  workspaceVariables,
  reviewSetup,
  approveSetup,
  type WorkspaceRecord,
} from './workspaces/index.js';

// The user's review of the agent's work, commits, pushes and pull requests (ADR 0007)
export {
  ChangeManager,
  openCheckout,
  startingPoint,
  uncommittedFiles,
  type Checkout,
} from './changes/index.js';

// Undo exactly what recorded changes did, and nothing else (ADR 0008)
export { planRollbackOf, type RollbackPlan } from './changes/rollback.js';

// Scrubbed environment for spawning `git` against an explicit cwd (strips
// inherited GIT_* so a leaked GIT_DIR can't redirect the call).
export { visible, visibleLine } from './util/visible.js';
export { gitSpawnEnv } from './util/git-env.js';
export { computeLineDiff, type DiffLine } from './util/diff.js';

// The launchd agent for scheduled jobs
export { installPlist, uninstallPlist, launchdPlistPath } from './launchd/index.js';

// Scheduled jobs
export {
  updateCronStore,
  beginCronTick,
  claimCronJob,
  finishCronJob,
  describeLastRun,
  describeSchedule,
  jobProblem,
  addCronJob,
  removeCronJob,
  listCronJobs,
  resolveUnattendedApproval,
  describeClamp,
  resolveTriggerMode,
  tightenPermissions,
  tightenSandbox,
  type CronJob,
  type UnattendedApprovalPolicy,
} from './cron/index.js';

// Keybindings
export { DEFAULT_KEYBINDINGS, loadKeybindings, saveKeybindings } from './keybindings/index.js';

// System reminders
export { withoutReminders } from './reminders/index.js';

// Sub-agents (.deepcode/agents)
export { loadSubAgents } from './sub-agents/index.js';

// Slash commands of your own (.deepcode/commands)
export { loadSlashCommands, findCustomCommand, expandCommandBody } from './slash-commands/index.js';

// Change ledger
export {
  FileLedger,
  LEDGER_KINDS,
  findLedgerRecord,
  ledgerPath,
  readProjectLedger,
  renderLedgerMarkdown,
  type LedgerKind,
  type LedgerRecord,
  type LedgerSink,
  type NewLedgerRecord,
} from './ledger/index.js';

// Shows what an undo does, and asks
export {
  applyWithCeremony,
  renderApplyPresentation,
  type ApplyConfirm,
} from './runtime/apply-ceremony.js';
export { planRollback } from './ledger/rollback.js';

// What a runtime can do
export { isAlwaysConfirmed, buildRuntimeCapabilities } from './runtime/capabilities.js';

// Payments for resources that answer HTTP 402 (docs/web3-payments.md)
export {
  formatUsdc,
  PaymentLedger,
  paymentAsset,
  PAYMENT_ACTION,
  resolvePaymentPolicy,
  runtimePayments,
  type PaymentEntry,
  type PaymentState,
  type RuntimePayments,
} from './payments/index.js';

// Combo — a finished thread as the draft of a skill
export { distillSkill } from './skills/index.js';

export { ToolExecutionService, ToolExecutionBinding } from './runtime/tool-execution.js';

export { createPluginCapabilityBridge } from './plugins/capability-bridge.js';

export {
  AppBootstrap,
  loadProfileLayers,
  RUNTIME_PROFILES,
  type RuntimeProfileId,
} from './runtime/index.js';
