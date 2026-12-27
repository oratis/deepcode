# MCP servers

An MCP server gives the agent more tools: a browser, a database, an issue
tracker. DeepCode connects to the servers in your settings and to those that
installed plugins bring.

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "issues": { "type": "http", "url": "https://mcp.example.com", "oauth": true }
  }
}
```

Put this in `~/.deepcode/settings.json` for all your projects, or in
`.deepcode/settings.json` of one project. It counts from your next message in the
desktop app and in editors, and from the next start of the CLI.

A server on this computer runs with your rights, outside the sandbox, and sees
your environment variables. So the servers of a project are left out until you
trust it, with `deepcode trust` in its folder.

## What is connected

**Settings → MCP servers** in the desktop app and `/mcp` in the CLI show every
server, how many tools it has, and why one is not connected. For a server on this
computer that includes the last lines it wrote before it ended, which usually
name the problem: a missing token, a wrong path.

| State         | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| connected     | Its tools are there                                                  |
| connecting    | It takes longer. Its tools are there with a later message            |
| failed        | Tried again with your next message                                   |
| not connected | Connected with your next message                                     |
| switched off  | In `disabledMcpjsonServers`, or missing from `enabledMcpjsonServers` |
| not trusted   | Only the project asks for it, and you have not trusted the project   |

**Connect** or **Reconnect** next to a server tries at once. In the CLI that is
`/mcp reconnect <name>`.

## How long they stay

A server belongs to a session. It stays connected between your messages, so a
page it has opened or a login it has made is still there. Two sessions never
share one.

It ends when the session does, when you archive or delete the session or its
[workspace](workspaces.md), when you remove or change it in the settings, or when
you switch off the plugin it came from. In the desktop app and in editors it also
ends after 30 minutes without a message, and is connected again with the next.
When a server on this computer ends, everything it started ends too, also if
DeepCode crashes. A program that detaches itself, as a daemon does, goes on.

## When something goes wrong

- **It takes long.** Servers are connected at the same time. A message waits up to
  30 seconds for them and then goes on without the ones that are missing. A server
  that has not answered after a minute is left alone for five, unless you connect
  it yourself. If you have to sign in, there are five minutes for it.
- **The connection is lost.** DeepCode connects again before the next call. A call
  that was under way is not repeated, because it may have taken effect. The agent
  is told so.
- **You stop a turn.** The server is told to cancel. One on this computer is ended
  as well if nothing else uses it, since not every server listens, and it is
  started again when it is needed. What it remembered is gone then.
- **A call takes long.** It is given up after 10 minutes without a sign of
  progress.
- **Two servers have the same name.** Your settings win over a plugin.
- **Two tools have the same full name.** The first one is used, and you are told.

Many tools make every request larger. With `"alwaysLoad": false` the tools of a
server are only looked up when the agent searches for them.

Why it works this way: [ADR 0011](adr/0011-session-mcp-connections.md).
