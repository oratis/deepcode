// The MCP servers of a terminal session, and what `/mcp` says about them.
// Decision: docs/adr/0011-session-mcp-connections.md

import { mcpPromptCommands, type McpClientHandle } from '@deepcode/core';
import type { RuntimeDiagnostic, RuntimeMcp } from '@deepcode/core/runtime';

/** So many tools of a server are named. */
const MAX_NAMES = 6;

const MARKS = { connected: '●', connecting: '…', failed: '✕', closed: '○' };

/** One line each. */
export const describeProblems = (problems: RuntimeDiagnostic[]): string[] =>
  problems.map(({ code, message }) =>
    code === 'mcp_connect_failed' ? `${message} (see /mcp)` : message,
  );

export class SessionMcp {
  constructor(private readonly mcp: RuntimeMcp) {}

  get handles(): McpClientHandle[] {
    return this.mcp.handles;
  }

  async refresh(signal?: AbortSignal): Promise<string[]> {
    return describeProblems(await this.mcp.refresh(signal));
  }

  /** What there is to work with, for the start of a session. */
  summary(): string[] {
    const { handles } = this;
    if (handles.length === 0) return [];
    const count = (of: (handle: McpClientHandle) => unknown[]): number =>
      handles.reduce((sum, handle) => sum + of(handle).length, 0);
    const prompts = mcpPromptCommands(handles).map(({ command }) => command);
    const parts = [
      `${count(({ tools }) => tools) - this.mcp.deferred.length} tools`,
      this.mcp.deferred.length > 0 && `${this.mcp.deferred.length} deferred behind ToolSearch`,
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
    const { selection, connections } = this.mcp;
    const states = new Map(connections.list().map((status) => [status.name, status]));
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
    const { selection, connections } = this.mcp;
    const { use, off } = selection;
    if (off.includes(name)) return [`"${name}" is switched off in settings.json.`];
    if (!Object.hasOwn(use, name))
      return [`There is no MCP server "${name}". Run /mcp to list them.`];
    await connections.reconnect(name, use[name]!);
    const problems = await this.refresh(signal);
    const now = connections.list().find((status) => status.name === name);
    return now?.state === 'connected'
      ? [`Connected to ${name} (${now.tools} tools).`]
      : [...problems, ...(now?.output ? now.output.split(/\r?\n/).slice(-MAX_NAMES) : [])];
  }
}
