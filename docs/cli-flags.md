# `deepcode` CLI Flags Reference

> **Status**: M2 — parser implemented + most surfaces wired. Some flags are placeholders that will land in later milestones (each marked below).

## Synopsis

```bash
deepcode                                # interactive REPL
deepcode -p "<prompt>"                  # headless one-shot          [M8]
deepcode --resume [<id>]                # resume session             [M3]
deepcode --continue                     # most-recent session        [M3]
deepcode doctor                         # diagnostic checks
deepcode upgrade                        # CLI self-update
deepcode workspace <cmd>                # parallel workspaces, see workspaces.md
deepcode plugins <cmd>                  # inspect, install, update, see plugins.md
deepcode web [--port <n>]               # your sessions in a browser, see web.md
deepcode web --port <n> --remote <name> # also let paired phones answer, through your tunnel
deepcode web pair | devices | forget <id>|all   # pair a phone, list them, take access back
deepcode acp                            # an agent for editors, see acp.md
```

## Action triggers

| Flag                     | Effect                                                                                                   | Milestone |
| ------------------------ | -------------------------------------------------------------------------------------------------------- | --------- |
| `-h`, `--help`           | Print usage                                                                                              | M2 ✅     |
| `-v`, `--version`        | Print version                                                                                            | M2 ✅     |
| `doctor`                 | Health check (runtime, credentials, config provenance/trust/issues)                                      | M2 ✅     |
| `upgrade`                | Print `npm i -g @oratis/deepcode@latest` hint                                                            | M2 ✅     |
| `requests [<id>] [<n>]`  | What was sent to the model, `--json` ([guide](conversations.md))                                         | ✅        |
| `sessions [<id>]`        | Whether each session can be read and continued, `--json` ([guide](conversations.md#check-your-sessions)) | ✅        |
| `sessions import <id>`   | Take one over from DeepCode 0.4 or earlier; `--dry-run` only shows what it would do                      | ✅        |
| `payments status`        | x402 payment settings, limits and use ([guide](web3-payments.md))                                        | ✅        |
| `payments history [n]`   | The latest payments; both take `--json`                                                                  | ✅        |
| `plugins <cmd>`          | `list`, `inspect`, `install`, `update`, `rollback`, `uninstall`, `new`, `test` ([guide](plugins.md))     | ✅        |
| `web [--port <n>]`       | Your sessions in a browser, until Ctrl+C ([guide](web.md))                                               | ✅        |
| `acp`                    | Agent Client Protocol over stdio, for editors ([guide](acp.md))                                          | ✅        |
| `-p`, `--print <prompt>` | Headless one-shot                                                                                        | M8        |

## Session shaping

| Flag              | Effect                                      | Milestone |
| ----------------- | ------------------------------------------- | --------- |
| `--resume [<id>]` | Resume session by ID, or pick interactively | M3        |
| `--continue`      | Continue most-recent session                | M3        |
| `--fork-session`  | Branch from current session, leave original | M3        |

## Mode

| Flag                       | Effect                                                                        | Milestone                               |
| -------------------------- | ----------------------------------------------------------------------------- | --------------------------------------- |
| `--mode <name>`            | `default` / `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypassPermissions` | M2 ✅ (REPL respects), M3 (enforcement) |
| `--permission-mode <name>` | Alias for `--mode` (Claude Code parity)                                       | M2 ✅                                   |
| `--bare`                   | No plugins / MCP / skills — just kernel + tools                               | M5                                      |

## Model & effort

| Flag                 | Effect                                                                                                      | Milestone |
| -------------------- | ----------------------------------------------------------------------------------------------------------- | --------- |
| `--model <id>`       | `deepseek-chat` \| `deepseek-flash` \| `deepseek-v4-pro`                                                    | M2 ✅     |
| `--effort <tier>`    | `low` \| `medium` \| `high` \| `xhigh` \| `max`                                                             | M2 ✅     |
| `--max-turns <n>`    | Cap agent loop turns                                                                                        | M2 ✅     |
| `--token-budget <n>` | Cap the tokens of each turn, sub-agents included ([guide](background-work.md#a-token-budget-for-each-turn)) | ✅        |

## System prompt

| Flag                                 | Effect                        | Milestone                          |
| ------------------------------------ | ----------------------------- | ---------------------------------- |
| `--system-prompt "<text>"`           | Replace default system prompt | M2 parser ✅; agent integration M3 |
| `--append-system-prompt "<text>"`    | Append to default             | M3                                 |
| `--append-system-prompt-file <path>` | Append from a file            | M3                                 |

## Tool whitelisting

| Flag                      | Effect                                                                      | Milestone |
| ------------------------- | --------------------------------------------------------------------------- | --------- |
| `--allowedTools "A,B,C"`  | Only these of the built-in tools. Tools of MCP servers stay                 | ✅        |
| `--disallowedTools "A,B"` | Without these tools, also ones of MCP servers (`mcp__github__create_issue`) | ✅        |

## Headless / CI (`-p` only)

| Flag                                      | Effect                               | Milestone |
| ----------------------------------------- | ------------------------------------ | --------- |
| `--output-format text\|json\|stream-json` | Output shape                         | M8        |
| `--json-schema <path>`                    | Enforce final-output JSON schema     | M8        |
| `--include-partial-messages`              | Stream partial deltas as JSON events | M8        |
| `--verbose`                               | Print LLM / tool call traces         | M3        |

## `deepcode workspace`

Everything after `workspace` belongs to the command, so global flags go before
it. Full guide: [workspaces.md](workspaces.md).

| Command                                            | Effect                                             |
| -------------------------------------------------- | -------------------------------------------------- |
| `create [<name>] [--from <ref>] [--branch <name>]` | New worktree on a new branch                       |
| `list [--all]`                                     | Workspaces; `--all` includes archived ones         |
| `status [<id\|name>]`                              | Uncommitted files and commits since the base       |
| `archive <id\|name>`                               | Remove a clean worktree; the branch is kept        |
| `setup [<id\|name>] [--trust <hash>]`              | Review, approve or run the configured setup script |

`--json` works with all of them.

## Overrides

| Flag                          | Effect                                           | Milestone                           |
| ----------------------------- | ------------------------------------------------ | ----------------------------------- |
| `--settings <path>`           | Override settings.json discovery                 | M2 parser ✅; loader integration M3 |
| `--agents <dir>`              | Override sub-agents dir                          | M4                                  |
| `--mcp-config <path>`         | Override MCP server config                       | M3                                  |
| `--plugin-dir <dir>`          | Mount a local plugin dir                         | M5                                  |
| `--plugin-url <gh:user/repo>` | Mount a remote plugin                            | M5                                  |
| `--no-plugins`                | Disable all plugins for this run, also with `-p` | ✅                                  |
| `--strict`                    | Strict mode (no hooks)                           | M5                                  |

## Configuration discovery order

1. `~/.deepcode/settings.json` — user-level
2. `<project>/.deepcode/settings.json` — project-level (commits to git)
3. `<project>/.deepcode/settings.local.json` — local override (gitignore'd)

Later layers override earlier ones (deep-merge for objects, arrays replace). So a project's
`permissions.allow` replaces yours. `permissions.alwaysAllow`, which "always" answers are added to,
comes on top of whichever `allow` applies.

## Credentials discovery order

1. What `apiKeyHelper` from settings.json prints. It runs before each request to the model, for at
   most 10 seconds. If it fails or prints nothing, the next source is used
2. `DEEPSEEK_API_KEY`, then `DEEPSEEK_AUTH_TOKEN` environment variables
3. A key in `~/.deepcode/credentials.json` (chmod 600)
4. macOS Keychain (service=`deepcode`, account=`deepseek-api-key`)

On macOS the CLI stores the key in the Keychain and removes the one in the file; the desktop app
writes the file. So the key saved last is the one used. Kimi and GLM use their environment variable,
then their own entry under `providers` in the file. See [multi-model.md](multi-model.md).

## Status line

`statusLine` in your settings names a command whose first line of output the CLI
shows above each prompt:

```json
{
  "statusLine": { "type": "command", "command": "~/.deepcode/statusline.sh" }
}
```

It runs in the session's folder and gets the session as JSON on its standard input:

```json
{
  "session_id": "…",
  "model": "deepseek-chat",
  "cwd": "/repo",
  "mode": "default",
  "effort": "medium",
  "version": "0.7.0",
  "output_style": "concise"
}
```

- It has two seconds. If it takes longer or fails, there is no line; what it started is stopped too.
- Colors are left out, and so is everything after 200 characters.
- What you type while it runs is not lost.
- Like a hook, it runs outside the sandbox with your rights. One from a project's settings runs only
  if you [trust the folder](security-model.md).

The desktop app, VS Code and `deepcode -p` do not run it.

## Exit codes

| Code | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| `0`  | Success                                                                                      |
| `1`  | General error (uncaught)                                                                     |
| `2`  | Unknown flag / bad argument                                                                  |
| `3`  | API / provider error (network, auth, no credentials)                                         |
| `4`  | `--max-turns` reached, or the token budget used up                                           |
| `5`  | Aborted by signal (SIGINT / SIGTERM)                                                         |
| `6`  | Unattended run stopped: a call needed approval and the job set `onApprovalRequired: "abort"` |

These match `apps/cli/src/headless.ts`, which owns the contract. An earlier
version of this table listed codes 3–5 as reserved with different meanings; the
implementation and `docs/quickstart.md` were always the accurate pair.

## Environment variables

| Variable                | Effect                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`      | API key fallback (used if Keychain/file empty)                                                                         |
| `DEEPSEEK_AUTH_TOKEN`   | Bearer token (takes precedence over API key)                                                                           |
| `DEEPCODE_HOME`         | Data directory for the app-server and workspaces. The CLI's settings, plugins and scheduled jobs stay in `~/.deepcode` |
| `DEEPCODE_SESSIONS_DIR` | Override `~/.deepcode/sessions/`                                                                                       |
| `DEEPCODE_EFFORT_LEVEL` | Default effort (overrides settings, beneath `--effort`), also for `-p` and the app-server                              |
