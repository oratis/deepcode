// The MCP servers of a session. They stay connected between its turns, since
// many of them remember something: an open browser, a transaction, a login.
// Decision: docs/adr/0011-session-mcp-connections.md

import type { DeepCodeSettings, McpServerConfig } from '../config/types.js';
import { installToolSearch } from '../tools/tool-search.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolContext, ToolHandler, ToolResult } from '../types.js';
import {
  connectMcpServer,
  McpServerError,
  pickTransportKind,
  unlessAborted,
  type McpClientHandle,
  type McpElicitHandler,
  type McpTransportKind,
} from './client.js';
import { LocalServerTransport } from './local-transport.js';

/** `closed`: it was connected, and is again before the next turn or call. */
export type McpServerState = 'connecting' | 'connected' | 'failed' | 'closed';

export interface McpServerStatus {
  name: string;
  transport?: McpTransportKind;
  state: McpServerState;
  tools: number;
  /** Why it isn't connected. */
  error?: string;
  /** The end of what a local server wrote to stderr. */
  output?: string;
}

export interface McpConnectionsOptions {
  /** Where local servers run. */
  cwd: string;
  /** The DeepCode data directory, for logins. */
  directory?: string;
  /** Or the folder it is in. Default: the user's. */
  home?: string;
  /** Answers questions of a server. Without it servers are told not to ask. */
  elicit?: McpElicitHandler;
  log?: (message: string) => void;
  /** Called after the state or the tools of a server changed. */
  onChange?: () => void;
  /** Close servers that no turn has used for this long. Default: never. */
  idleMs?: number;
  /** For tests. */
  connect?: typeof connectMcpServer;
  connectMs?: number;
}

/** What a turn works with, until `release()`. */
export interface McpInUse {
  /** They stay valid when a server is connected again. */
  handles: McpClientHandle[];
  /** Servers that can't be used, unless the last turn was told the same. */
  errors: Array<{ serverName: string; error: string }>;
  release(): void;
}

/** How long connecting may take. The first start of a server can be a download. */
const CONNECT_MS = 60_000;
/** The same if somebody has to sign in. */
const SIGN_IN_MS = 5 * 60_000;
/** A server that didn't answer in time is left alone for this long. */
const SILENT_MS = 5 * 60_000;
/** A stopped call has to be over soon, and so has its server. */
const STOP_GRACE_MS = 400;

interface Entry {
  name: string;
  config: McpServerConfig;
  /** Different once the configuration is. */
  key: string;
  state: McpServerState;
  error?: string;
  /** What a server that failed wrote to stderr. */
  output?: string;
  /** What was said about it last. The same thing isn't said twice. */
  told?: string;
  /** Not to be tried before that time, unless the user asks. */
  notBefore: number;
  handle?: McpClientHandle;
  connecting?: { done: Promise<void>; stop: AbortController };
  /** Calls that run now. */
  calls: number;
}

const closedText = 'the connection was closed';

