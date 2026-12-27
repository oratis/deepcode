// Compatibility shim — installs window.deepcode backed by Tauri.
// Keeps the existing React screens working after the Electron → Tauri pivot.
// Canonical type lives in src/types/global.d.ts (DeepCodeAPI).

import type { DeepCodeAPI } from '../types/global.js';
import { loadProjectPath } from './project.js';
import {
  abortProtocolTurn,
  acknowledgeAttention,
  answerProtocolRequest,
  approveProtocolRequest,
  archiveProtocolThread,
  archiveWorkspace,
  createProtocolThread,
  createWorkspace,
  deleteProtocolThread,
  forkProtocolThread,
  getConfigDiagnostics,
  getOptionalCapabilities,
  getUsageSummary,
  getWorkspaceStatus,
  installProtocolAgentEmitter,
  listAttention,
  listMcpServers,
  listJobs,
  readJobOutput,
  stopJob,
  listProtocolThreads,
  listWorkspaces,
  protocolThreadActivity,
  reconnectMcpServer,
  requestAttempts,
  requestGoals,
  requestPlugins,
  requestRewind,
  resumeProtocolThread,
  startProtocolTurn,
  steerProtocolTurn,
} from './protocol-agent.js';
import {
  credentialStatus,
  getAppInfo,
  listSessions,
  listSkills,
  loadSettingsFile,
  openUrl,
  saveCredentials,
  sessionArchive,
  sessionDelete,
  sessionRead,
} from './tauri-api.js';

// In-memory event bus: every agent.start() call ID maps to an array of
// listeners. We fan out stable protocol projections to every listener.
type Listener = (e: unknown) => void;
const listeners: Listener[] = [];

function emitEvent(e: unknown): void {
  for (const l of listeners) {
    try {
      l(e);
    } catch {
      /* listeners are isolated */
    }
  }
}

