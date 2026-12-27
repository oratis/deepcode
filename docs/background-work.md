# Work in the background

Some things go on without you watching: shells that stay open, commands in the
background, tasks that run next to a turn, scheduled jobs, and MCP servers. Each
belongs to somebody, and ends with them.

| What                                        | Belongs to                 | Ends                                                                   |
| ------------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| A shell the agent opened                    | the session                | when you close it, after 30 idle minutes, or with the session          |
| A command the agent runs in the background  | the session                | when it is done, when you stop it, or with the session                 |
| A task the agent started                    | the turn that started it   | when it is done: the turn waits for it. Stopping the turn stops it too |
| A task you started with `/background` (CLI) | the session                | when it is done, with `/tasks stop <id>`, or with the session          |
| A scheduled run                             | the scheduler that took it | when it is done. See [scheduled jobs](triggers.md#two-schedulers)      |
| An MCP server                               | the session                | with the session. See [MCP servers](mcp.md#how-long-they-stay)         |

Why it works this way: [ADR 0010](adr/0010-owned-background-work.md) and
[ADR 0024](adr/0024-background-jobs.md).

## See what is running

**Jobs** in the right-hand rail of the desktop app lists open shells, commands in
the background and sub-agents: what each does, for how long, and how it ended.
**Output** shows what it wrote, or the last 64 KB of that, and follows it while it
runs. **Stop** ends one of them and leaves the rest alone. The number on the icon
counts what runs in all your sessions; those of other sessions are listed below
yours, with a way to go there.

When something goes on after a turn, a line above the message box says so.

An agent that waits for a sub-agent you stop is told that it did not finish, and
goes on without it.

In the CLI, `/shells` lists shells and commands with the file each command writes
to, `/shells close <id>` ends one, and `/tasks` lists sub-agents.

## Open shells

`ShellOpen` gives the agent a shell that keeps its directory, its environment and
what runs in it, such as a development server. In the CLI and the desktop app it
is still there in the next turn. In VS Code, in other editors and with
`deepcode -p` it closes when the turn is over.

Closing a shell ends everything in it.

DeepCode also closes a shell

- when you stop a turn that used it. Stopping has to stop all of it, and a shell
  cannot tell which of its programs belongs to which command;
- when the sandbox settings change, so that nothing goes on under the old ones;
- when you go back to before the turn that used it, archive its
  [workspace](workspaces.md#archiving), or delete the session;
- when DeepCode ends, even if it crashes.

The agent is told why, and can open another one. At most 8 are open at once. A
program that detaches itself from its shell, as a daemon does, is not ended.

## Commands in the background

The agent can start a command and not wait for it, such as a build or a
development server. In the CLI and the desktop app it goes on after the turn. It
ends when it is done, and for the reasons a shell is closed, except that there is
no limit of 30 minutes: going back to before the turn that started it, or stopping
that turn, ends it, and so does quitting DeepCode.

Everywhere else, that is in VS Code, in other editors, in the browser, with
`deepcode -p`, in a scheduled job and in a sub-agent, it ends with the turn. The
agent is told which of the two it is.

Before this version nobody owned these commands: they went on after you stopped
the turn or quit DeepCode. To keep a server running for longer, start it in a
terminal of your own.

At most 8 run at once. If a command ends and leaves something running, it counts
as running until that has ended too.

### A development server

When a command in the background says where it can be reached, such as
`http://localhost:5173`, the desktop app shows that address above the message box
and under **Jobs**. A click opens it in your browser. It is gone when the command
ends. Only addresses on this computer are shown, and it is the program that wrote
it, so look at where it leads.

To run something yourself in the folder of a session, choose **Open in Terminal**
in the inspector, or **Open the folder in Terminal** with ⌘K. That window is yours:
the agent sees nothing of it, and its permissions do not apply there.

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
