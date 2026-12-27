// MCP servers that stay connected between the turns of a session.
// Decision: docs/adr/0011-session-mcp-connections.md

import { sep } from 'node:path';

import type { McpServerConfig } from '@deepcode/core/config';
import { DirectoryTrustStore, gateUntrustedSettings, loadSettings } from '@deepcode/core/config';
import { McpConnections, pickTransportKind, selectMcpServers } from '@deepcode/core/mcp';
import { collectPluginContributions } from '@deepcode/core/plugins';
import {
  ProtocolInvariantError,
  type McpListResult,
  type McpServer,
  type ProtocolRequest,
} from '@deepcode/protocol';

import { requiredId, requiredString } from './request-params.js';

const IDLE_MS = 30 * 60_000;

interface Configured {
  use: Record<string, McpServerConfig>;
  servers: McpServer[];
}

export class SessionMcp {
  readonly #sessions = new Map<string, { cwd: string; connections: McpConnections }>();
  readonly #offered = new Map<string, Record<string, McpServerConfig>>();

  constructor(
    /** The DeepCode data directory. */
    private readonly directory: string,
    private readonly changed: (threadId: string) => void,
  ) {}

  /**
   * Servers that the client brings for this session. In memory only, since they
   * can have secrets in them. Not reachable from the protocol: a server runs
   * outside the sandbox, and only the program that started us may ask for one.
   */
  offer(threadId: string, servers: Record<string, McpServerConfig>): void {
    this.#offered.set(threadId, servers);
  }

  offered(threadId: string): Record<string, McpServerConfig> | undefined {
    return this.#offered.get(threadId);
  }

  /** For a turn of this session. */
  of(threadId: string, cwd: string): McpConnections {
    let session = this.#sessions.get(threadId);
    if (!session) {
      const connections = new McpConnections({
        ...{ cwd, directory: this.directory, idleMs: IDLE_MS },
        onChange: () => this.changed(threadId),
      });
      session = { cwd, connections };
      this.#sessions.set(threadId, session);
    }
    return session.connections;
  }

  async handle(
    { method, params }: ProtocolRequest,
    cwdOf: (threadId: string) => Promise<string>,
  ): Promise<McpListResult> {
    if (method === 'mcp/list' && params.threadId === undefined)
      return { servers: (await this.#configured(requiredString(params, 'cwd'))).servers };
    const threadId = requiredId(params, 'threadId');
    const cwd = await cwdOf(threadId);
    const { use, servers } = await this.#configured(cwd, this.offered(threadId));
    if (method === 'mcp/reconnect') {
      const name = requiredString(params, 'server');
      const config = Object.hasOwn(use, name) ? use[name] : undefined;
      if (!config) throw new ProtocolInvariantError(`There is no MCP server "${name}" to connect.`);
      try {
        await this.of(threadId, cwd).reconnect(name, config);
      } catch (error) {
        throw new ProtocolInvariantError((error as Error).message);
      }
    }
    const live = this.#sessions.get(threadId)?.connections.list() ?? [];
    const states = new Map(live.map((status) => [status.name, status]));
    return {
      servers: servers.map((server) => {
        const now = server.state === 'idle' ? states.get(server.name) : undefined;
        if (!now) return server;
        const { state, tools, error, output } = now;
        return {
          ...server,
          state: state === 'closed' ? 'idle' : state,
          ...(state === 'connected' && { tools }),
          ...(error !== undefined && { error }),
          ...(output && { output }),
        };
      }),
    };
  }

  /** As a turn in this folder would see it, and what it would leave out. */
  async #configured(cwd: string, offered?: Record<string, McpServerConfig>): Promise<Configured> {
    const { directory } = this;
    const loaded = await loadSettings({ cwd, directory });
    const trust = await new DirectoryTrustStore({ directory }).statusFor(cwd);
    const { settings } = gateUntrustedSettings(loaded, trust);
    const contributed =
      settings.plugins?.globalEnabled === false
        ? {}
        : (await collectPluginContributions({ directory, disabled: settings.disabledPlugins }))
            .mcpServers;
    const { use, off, plugins } = selectMcpServers(settings, contributed, offered);
    const all: Record<string, McpServerConfig> = {
      ...contributed,
      ...settings.mcpServers,
      ...offered,
    };
    const row = (name: string, config: McpServerConfig, state: McpServer['state']): McpServer => ({
      ...{ name, source: plugins.includes(name) ? 'plugin' : 'settings', state },
      transport: pickTransportKind(config) ?? undefined,
    });
    const servers = Object.entries(all).map(([name, config]) =>
      row(name, config, off.includes(name) ? 'off' : 'idle'),
    );
    for (const [name, config] of Object.entries(loaded.merged.mcpServers ?? {}))
      if (!Object.hasOwn(all, name)) servers.push(row(name, config, 'untrusted'));
    return { use, servers };
  }

  /** The session is gone. */
  async forget(threadId: string): Promise<void> {
    const session = this.#sessions.get(threadId);
    this.#sessions.delete(threadId);
    this.#offered.delete(threadId);
    await session?.connections.close();
  }

  /** Nothing may run in this folder any more, whichever session it belongs to. */
  async leave(folder: string): Promise<void> {
    const inside = [...this.#sessions].filter(
      ([, { cwd }]) => cwd === folder || cwd.startsWith(folder + sep),
    );
    await Promise.all(inside.map(([threadId]) => this.forget(threadId)));
  }

  async close(): Promise<void> {
    await Promise.all([...this.#sessions.keys()].map((threadId) => this.forget(threadId)));
  }
}
