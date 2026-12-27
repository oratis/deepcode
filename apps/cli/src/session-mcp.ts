// The MCP servers of a terminal session, and what `/mcp` says about them.
// Decision: docs/adr/0011-session-mcp-connections.md

import {
  McpTools,
  mcpPromptCommands,
  type McpClientHandle,
  type McpConnections,
  type McpSelection,
  type ToolRegistry,
} from '@deepcode/core';

/** How long a message waits for servers. One that takes longer is there for the next. */
const WAIT_MS = 30_000;
/** So many tools of a server are named. */
const MAX_NAMES = 6;

const MARKS = { connected: '●', connecting: '…', failed: '✕', closed: '○' };

export class SessionMcp {
  /** What was connected at the last `refresh`. */
  handles: McpClientHandle[] = [];
  readonly #tools: McpTools;
  #deferred = 0;

  constructor(
    registry: ToolRegistry,
    private readonly selection: McpSelection,
    private readonly connections: McpConnections,
  ) {
    const later = (name: string): boolean => selection.use[name]?.alwaysLoad === false;
    this.#tools = new McpTools(registry, later);
  }

  /**
   * Connect what isn't connected (any more), and offer the agent the tools there
   * are now. Returns what is new and wrong, one line each.
   */
  async refresh(signal?: AbortSignal): Promise<string[]> {
    const { use } = this.selection;
    const { handles, errors } = await this.connections.use(use, { signal, waitMs: WAIT_MS });
    this.handles = handles;
    const { deferred, taken } = this.#tools.sync(handles);
    this.#deferred = deferred.length;
    return [
      ...errors.map(({ serverName, error }) => `MCP server ${serverName}: ${error} (see /mcp)`),
      ...taken.map((name) => `Two MCP servers have a tool "${name}". The first one is used.`),
    ];
  }

  /** What there is to work with, for the start of a session. */
  summary(): string[] {
    const { handles } = this;
    if (handles.length === 0) return [];
    const count = (of: (handle: McpClientHandle) => unknown[]): number =>
      handles.reduce((sum, handle) => sum + of(handle).length, 0);
    const prompts = mcpPromptCommands(handles).map(({ command }) => command);
    const parts = [
      `${count(({ tools }) => tools) - this.#deferred} tools`,
      this.#deferred > 0 && `${this.#deferred} deferred behind ToolSearch`,
      count(({ resources }) => resources) > 0 && `${count(({ resources }) => resources)} resources`,
      prompts.length > 0 && `${prompts.length} prompts`,
    ].filter(Boolean);
    return [
      `MCP: ${handles.length} server(s) connected (${parts.join(', ')})`,
      ...(prompts.length > 0 ? [`MCP prompts: ${prompts.join(', ')}`] : []),
    ];
  }

  /** `/mcp` */
  describe(): string[] {
    const { selection } = this;
    const states = new Map(this.connections.list().map((status) => [status.name, status]));
    const names = Object.keys(selection.use);
    if (names.length + selection.off.length === 0) {
      return [
        'No MCP servers configured.',
        '',
        'Add servers in settings.json under "mcpServers". Example:',
        '  { "mcpServers": { "filesystem": { "command": "npx",',
        '      "args": ["@modelcontextprotocol/server-filesystem", "/tmp"] } } }',
      ];
    }
    const lines = [`MCP servers (${names.length + selection.off.length}):`];
    for (const name of names) {
      const { state, tools, error, output } = states.get(name) ?? { state: 'closed', tools: 0 };
      const from = selection.plugins.includes(name) ? '  (from a plugin)' : '';
      const detail =
        state === 'connected' ? `${tools} tools` : [state, error].filter(Boolean).join(': ');
      lines.push(`  ${MARKS[state]} ${name}  ·  ${detail}${from}`);
      if (state === 'connected') {
        const listed = this.handles.find(({ serverName }) => serverName === name)?.tools ?? [];
        for (const tool of listed.slice(0, MAX_NAMES)) lines.push(`     - ${tool.name}`);
        if (listed.length > MAX_NAMES) lines.push(`     … and ${listed.length - MAX_NAMES} more`);
      } else if (output) {
        for (const line of output.split(/\r?\n/).slice(-MAX_NAMES)) lines.push(`     ${line}`);
      }
    }
    for (const name of selection.off) lines.push(`  ○ ${name}  ·  switched off in settings.json`);
    lines.push('', 'Connect one again with `/mcp reconnect <name>`.');
    return lines;
  }

  /** `/mcp reconnect <name>` */
  async reconnect(name: string, signal?: AbortSignal): Promise<string[]> {
    const { use, off } = this.selection;
    if (off.includes(name)) return [`"${name}" is switched off in settings.json.`];
    if (!Object.hasOwn(use, name))
      return [`There is no MCP server "${name}". Run /mcp to list them.`];
    await this.connections.reconnect(name, use[name]!);
    const problems = await this.refresh(signal);
    const now = this.connections.list().find((status) => status.name === name);
    return now?.state === 'connected'
      ? [`Connected to ${name} (${now.tools} tools).`]
      : [...problems, ...(now?.output ? now.output.split(/\r?\n/).slice(-MAX_NAMES) : [])];
  }

  close(): Promise<void> {
    return this.connections.close();
  }
}
