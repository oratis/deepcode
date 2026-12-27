# Plugins

A plugin adds skills, commands, agents, hooks, tool servers and programs to DeepCode. It is a folder with a `plugin.json`. Plugins you install are used in the CLI, the desktop app, editors and everything else that runs DeepCode on this computer.

## Install one

```bash
deepcode plugins inspect gh:owner/repo@v1.2.0
deepcode plugins install gh:owner/repo@v1.2.0
```

A plugin can come from GitHub (`gh:owner/repo`, with `@` and a tag or branch if you like), from npm (`package@npm` or `package@1.2.0@npm`), or from a folder (`./my-plugin`).

`install` fetches the plugin, shows everything it does, and asks. Nothing of it runs before you agree, and the install scripts of an npm package never run. For example:

```
word-tools 1.1.0 → 1.2.0
  From: gh:someone/word-tools@v1.2.0

New since the installed version:
  + The program can ask to run commands
  + Runs on PostToolUse (Edit): ./format.sh

Update word-tools? [y/N]
```

DeepCode reads this list from the files of the plugin, by the same rules by which it later loads them. It is not a description by the author.

| It says                                                                        | What that means                                                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Runs its own program                                                           | The program runs in a sandbox of its own: it sees its own folder, not your files, and has no network.              |
| The program can ask to read files, change files, run commands, fetch web pages | Such a request goes through your permission rules, like a tool call of the agent. What is not listed is refused.   |
| Runs on `PreToolUse`, `Stop`, …                                                | A [hook](security-model.md). Its command goes through your permission rules, in the sandbox.                       |
| Starts or contacts a tool server, outside the sandbox                          | An [MCP server](mcp.md). It is a program with the same rights as you, so this is the line to look at most closely. |
| Adds the skill, agent or command                                               | Text that the model reads. It can influence what the agent does, within your permission rules.                     |

In a script there is nobody to ask, so nothing is installed. Add `--yes` if you have looked at the plugin before.

## Update, go back, remove

```bash
deepcode plugins list
deepcode plugins update word-tools
deepcode plugins rollback word-tools
deepcode plugins uninstall word-tools
```

- **Update** looks where the plugin came from and shows what is new. With a tag or version in the source it stays at that one; to move on, install the new one. Plugins never update by themselves.
- A new version replaces the old one as a whole. If it is interrupted, you have the old version, the new one, or none that loads. Never a mix.
- **Rollback** goes back to the version before, once. Doing it again goes forward.
- **Uninstall** removes the approval and the files of both versions.
- To switch a plugin off without removing it, use **Settings → Plugins** in the desktop app, or put its name in `disabledPlugins` in `~/.deepcode/settings.json`.

Changes count from the next session of the CLI, and from the next message elsewhere.

If a file of an installed plugin changes, DeepCode does not load the plugin any more, and says so. Install it again to approve the files as they are.

## What a plugin.json looks like

```json
{
  "name": "word-tools",
  "version": "1.2.0",
  "description": "Counts words",
  "engines": { "deepcode": ">=0.6.0" },
  "permissions": ["read"],
  "contributes": {
    "hooks": {
      "PostToolUse": [
        { "matcher": "Edit", "hooks": [{ "type": "command", "command": "./format.sh" }] }
      ]
    },
    "mcpServers": { "words": { "command": "npx", "args": ["-y", "words-server"] } }
  }
}
```

| Field                    | Meaning                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | Letters, digits, `.`, `_` and `-`. Also in front of its skills: `word-tools:count`.                                                                   |
| `version`                | Such as `1.2.0`.                                                                                                                                      |
| `engines.deepcode`       | Which versions of DeepCode it works with: `>=0.6.0`, `^0.6.0`, `>=0.6.0 <1.0.0`. Others refuse to install it.                                         |
| `permissions`            | What its program asks for: `read`, `write`, `run`, `fetch`. List as few as possible, since the user sees them. Without this field it can ask for all. |
| `contributes.hooks`      | As `hooks` in the settings, for `command` hooks.                                                                                                      |
| `contributes.mcpServers` | As `mcpServers` in the settings. A server in the user's settings wins over one of the same name.                                                      |

Folders next to it are found by their names: `skills/<name>/SKILL.md`, `agents/<name>.md`, `commands/<name>.md`, and `index.js` is its program. A plugin has plain files only, no symbolic links, and brings its dependencies along.
