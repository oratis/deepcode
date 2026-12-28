import type { RuntimeProfileId } from '@deepcode/core/runtime';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type { ProtocolEvent, ProtocolNotification } from '@deepcode/protocol';
import { enterWorkspace, workspaceVariables } from '@deepcode/core';
import { diagnoseSettings, DirectoryTrustStore, loadSettings } from '@deepcode/core/config';
import { SessionManager } from '@deepcode/core/sessions';

import type { Attempts } from './attempts.js';
import type { AttentionQueue } from './attention.js';
import type { ChangeRequests } from './change-requests.js';
import type { Goals } from './goals.js';
import type { PluginRequests } from './plugin-requests.js';
import type { RewindRequests } from './rewind-requests.js';
import type { SessionMessages } from './session-messages.js';
import type { SessionShells } from './session-shells.js';
import type { usageSummary } from './usage-summary.js';
import { capabilitiesFor } from './capabilities.js';
import { createDefaultTurnExecutor, type PaymentsFactory } from './default-runtime.js';
import { AppServer, type TurnExecutor } from './server.js';
import { SessionMcp } from './session-mcp.js';
import { CanonicalThreadStore } from './store.js';
import { ProtocolLineWriter, serveStdio } from './stdio.js';
import { exportDiagnosticBundle } from './diagnostic-export.js';
import { StructuredLogger } from './structured-logger.js';
import { collectWorkspaceDiff } from './workspace-diff.js';
import type { WorkspaceRequests } from './workspace-requests.js';

export interface AppServerParts {
  home: string;
  profileId?: RuntimeProfileId;
  executor?: TurnExecutor;
  forceFileCredentials?: boolean;
  /**
   * Serve `workspaces/*`. The editor bundle leaves it out: it has no screens
   * for it, and its size budget is tight. Turns there still respect workspaces.
   */
  workspaces?: WorkspaceRequests;
  /** Serve `attempts/*`. Only for a host whose client can compare them. */
  attempts?: Attempts;
  /** Serve `goals/*`. Only for a host whose client shows them: turns begin by themselves. */
  goals?: Goals;
  /** Serve `changes/*`. Editors have their own way to commit and push. */
  changes?: ChangeRequests;
  /** Pass `RewindRequests` to serve `rewind/*`. */
  rewind?: typeof RewindRequests;
  /**
   * Pass `SessionShells` to keep shells open between turns, and to serve
   * `shells/*`. Only for a host that shows them: nothing may run on unseen.
   */
  shells?: typeof SessionShells;
  /**
   * Serve `plugins/*`. Only for a host whose client the user sits at: whoever
   * may install a plugin decides what runs on this computer.
   */
  plugins?: PluginRequests;
  /**
   * Pass `SessionMessages` to let agents write to other sessions. Only for a
   * host whose client shows a turn that nobody began there.
   */
  messages?: typeof SessionMessages;
  /** Pass `AttentionQueue` to serve `attention/*`. Editors have no screen for it either. */
  attention?: typeof AttentionQueue;
  /** Pass `usageSummary` to serve `usage/summary`. */
  usage?: typeof usageSummary;
  /** Pass `runtimePayments` to pay for HTTP 402. Without it a 402 is a plain error. */
  payments?: PaymentsFactory;
  /** The folder with the skills that ship with DeepCode, if this host has it. */
  builtinSkills?: string;
  /** Tools that the client has no way to serve. Read for each turn. */
  deniedTools?: () => string[];
}

export interface RunAppServerOptions extends AppServerParts {
  input: Readable;
  output: Writable;
}

/** The app-server for one client, over standard input and output. */
export async function runAppServer(options: RunAppServerOptions): Promise<void> {
  const writer = new ProtocolLineWriter(options.output);
  const { server, flush } = createAppServer(options, (event) => {
    const notification: ProtocolNotification = { method: 'event', params: event };
    void writer.enqueue(notification);
  });
  try {
    await serveStdio(server, options.input, writer);
  } finally {
    await flush();
  }
}

/** The app-server without a way to reach it: `send` gets its events. */
export function createAppServer(
  options: AppServerParts,
  send: (event: ProtocolEvent) => void,
): { server: AppServer; mcp: SessionMcp; flush: () => Promise<void> } {
  const trustStore = new DirectoryTrustStore({ directory: options.home });
  const logger = new StructuredLogger({ directory: join(options.home, 'logs') });
  const diagnosticsFor = async (cwd: string) =>
    diagnoseSettings({
      cwd,
      directory: options.home,
      trustStatus: await trustStore.statusFor(cwd),
    });
  const sessions = join(options.home, 'sessions');
  const store = new CanonicalThreadStore(join(options.home, 'threads-v1'), sessions);
  const summarize = options.usage;
  const publish = (event: ProtocolEvent): void => {
    logger.recordProtocolEvent(event);
    send(event);
  };
  const shells =
    options.shells &&
    new options.shells((threadId) => publish({ type: 'shells.changed', threadId }));
  const mcp = new SessionMcp(options.home, (threadId) =>
    publish({ type: 'mcp.changed', threadId }),
  );
  const messages = options.messages && new options.messages();
  const server = new AppServer({
    executor:
      options.executor ??
      createDefaultTurnExecutor(options.home, {
        forceFileCredentials: options.forceFileCredentials,
        profileId: options.profileId,
        workspaceVariables: (cwd) => workspaceVariables(options.home, cwd),
        payments: options.payments,
        builtinSkills: options.builtinSkills,
        shells: shells && ((threadId) => shells.of(threadId)),
        mcp: (threadId, cwd) => mcp.of(threadId, cwd),
        mcpServers: (threadId) => mcp.offered(threadId),
        deniedTools: options.deniedTools,
        messages,
        goals: options.goals,
      }),
    store,
    configDiagnostics: diagnosticsFor,
    runtimeCapabilities: (cwd) => capabilitiesFor(cwd, options.home),
    diagnosticExport: async (cwd) => {
      await logger.flush();
      return exportDiagnosticBundle({
        home: options.home,
        cwd,
        config: await diagnosticsFor(cwd),
        logPath: logger.path,
      });
    },
    workspaceDiff: (cwd, scope) => collectWorkspaceDiff(cwd, { ...scope, home: options.home }),
    workspaces: options.workspaces,
    attempts: options.attempts,
    goals: options.goals,
    changes: options.changes,
    rewind: options.rewind && new options.rewind(store, new SessionManager({ root: sessions })),
    shells,
    mcp,
    plugins: options.plugins,
    messages,
    attention: options.attention,
    usage: summarize && (async () => summarize(await store.recorded())),
    enterWorkspace: (cwd) => enterWorkspace(options.home, cwd),
    // One limit for the whole server, so it is the user's to set, not a project's.
    maxParallelTurns: async () =>
      (await loadSettings({ cwd: options.home, directory: options.home })).layers.user?.workspaces
        ?.maxParallelTurns,
    onTrace: (record) => {
      logger.record(
        record,
        record.status === 'error' || record.status === 'failed' ? 'error' : 'info',
      );
    },
    onEvent: publish,
  });
  return { server, mcp, flush: () => logger.flush() };
}
