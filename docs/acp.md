# DeepCode inside your editor

`deepcode acp` makes DeepCode an agent for editors that speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), such as Zed and the JetBrains IDEs. You talk to it in the agent panel of the editor, and approve its edits there. For VS Code there is also [our own extension](../apps/vscode/README.md).

The editor starts `deepcode acp` itself. You only tell it how.

## Before you start

Install the CLI, and run `deepcode` once in a terminal to enter your API key. The editor never sees the key.

## Zed

Open the settings file and add:

```json
{
  "agent_servers": {
    "DeepCode": {
      "type": "custom",
      "command": "deepcode",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

Or run `agent: open settings`, go to **External Agents**, and choose **Add Agent → Add Custom Agent**. Then start a new thread with DeepCode in the agent panel. `dev: open acp logs` shows what the two say to each other.

## JetBrains IDEs

In the AI Chat tool window, open the menu with the three dots and choose **Add Custom Agent**. That opens `~/.jetbrains/acp.json`. Add DeepCode, with the full path of the command (`which deepcode` prints it):

```json
{
  "agent_servers": {
    "DeepCode": {
      "command": "/full/path/to/deepcode",
      "args": ["acp"],
      "env": {}
    }
  }
}
```

If it can't be started, the editor probably doesn't have `node` in its `PATH`. Add the folder of `node` to `PATH` under `env`.

Other editors with ACP need the same two things: the command `deepcode` and the argument `acp`.

## What works

- **Sessions** are the same as everywhere in DeepCode. The editor can list those of its folder and open one that you began in the terminal or the desktop app.
- **Approvals** show the change or the command, and why DeepCode asks. **Always allow** names the rule it adds to the settings of this project. It is only offered in folders that you have [trusted](security-model.md).
- **Modes**: ask before changes, accept edits, plan only, and whatever your settings start with. Model and effort can be picked too, where the editor has menus for them. A change counts from your next message.
- **Cancel** stops the model, the commands and the open questions of the turn.
- The task list, the thinking of the model and how full the context is are shown if the editor has a place for them.
- **MCP servers** of the editor are used in the session, next to those in your DeepCode settings. If both have one of the same name, the one of the editor is used. `disabledMcpjsonServers` and `enabledMcpjsonServers` in your settings apply to all of them.

Everything else comes from your settings, as in the CLI: permissions, hooks, skills, plugins, budgets.

## What does not

- DeepCode reads and writes the files on disk. It does not see changes that you haven't saved.
- Commands run in DeepCode's [sandbox](security-model.md) and not in a terminal of the editor.
- Pictures and sound in a message are refused. So are sessions with more than one folder.
- Questions with choices need an editor with forms ("elicitation"). In others DeepCode asks in its answer, and you reply with your next message.
- Undo, the changes panel, background jobs and messages into a running turn are in the desktop app and the CLI only.

## Who decides

The editor shows the approvals, so a setting there that allows everything means that DeepCode does everything it asks for. Your own `deny` rules and the sandbox still apply. If the editor closes, the running turn stops, and what was not answered counts as a no.
