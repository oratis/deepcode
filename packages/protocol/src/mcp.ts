// MCP servers of a session: which there are, whether they are connected, and why
// not. Their commands, headers and environment stay on the server's side.

export interface McpServer {
  name: string;
  source: 'settings' | 'plugin';
  transport?: 'stdio' | 'http' | 'sse';
  /**
   * `idle`: it is connected when the session needs it, with the next message.
   * `off`: a setting switches it off. `untrusted`: only the project asks for it,
   * and the user has not trusted the project.
   */
  state: 'off' | 'untrusted' | 'idle' | 'connecting' | 'connected' | 'failed';
  /** How many tools it has. Only while it is connected. */
  tools?: number;
  /** Why it isn't connected. */
  error?: string;
  /** The end of what a server on this computer wrote to stderr. Written by the server. */
  output?: string;
}

/** Of a session, or of a folder before there is one. */
export type McpListParams = { threadId: string } | { cwd: string };

export interface McpListResult {
  servers: McpServer[];
}

export interface McpReconnectParams {
  threadId: string;
  server: string;
}

/**
 * A server of this thread was connected or lost, or has other tools. A signal
 * like `shells.changed`: clients read `mcp/list` again.
 */
export interface McpChangedEvent {
  type: 'mcp.changed';
  traceId?: string;
  threadId: string;
}
