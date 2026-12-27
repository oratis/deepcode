# Work in the background

Some things go on without you watching: shells that stay open, tasks that run
next to a turn, scheduled jobs, and MCP servers. Each belongs to somebody, and ends
with them.

| What                                        | Belongs to                 | Ends                                                                   |
| ------------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| A shell the agent opened                    | the session                | when you close it, after 30 idle minutes, or with the session          |
| A task the agent started                    | the turn that started it   | when it is done: the turn waits for it. Stopping the turn stops it too |
| A task you started with `/background` (CLI) | the session                | when it is done, with `/tasks stop <id>`, or with the session          |
| A scheduled run                             | the scheduler that took it | when it is done. See [scheduled jobs](triggers.md#two-schedulers)      |
| An MCP server                               | the session                | with the session. See [MCP servers](mcp.md#how-long-they-stay)         |

Why it works this way: [ADR 0010](adr/0010-owned-background-work.md).

## Open shells

`ShellOpen` gives the agent a shell that keeps its directory, its environment and
what runs in it, such as a development server. In the CLI and the desktop app it
is still there in the next turn. In VS Code, in other editors and with
`deepcode -p` it closes when the turn is over.

The desktop app lists the open shells above the message box, with the last
command in each. In the CLI, `/shells` lists them and `/shells close <id>` closes
one. Closing a shell ends everything in it.

DeepCode also closes a shell

- when you stop a turn that used it. Stopping has to stop all of it, and a shell
  cannot tell which of its programs belongs to which command;
- when the sandbox settings change, so that nothing goes on under the old ones;
- when you go back to before the turn that used it, archive its
  [workspace](workspaces.md#archiving), or delete the session;
- when DeepCode ends, even if it crashes.

The agent is told why, and can open another one. At most 8 are open at once. A
program that detaches itself from its shell, as a daemon does, is not ended.

## Background tasks

With `TaskCreate` the agent hands part of its work to a sub-agent and goes on. If
it is finished before its tasks are, the turn waits, gives it their results, and
lets it finish the answer. When you stop the turn, or it ends in an error, its
tasks have ended before it does.

In the CLI, `/background <prompt>` starts one of your own. It goes on while you
keep chatting. It cannot ask you anything, so calls that need approval are
refused, and `/rewind` does not undo what it changes. `/tasks` lists all tasks of
the session.

At most 4 tasks run at once. Change that in `~/.deepcode/settings.json`:

```json
{ "limits": { "backgroundTasks": 2 } }
```

A sub-agent that runs out of steps or fails is reported to the agent as not
finished, with the reason. Before, its last words passed for a result.

## A token budget for each turn

There is none unless you set one: in the desktop app under **Settings → General →
Tokens per turn**, in the settings file, or for one run of the CLI with
`--token-budget`.

```json
{ "limits": { "tokenBudget": 5000000 } }
```

It counts what is sent and received, including what comes from the cache. A long
turn sends the conversation again with every step, so a budget is larger than it
looks: 100 steps of 50,000 tokens are 5 million. **Settings → Usage** and `/cost`
show what your turns use.

Sub-agents, background tasks and summaries draw on the budget of their turn. A
task you start with `/background` has one of its own, and so has every scheduled
run.

When it is used up the turn stops before the next request and says so. What was
done stays, and your next message goes on with a new budget. `deepcode -p` exits
with code 4. What a request uses is known only when it is over, so a turn can
exceed the budget by the requests that were on their way: usually one, and one
more for each task that is running.

Limits are read from your own settings only, never from a project's, not even
from one you trust. A value that is not a whole number above 0 is an error, not
"no limit".

Not counted: the short requests with which `auto` mode judges a single call.