export function installTauriShim(): void {
  installProtocolAgentEmitter(emitEvent);
  const api: DeepCodeAPI = {
    async version() {
      const info = await getAppInfo();
      return info.version;
    },
    capabilities() {
      return getOptionalCapabilities();
    },
    creds: {
      async load() {
        return credentialStatus();
      },
      async save({ apiKey, baseURL }) {
        await saveCredentials({ apiKey, baseURL });
        return true;
      },
    },
    settings: {
      load() {
        return loadSettingsFile();
      },
      diagnostics({ cwd }) {
        return getConfigDiagnostics(cwd);
      },
    },
    sessions: {
      async list() {
        // The app-server owns the thread index. The Tauri reader stays as a
        // fallback for a sidecar too old to serve thread/list — two readers of
        // the same directory is what this is working away from, not toward.
        const listed = await listProtocolThreads();
        if (listed) {
          return [
            ...listed.threads.map((t) => ({
              id: t.id,
              title: t.title,
              cwd: t.cwd,
              updatedAt: t.updatedAt,
            })),
            ...(listed.unreadable ?? []).map(({ id, reason }) => ({
              id,
              cwd: '',
              updatedAt: '',
              problem: reason,
            })),
          ];
        }
        const rows = await listSessions();
        return rows.map((r) => ({
          id: r.id,
          title: r.title,
          cwd: '',
          updatedAt: new Date(r.updated_at_secs * 1000).toISOString(),
        }));
      },
      // Archive and delete follow list: the app-server owns thread storage and
      // is its single writer, so a renderer removing files through Tauri is
      // reaching around the owner — and for delete that can pull the ground out
      // from under an open writer. The Tauri command stays as the fallback for a
      // sidecar too old to serve the method, same as list.
      async archive({ id }) {
        if (await archiveProtocolThread(id)) return;
        await sessionArchive(id);
      },
      async fork({ id }) {
        return { id: await forkProtocolThread(id) };
      },
      rewind: requestRewind,
      async delete({ id }) {
        if (await deleteProtocolThread(id)) return;
        await sessionDelete(id);
      },
      async resume({ id }) {
        // The snapshot carries every completed item — approvals, ask-user
        // exchanges, errors, review findings. The session projection keeps only
        // the message-bearing ones, so resuming from it silently dropped the
        // rest even though they were on disk.
        let history: unknown[] = [];
        const thread = await resumeProtocolThread(id, async (snapshot) => {
          if (snapshot.turns.some((turn) => turn.items.length > 0)) return;
          const lines = await sessionRead(id);
          history = lines.map((line) => ({
            role: line.role,
            content: line.content,
            timestamp: line.timestamp ?? '',
          }));
        });
        return { history, sessionId: id, thread, activity: protocolThreadActivity(id) };
      },
    },
    workspaces: {
      async list() {
        return (await listWorkspaces()).workspaces;
      },
      create(params) {
        return createWorkspace(params);
      },
      status({ workspaceId }) {
        return getWorkspaceStatus(workspaceId);
      },
      archive({ workspaceId }) {
        return archiveWorkspace(workspaceId);
      },
    },
    attention: {
      list() {
        return listAttention();
      },
      async ack({ id }) {
        await acknowledgeAttention(id);
      },
    },
    jobs: {
      async list() {
        return (await listJobs()).jobs;
      },
      output: readJobOutput,
      async stop(params) {
        await stopJob(params);
      },
    },
    usage: getUsageSummary,
    attempts: {
      start: (params) => requestAttempts('attempts/start', params),
      read: (params) => requestAttempts('attempts/read', params),
      keep: (params) => requestAttempts('attempts/keep', params),
    },
    goals: {
      read: (params) => requestGoals('goals/read', params),
      draft: (params) => requestGoals('goals/draft', params),
      start: (params) => requestGoals('goals/start', params),
      stop: (params) => requestGoals('goals/stop', params),
      close: (params) => requestGoals('goals/close', params),
    },
    plugins: {
      list: () => requestPlugins('plugins/list', {}),
      inspect: (params) => requestPlugins('plugins/inspect', params),
      install: (params) => requestPlugins('plugins/install', params),
      async discard() {
        await requestPlugins('plugins/discard', {});
      },
      rollback: (params) => requestPlugins('plugins/rollback', params),
      uninstall: (params) => requestPlugins('plugins/uninstall', params),
    },
    mcp: {
      async list(params) {
        return (await listMcpServers(params)).servers;
      },
      async reconnect(params) {
        await reconnectMcpServer(params);
      },
    },
    skills: {
      async list() {
        // Built-in (bundled .app resource) + user + project skills via the
        // list_skills Rust command. Project skills need the picked project dir.
        try {
          const cwd = await loadProjectPath();
          return await listSkills(cwd);
        } catch {
          return [];
        }
      },
      async body({ path }: { path: string }) {
        // list_skills already returns each skill's body; find by SKILL.md path.
        try {
          const cwd = await loadProjectPath();
          const found = (await listSkills(cwd)).find((s) => s.path === path);
          return found?.body ?? '';
        } catch {
          return '';
        }
      },
    },
    agent: {
      async createSession({ cwd }) {
        return { sessionId: await createProtocolThread(cwd) };
      },
      async start({ sessionId, userMessage, model, mode, effort }) {
        const { turnId } = await startProtocolTurn({
          threadId: sessionId,
          userMessage,
          model,
          mode,
          effort,
        });
        return { turnId };
      },
      async abort({ turnId }) {
        return abortProtocolTurn(turnId);
      },
      async steer({ turnId, messageId, text }) {
        return steerProtocolTurn(turnId, messageId, text);
      },
      async approve({ requestId, decision, rule, threadId, turnId }) {
        await approveProtocolRequest(requestId, decision, { threadId, turnId }, rule);
      },
      async answer({ requestId, answer, threadId, turnId }) {
        await answerProtocolRequest(requestId, answer, { threadId, turnId });
      },
      onEvent(cb: (e: unknown) => void): () => void {
        listeners.push(cb);
        return () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
    },
    openUrl(url: string) {
      return openUrl(url);
    },
  };
  window.deepcode = api;
}