export class McpConnections {
  readonly #entries = new Map<string, Entry>();
  readonly #options: McpConnectionsOptions;
  #users = 0;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: McpConnectionsOptions) {
    this.#options = options;
  }

  list(): McpServerStatus[] {
    return [...this.#entries.values()].map((entry) => {
      const { name, config, state, error, handle } = entry;
      const output = state === 'failed' ? entry.output : handle && outputOf(handle);
      const tools = state === 'connected' ? handle!.tools.length : 0;
      return {
        ...{ name, transport: pickTransportKind(config) ?? undefined, state, tools },
        ...(error !== undefined && state !== 'connected' && { error }),
        ...(output && { output }),
      };
    });
  }

  /**
   * Connect to exactly these servers, all at once. The ones that are connected
   * stay so unless their configuration changed; others are closed. A server that
   * takes longer than `waitMs` goes on connecting, for the next turn.
   */
  async use(
    servers: Record<string, McpServerConfig>,
    { signal, waitMs }: { signal?: AbortSignal; waitMs?: number } = {},
  ): Promise<McpInUse> {
    this.#assertOpen();
    this.#users++;
    clearTimeout(this.#idle);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#users--;
      this.#watchIdle();
    };
    try {
      const gone = [...this.#entries.values()].filter(
        ({ name, key }) => !servers[name] || key !== JSON.stringify(servers[name]),
      );
      await Promise.all(gone.map((entry) => this.#remove(entry)));
      const entries = Object.entries(servers).map(([name, config]) => this.#entry(name, config));
      const limit = waitMs === undefined ? undefined : AbortSignal.timeout(waitMs);
      await Promise.all(
        entries.map(async (entry) => {
          if (entry.state === 'connected') return;
          if (!entry.connecting && Date.now() < entry.notBefore) return;
          const waited = [signal, limit].filter((one) => one !== undefined);
          await unlessAborted(
            this.#connect(entry),
            waited.length ? AbortSignal.any(waited) : undefined,
          )
            // Its state tells.
            .catch(() => undefined);
        }),
      );
      signal?.throwIfAborted();
      const errors: McpInUse['errors'] = [];
      for (const entry of entries) {
        const error = {
          connected: undefined,
          connecting: 'it is still connecting, and will be there with a later message',
          failed: entry.error,
          closed: entry.error ?? closedText,
        }[entry.state];
        if (error && error !== entry.told) errors.push({ serverName: entry.name, error });
        entry.told = error;
      }
      const handles = entries
        .filter(({ state }) => state === 'connected')
        .map((entry) => this.#view(entry));
      return { handles, errors, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Connect again, because the user wants to. Resolves once it is under way. */
  async reconnect(name: string, config: McpServerConfig): Promise<void> {
    this.#assertOpen();
    const known = this.#entries.get(name);
    if (known?.calls) throw new Error(`The MCP server "${name}" is working for a turn right now.`);
    if (known && known.key !== JSON.stringify(config)) await this.#remove(known);
    const entry = this.#entry(name, config);
    // The entry stays, so a turn that has its tools can go on with them.
    const { handle } = entry;
    if (handle && !entry.connecting) {
      entry.handle = undefined;
      this.#become(entry, 'closed');
      await handle.close();
    }
    void this.#connect(entry).catch(() => undefined);
    this.#watchIdle();
  }

  /** Done when none of the servers runs any more. They are not connected again. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#idle);
    await this.#closeAll();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('The MCP servers of this session were closed.');
  }

  async #closeAll(): Promise<void> {
    const ends = [...this.#entries.values()].map((entry) => this.#remove(entry));
    const failed = (await Promise.allSettled(ends)).filter((end) => end.status === 'rejected');
    if (failed.length) throw failed[0]!.reason;
  }

  #watchIdle(): void {
    clearTimeout(this.#idle);
    if (this.#users > 0 || this.#closed || this.#options.idleMs === undefined) return;
    this.#idle = setTimeout(() => {
      void this.#closeAll().catch((error: Error) => this.#options.log?.(error.message));
    }, this.#options.idleMs);
    this.#idle.unref();
  }

  #entry(name: string, config: McpServerConfig): Entry {
    let entry = this.#entries.get(name);
    if (!entry) {
      const key = JSON.stringify(config);
      entry = { ...{ name, config, key }, state: 'closed', notBefore: 0, calls: 0 };
      this.#entries.set(name, entry);
    }
    return entry;
  }

  #become(entry: Entry, state: McpServerState, error?: string): void {
    entry.state = state;
    entry.error = error;
    if (this.#entries.get(entry.name) === entry) this.#options.onChange?.();
  }

  /** One attempt at a time, whoever waits for it. */
  #connect(entry: Entry): Promise<void> {
    if (entry.connecting) return entry.connecting.done;
    // Removed meanwhile, or the session was closed: nobody would end it again.
    if (this.#entries.get(entry.name) !== entry) return Promise.reject(new Error(closedText));
    const { name, config } = entry;
    const { cwd, directory, home, elicit, log, connect = connectMcpServer } = this.#options;
    const limitMs = this.#options.connectMs ?? (config.oauth ? SIGN_IN_MS : CONNECT_MS);
    const stop = new AbortController();
    const limit = AbortSignal.timeout(limitMs);
    const attempt = async (): Promise<void> => {
      let lost = false;
      let handle: McpClientHandle | undefined;
      try {
        handle = await connect(name, config, {
          ...{ cwd, directory, home, elicit, log },
          signal: AbortSignal.any([stop.signal, limit]),
          onClosed: () => {
            lost = true;
            if (handle && entry.handle === handle) this.#become(entry, 'closed', lossOf(handle));
          },
          onToolsChanged: () => this.#options.onChange?.(),
        });
        if (stop.signal.aborted) {
          await handle.close();
          throw stop.signal.reason;
        }
        entry.handle = handle;
        if (lost) throw new Error(lossOf(handle));
        entry.notBefore = 0;
        this.#become(entry, 'connected');
      } catch (error) {
        entry.output = error instanceof McpServerError ? error.output : undefined;
        const silent = limit.aborted && !stop.signal.aborted;
        if (silent) entry.notBefore = Date.now() + SILENT_MS;
        const reason = silent
          ? `it did not answer within ${Math.round(limitMs / 1000)} seconds`
          : (error as Error).message;
        this.#become(entry, stop.signal.aborted ? 'closed' : 'failed', reason);
        throw new Error(reason, { cause: error });
      } finally {
        entry.connecting = undefined;
      }
    };
    entry.connecting = { done: Promise.resolve().then(attempt), stop };
    this.#become(entry, 'connecting');
    return entry.connecting.done;
  }

  async #remove(entry: Entry): Promise<void> {
    if (this.#entries.get(entry.name) === entry) this.#entries.delete(entry.name);
    const { connecting, handle } = entry;
    entry.handle = undefined;
    entry.state = 'closed';
    this.#options.onChange?.();
    if (connecting) {
      connecting.stop.abort(new Error(closedText));
      await connecting.done.catch(() => undefined);
    }
    await handle?.close();
  }

  /** The handle a turn gets. What it leads to may be connected again meanwhile. */
  #view(entry: Entry): McpClientHandle {
    const now = (): McpClientHandle => {
      if (!entry.handle) throw new Error(`The MCP server "${entry.name}" is not connected.`);
      return entry.handle;
    };
    const tools = now().tools.map((tool): ToolHandler => ({
      ...tool,
      execute: (input, ctx) => this.#call(entry, tool.name, input, ctx),
    }));
    return {
      serverName: entry.name,
      tools,
      get client() {
        return now().client;
      },
      get transport() {
        return now().transport;
      },
      get transportKind() {
        return now().transportKind;
      },
      get resources() {
        return now().resources;
      },
      get resourceTemplates() {
        return now().resourceTemplates;
      },
      get prompts() {
        return now().prompts;
      },
      close: () => this.#remove(entry),
    };
  }

  async #call(
    entry: Entry,
    tool: string,
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const { name } = entry;
    const failed = (content: string): ToolResult => ({ content, isError: true });
    if (this.#entries.get(name) !== entry)
      return failed(`The MCP server "${name}" was removed or changed during this turn.`);
    // Nothing was sent yet, so connecting again repeats nothing.
    if (entry.state !== 'connected') {
      try {
        await unlessAborted(this.#connect(entry), ctx?.signal);
      } catch (error) {
        return failed(
          `The connection to the MCP server "${name}" was lost, and there is no new one: ${(error as Error).message}`,
        );
      }
    }
    const handle = entry.handle!;
    const handler = handle.tools.find((one) => one.name === tool);
    if (!handler) return failed(`The MCP server "${name}" does not have this tool any more.`);
    entry.calls++;
    try {
      const result = await handler.execute(input, ctx);
      const lost = entry.handle !== handle || entry.state !== 'connected';
      if (!result.isError || !lost || ctx?.signal?.aborted) return result;
      return failed(
        `The connection to the MCP server "${name}" was lost during this call (${entry.error ?? closedText}). The call may have taken effect. Find out before you repeat it.`,
      );
    } finally {
      entry.calls--;
      // The server was told that nobody waits any more, but not every server
      // stops then. One that runs here must not go on changing files.
      if (ctx?.signal?.aborted && entry.handle === handle && entry.calls === 0) {
        const { transport } = handle;
        if (handle.transportKind === 'stdio') {
          if (transport instanceof LocalServerTransport) await transport.close(STOP_GRACE_MS);
          await handle.close();
          this.#become(entry, 'closed', 'a call was stopped');
          entry.told = entry.error;
        }
      }
    }
  }
}

function outputOf({ transport }: McpClientHandle): string {
  return transport instanceof LocalServerTransport ? transport.output : '';
}

function lossOf({ transport }: McpClientHandle): string {
  const ended = transport instanceof LocalServerTransport ? transport.ended : undefined;
  return ended ? `the server ${ended}` : closedText;
}

export interface McpSelection {
  use: Record<string, McpServerConfig>;
  /** Names of servers that are configured but switched off. */
  off: string[];
  /** Names that come from a plugin. Settings win if both have one. */
  plugins: string[];
}

/**
 * The servers that settings, plugins and the client of the session together ask
 * for. The settings can switch off any of them.
 */
export function selectMcpServers(
  settings: DeepCodeSettings,
  fromPlugins: Record<string, McpServerConfig> = {},
  ofSession: Record<string, McpServerConfig> = {},
): McpSelection {
  const own = { ...settings.mcpServers, ...ofSession };
  const only = settings.enabledMcpjsonServers;
  const all = Object.entries({ ...fromPlugins, ...own });
  const isOff = (name: string): boolean =>
    (only !== undefined && !only.includes(name)) ||
    (settings.disabledMcpjsonServers ?? []).includes(name);
  return {
    use: Object.fromEntries(all.filter(([name]) => !isOff(name))),
    off: all.map(([name]) => name).filter(isOff),
    plugins: Object.keys(fromPlugins).filter((name) => !(name in own)),
  };
}

/** Keeps the MCP tools in a registry the same as those of the connected servers. */
export class McpTools {
  #registered = new Map<string, ToolHandler>();

  constructor(
    private readonly registry: ToolRegistry,
    /** Whether the tools of a server are only found with ToolSearch. */
    private readonly deferred: (server: string) => boolean = () => false,
  ) {}

  /** Returns the names that ToolSearch has, and those that were taken already. */
  sync(handles: McpClientHandle[]): { deferred: string[]; taken: string[] } {
    const { registry } = this;
    const found = new Set([...this.#registered.keys()].filter((name) => registry.get(name)));
    for (const name of this.#registered.keys()) registry.unregister(name);
    this.#registered.clear();
    const later: ToolHandler[] = [];
    const taken: string[] = [];
    for (const { serverName, tools } of handles) {
      for (const tool of tools) {
        // Two servers can end up with the same name: `a__b` with `c`, `a` with `b__c`.
        if (this.#registered.has(tool.name) || registry.get(tool.name)) {
          taken.push(tool.name);
          continue;
        }
        this.#registered.set(tool.name, tool);
        // What was found once stays found.
        if (this.deferred(serverName) && !found.has(tool.name)) later.push(tool);
        else registry.register(tool);
      }
    }
    registry.unregister('ToolSearch');
    const deferred = installToolSearch(
      registry,
      later.map((tool) => ({
        ...{ name: tool.name, description: tool.definition.description },
        expand: () => tool,
      })),
    );
    return { deferred, taken };
  }
}
