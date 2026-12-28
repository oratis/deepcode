# Messages between sessions

Sessions of one repository can write to each other. A session that builds the
client can ask the one that designed the API what an endpoint returns, or tell
the one with the tests that a function has a new name.

This works in the desktop app and in [`deepcode web`](web.md). You ask for it in
your own words:

> Ask the session about the API what /login returns, then use that here.

The agent looks for the session with `SessionList` and writes with
`SessionSend`. It sees the sessions of this repository only, those in
[workspaces](workspaces.md) and other worktrees included.

Why it works this way: [ADR 0021](adr/0021-messages-between-sessions.md).

## What happens

1. DeepCode asks you before a message goes out. You see the session it is for and
   the message. If your mode or a rule allows it, it goes out at once; in plan
   mode it never does.
2. In the other session the message begins a turn, with the conversation, the
   folder, the model and the effort of that session. It is marked as written by
   the agent of another session, with a link to that session.
3. If the first agent wanted an answer, it waits, and gets the last message of
   that turn. Otherwise it goes on at once and hears nothing more.

If an agent already works in the other session, the message waits until its turn
is over. What you have written there goes first.

## What a message cannot do

- **It gives no permission.** The turn it begins asks for approval as in the
  default mode, whatever mode either session runs in. If the first one runs in
  `dontAsk`, so does this turn. The rules of the project and the sandbox hold as
  always.
- **It reads no files by itself.** Mentions of files and MCP resources in it are
  text. Only yours are filled in.
- **It does not pass for you.** The model is told before the message that an
  agent wrote it and not you.
- Sub-agents, plugins and app-server clients cannot send one.

## Limits

| What                                                | Limit            |
| --------------------------------------------------- | ---------------- |
| Length of a message                                 | 8,000 characters |
| Messages from one turn                              | 10               |
| Messages that go back to one message of yours       | 20               |
| How far they travel from session to session         | 3 sessions       |
| The same message again, upper case and spaces aside | not sent         |
| A message to a session that waits for this one      | not sent         |

When a limit is reached, the agent is told and has to say in its answer what is
left. Your next message starts all of them anew. Each turn has its own
[token budget](background-work.md#a-token-budget-for-each-turn).

To let messages go out without a question, allow the tool in your settings:

```json
{ "permissions": { "allow": ["SessionSend"] } }
```

`"deny": ["SessionSend"]` turns them off.

## Stopping

Stopping a turn takes back a message that still waits. A turn that a message has
begun is a turn of the other session: it goes on until it is done or you stop it
there. The first agent is told how it ended.

Messages are not kept anywhere but in the sessions. If the app is closed while one
waits, it is gone, and the turn that sent it shows as interrupted.
