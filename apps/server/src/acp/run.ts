import type { Readable, Writable } from 'node:stream';

import { defaultModel, ModelCatalog, resolveProviderConnection } from '@deepcode/core';
import { CredentialsStore } from '@deepcode/core/credentials';
import { loadWorkspaceConfig, resolveEffort } from '@deepcode/core/runtime';
import type { ProtocolResult } from '@deepcode/protocol';

import { RequestOrder } from '../request-order.js';
import { createAppServer, type AppServerParts } from '../run.js';
import { AcpAgent, type AcpHost } from './agent.js';
import { RpcConnection } from './rpc.js';

export interface RunAcpAgentOptions extends AppServerParts {
  input: Readable;
  output: Writable;
  /** Of DeepCode. */
  version: string;
  /** Ends the agent, and the turns that still run. */
  signal?: AbortSignal;
}

/** The app-server for an editor that speaks the Agent Client Protocol. See docs/acp.md. */
export async function runAcpAgent(options: RunAcpAgentOptions): Promise<void> {
  const { home, version, signal } = options;
  const connection = new RpcConnection(options.input, options.output);
  const { server, mcp, flush } = createAppServer(
    { ...options, profileId: 'acp', deniedTools: () => agent.deniedTools },
    (event) => agent.receive(event),
  );
  const order = new RequestOrder();
  let sequence = 0;
  const settingsOf = async (cwd: string) =>
    (await loadWorkspaceConfig({ cwd, directory: home, profileId: 'acp' })).settings;
  const host: AcpHost = {
    version,
    async request(method, ...[params]) {
      const request = { id: ++sequence, method, params: { ...params } };
      const { result, error } = await order.run(request, () => server.handle(request));
      if (error) throw new Error(error.message);
      return result as ProtocolResult<typeof method>;
    },
    async defaults(cwd) {
      const settings = await settingsOf(cwd);
      const catalog = new ModelCatalog(settings);
      return {
        mode: settings.permissions?.defaultMode ?? 'default',
        model: defaultModel(settings),
        effort: resolveEffort(settings),
        models: catalog.models.map(({ id, provider }) => ({
          ...{ id, provider: catalog.nameOf(provider) },
        })),
        contextWindow: (model) => catalog.contextWindow(model),
      };
    },
    async assertSignedIn(cwd) {
      const forceFile = options.forceFileCredentials;
      const store = new CredentialsStore({ directory: home, forceFile });
      await resolveProviderConnection({ settings: await settingsOf(cwd), store });
    },
    offerMcp: (threadId, servers) => mcp.offer(threadId, servers),
    leave: (threadId) => mcp.forget(threadId),
  };
  const agent: AcpAgent = new AcpAgent(host, connection);
  const stop = (): void => connection.close();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    await connection.serve(agent);
  } finally {
    signal?.removeEventListener('abort', stop);
    await order.settled();
    await server.shutdown();
    await flush();
  }
}
