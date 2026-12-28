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
  + Runs on PostToolUse (Edit): sh "$DEEPCODE_PLUGIN_ROOT/format.sh"

Update word-tools? [y/N]
```

DeepCode reads this list from the files of the plugin, by the same rules by which it later loads them. It is not a description by the author.

| It says                                                                        | What that means                                                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Runs its own program                                                           | The program runs in a sandbox of its own: it sees its own folder, not your files, and has no network.              |
| The program can ask to read files, change files, run commands, fetch web pages | Such a request goes through your permission rules, like a tool call of the agent. What is not listed is refused.   |
| Gives the model the tool …                                                     | The model can call it, by your permission rules as `plugin__<plugin>__<tool>`. The program does the work.          |
| Runs on `PreToolUse`, `Stop`, …                                                | A [hook](security-model.md). Its command goes through your permission rules, in the sandbox.                       |
| Starts or contacts a tool server, outside the sandbox                          | An [MCP server](mcp.md). It is a program with the same rights as you, so this is the line to look at most closely. |
| Adds the skill, agent or command                                               | Text that the model reads. It can influence what the agent does, within your permission rules.                     |

In the desktop app, open **Settings → Plugins**. Enter the same address or choose a folder, and press **Look at it**. You get the same list, with **Install** or **Cancel** under it.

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
- The desktop app has a button for each of these under **Settings → Plugins**. `deepcode web` and editors use your plugins, but cannot install any.
- To switch a plugin off without removing it, use the switch in the desktop app, or put its name in `disabledPlugins` in `~/.deepcode/settings.json`.

Changes count from the next session of the CLI, and from the next message elsewhere.

If a file of an installed plugin changes, DeepCode does not load the plugin any more, and says so. To approve the files as they are, install the plugin from its own folder, `~/.deepcode/plugins/<name>`, or press **Look at its files** in the desktop app. Updates still come from where the plugin came from.

## Write one

```bash
deepcode plugins new word-tools
deepcode plugins test word-tools
deepcode plugins test word-tools count_words '{"file":"README.md"}'
deepcode plugins install ./word-tools
```

`new` writes a plugin with one tool. `test` checks the folder as installing would, loads the program and, if you name a tool, calls it, without a model and without installing anything. There are more in [`examples/plugins`](../examples/plugins).

### A tool

List it in `plugin.json`. The model sees this and nothing else, so say when to use it:

```json
{
  "name": "word-tools",
  "version": "1.0.0",
  "permissions": ["read"],
  "contributes": {
    "tools": [
      {
        "name": "count_words",
        "description": "Count the words in a text file.",
        "inputSchema": {
          "type": "object",
          "properties": { "file": { "type": "string" } },
          "required": ["file"]
        }
      }
    ]
  }
}
```

`index.js` exports a function of the same name:

```js
/** @type {import('@oratis/deepcode/plugin').Plugin} */
export default {
  tools: {
    async count_words({ file }, { read }) {
      const words = (await read(file)).split(/\s+/).filter(Boolean);
      return `${file} has ${words.length} words.`;
    },
  },
};
```

It returns text, or `{ content, isError, card }` ([cards](#a-card)). An error that it throws reaches the model with its message. The input is what the model sent; nobody checked that it fits your `inputSchema`.

The second argument is what a tool can do outside its own folder:

|                              | Needs   |                                                                                                            |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `await read(path)`           | `read`  | The text of a file.                                                                                        |
| `await write(path, content)` | `write` | Creates or replaces a file.                                                                                |
| `await run(command)`         | `run`   | Runs a shell command, and returns `{ stdout, stderr, exitCode }`.                                          |
| `await fetch(url)`           | `fetch` | The text of a page.                                                                                        |
| `cwd`                        |         | The folder of the session. Paths start there.                                                              |
| `signal`                     |         | Aborted when the user stops the turn. A tool that has not ended shortly after is stopped with its program. |

- **Each of these is a call of its own**, with the rules, hooks and questions a call of the model has. If the user refuses, it throws. The time the user takes to answer does not count against your tool.
- They work only until your tool returns, so `await` all of them.
- Your own files you can read with `node:fs`. Everything else is out of reach: other files, the network, starting programs.
- The program starts with the first call and serves the next ones, also two at a time. If it crashes, the next call starts it again. Don't rely on what it remembers.
- What you print with `console.log` goes to the log, not to the model.
- In plan mode the tools of plugins are not available.

### A card

A tool can show people a small table in place of its text:

```js
return {
  content: 'lines: 91%\nbranches: 63%',
  card: {
    title: 'Test coverage',
    status: 'warn',
    rows: [
      { label: 'lines', value: '91%', status: 'ok' },
      { label: 'branches', value: '63%', status: 'warn' },
    ],
  },
};
```

The desktop app and the page of `deepcode web` show it in the conversation, also when you open the conversation again. Elsewhere, and in the model's request, there is only `content`, so say everything there. `status` is `ok`, `warn` or `bad`. A card is plain text: up to 40 rows of 200 characters, without links or buttons, and people can always look at what the model got.

### Everything in plugin.json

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
        {
          "matcher": "Edit",
          "hooks": [{ "type": "command", "command": "sh \"$DEEPCODE_PLUGIN_ROOT/format.sh\"" }]
        }
      ]
    },
    "mcpServers": {
      "words": { "command": "node", "args": ["${DEEPCODE_PLUGIN_ROOT}/server.js"] }
    }
  }
}
```

| Field                    | Meaning                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | Letters, digits, `.`, `_` and `-`. Also in front of its skills: `word-tools:count`.                                                                   |
| `version`                | Such as `1.2.0`.                                                                                                                                      |
| `engines.deepcode`       | Which versions of DeepCode it works with: `>=0.6.0`, `^0.6.0`, `>=0.6.0 <1.0.0`. Others refuse to install it.                                         |
| `permissions`            | What its program asks for: `read`, `write`, `run`, `fetch`. List as few as possible, since the user sees them. Without this field it can ask for all. |
| `contributes.tools`      | Tools for the model: `name`, `description` and `inputSchema`. See above.                                                                              |
| `contributes.hooks`      | As `hooks` in the settings, for `command` hooks.                                                                                                      |
| `contributes.mcpServers` | As `mcpServers` in the settings. A server in the user's settings wins over one of the same name.                                                      |

Folders next to it are found by their names: `skills/<name>/SKILL.md`, `agents/<name>.md`, `commands/<name>.md`, and `index.js` is its program. Hooks and servers run in the folder of the session; `DEEPCODE_PLUGIN_ROOT` is the folder of the plugin, for a server only as `${DEEPCODE_PLUGIN_ROOT}` in its settings. A plugin has plain files only, no symbolic links, and brings its dependencies along.
