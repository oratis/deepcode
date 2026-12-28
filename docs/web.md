# DeepCode in a browser

`deepcode web` opens your sessions in a browser on this computer. They are the same sessions as in the desktop app: start one here, and go on there.

```bash
deepcode web
```

It prints an address with a token in it. Open that address. Ctrl+C in the terminal closes it, and stops the turns that still run.

Use `--port <n>` to get the same port each time. Without it, any free one is used. The token is new at every start.

## What the page can do

- Start a session in the folder where you ran `deepcode web`, or in the folder of any session that is listed.
- Send messages, also while a turn is running, and stop a turn.
- Allow or deny what DeepCode asks for, and answer its questions. **Needs you** lists every session that waits.
- Show each tool call and its result. Whatever the page has no picture for is shown as plain data.

It follows the light or dark setting of your computer, and speaks Chinese or English like your browser. It has no changes panel, no rewind and no settings. Use the desktop app or the CLI for those.

Model, permissions, hooks, skills and MCP servers come from your settings, as in the CLI. The menu next to **Send** sets the permission mode for one turn.

## Several windows

You can open the address in more than one window. All of them see what happens. A turn answers to the window that started it: the others can watch it and stop it, but not write to it or answer for it. **Take over** moves the turn to the window where you click it.

If you close a window, or its computer sleeps, its turn goes on. After 30 seconds without that window, any other one can answer. Nothing is ever allowed because nobody answered.

A window that loses the connection comes back by itself and gets what it missed. If it was away for so long that DeepCode no longer has all of it, the page says that some output was lost. The session itself has everything once the turn is over.

Don't run a turn in the same session from the page and from the desktop app at once: the second one is refused until the first has ended.

## Who can get in

- The page is only reachable from this computer. It listens on `127.0.0.1`.
- **Whoever has the address with the token can do what you can do here**, commands included. Don't share it. It is not stored in a file, and the page takes it out of the address bar.
- Web pages of others can't use it: each call needs a secret that they can't read, and calls that come from another site or under another host name are refused.
- API keys stay in the DeepCode process. The page never gets them.

To use it from another device, forward the port over a connection that you already trust, for example `ssh -L 4000:127.0.0.1:4000 your-computer` after `deepcode web --port 4000`. Then open the printed address on that device. See [the security model](security-model.md#the-web-page) for the details.

## From a program

The host speaks the app-server protocol. From Node, use [the SDK](sdk.md#the-rest-of-the-protocol) with its `WebConnection`, which is what the page itself uses. Below that there are three calls:

| Call                | Header                                 | What it does                                                                                  |
| ------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `POST /api/clients` | `Authorization: Bearer <token>`        | Registers a client. Returns `{client, secret}`                                                |
| `POST /api/request` | `Authorization: Bearer <secret>`, JSON | One protocol request, and its response                                                        |
| `GET /api/events`   | `Authorization: Bearer <secret>`       | The events, one JSON object per line: `{seq, event}`. `?after=<seq>` goes on after that event |

`{"gap": true}` in the events means that some were lost: read the thread again. An empty line only shows that the connection is alive. This interface is experimental and may still change.
