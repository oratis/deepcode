import { allClausesExcluded, PORT_BLOCK, type ToolHandler } from '@deepcode/core';

/** Tools that hand a `command` to a shell. */
const COMMAND_TOOLS = new Set(['Bash', 'ShellRun']);

/**
 * Give shell commands the workspace's variables.
 *
 * One app-server runs turns for many workspaces, so its own environment cannot
 * carry them. They are exported in front of the command after the permission
 * policy has judged the command itself; approval prompts, hooks and the ledger
 * show what the model wrote. A command whose every part the user excluded from
 * the sandbox is left alone, since a prefix would put it back inside.
 */
export function withWorkspaceVariables(
  tools: ToolHandler[],
  variables: Record<string, string>,
  excludedCommands: string[] = [],
): ToolHandler[] {
  const assignments = Object.entries(variables).map(
    ([name, value]) => `${name}='${value.replaceAll("'", `'\\''`)}'`,
  );
  return tools.map((tool) =>
    COMMAND_TOOLS.has(tool.name)
      ? {
          ...tool,
          execute: (input, context) => {
            const { command } = input;
            const untouched =
              typeof command !== 'string' ||
              !command ||
              (excludedCommands.length > 0 && allClausesExcluded(command, excludedCommands));
            return tool.execute(
              untouched
                ? input
                : { ...input, command: `export ${assignments.join(' ')}; ${command}` },
              context,
            );
          },
        }
      : tool,
  );
}

export function workspacePrompt({ DEEPCODE_PORT: port }: Record<string, string>): string {
  return (
    'You are in a workspace: a separate Git worktree on its own branch, next to others.' +
    (port
      ? ` Start servers only on ports ${port}-${Number(port) + PORT_BLOCK - 1}, which are reserved for it; $DEEPCODE_PORT holds the first.`
      : '')
  );
}
