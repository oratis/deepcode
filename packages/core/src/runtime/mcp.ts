import type { McpClientHandle } from '../mcp/client.js';
import {
  McpTools,
  type McpConnections,
  type McpInUse,
  type McpSelection,
} from '../mcp/connections.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { RuntimeDiagnostic } from './diagnostic.js';

/** How long a message waits for the servers of its session. */
const SESSION_WAIT_MS = 30_000;

/** The MCP servers a runtime uses, with their tools in its registry. */
export class RuntimeMcp {
  /** What was connected at the last `refresh`. */
  handles: McpClientHandle[] = [];
  /** Tools that are only found with ToolSearch. */
  deferred: string[] = [];
  readonly #tools: McpTools;
  #inUse: McpInUse | undefined;

  constructor(
    tools: ToolRegistry,
    readonly selection: McpSelection,
    readonly connections: McpConnections,
    /**
     * The connections outlive this runtime: a server that takes long is there
     * for a later message. Otherwise this is its only chance, and we wait.
     */
    private readonly kept: boolean,
  ) {
    this.#tools = new McpTools(tools, (name) => selection.use[name]?.alwaysLoad === false);
  }

  /**
   * Connect what isn't connected (any more), and offer the tools there are now.
   * Returns what is new and wrong. Throws if `signal` is aborted.
   */
  async refresh(signal?: AbortSignal): Promise<RuntimeDiagnostic[]> {
    const inUse = await this.connections.use(this.selection.use, {
      signal,
      ...(this.kept && { waitMs: SESSION_WAIT_MS }),
    });
    this.release();
    this.#inUse = inUse;
    this.handles = inUse.handles;
    const { deferred, taken } = this.#tools.sync(inUse.handles);
    this.deferred = deferred;
    const diagnostics = inUse.errors.map(({ serverName, error }): RuntimeDiagnostic => ({
      ...{ source: 'mcp', code: 'mcp_connect_failed', severity: 'warning' },
      message: `MCP server ${serverName}: ${error}`,
    }));
    if (taken.length > 0)
      diagnostics.push({
        ...{ source: 'mcp', code: 'mcp_tool_name_taken', severity: 'warning' },
        message: `Two MCP servers have a tool of the same name, and the first is used: ${taken.join(', ')}`,
      });
    return diagnostics;
  }

  /** The servers may go idle. Their tools stay until they are closed. */
  release(): void {
    this.#inUse?.release();
    this.#inUse = undefined;
  }
}
