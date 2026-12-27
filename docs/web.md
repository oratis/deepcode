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

- The page is only reachable from this computer, unless you [lead a tunnel to it](#from-your-phone). It listens on `127.0.0.1`.
- **Whoever has the address with the token can do what you can do here**, commands included. Don't share it. It is not stored in a file, and the page takes it out of the address bar.
- Web pages of others can't use it: each call needs a secret that they can't read, and calls that come from another site or under another host name are refused.
- API keys stay in the DeepCode process. The page never gets them.

See [the security model](security-model.md#the-web-page) for the details.

To use **all of it** on another computer of yours, forward the port over a connection that you already trust, for example `ssh -L 4000:127.0.0.1:4000 your-computer` after `deepcode web --port 4000`. Then open the printed address there. For a phone, read on.

## From your phone

A paired phone sees which sessions run and which wait for you. It can allow something once, deny it, answer a question, and stop a turn.

It can do nothing else: no new turns, no messages, no **Always allow**, no other permission mode, and **it can't allow a payment**. That is for the computer itself.

### Set it up

You need a tunnel that leads an `https://` address to a port of your computer, such as Tailscale or a reverse proxy of your own. DeepCode doesn't open your computer to the network, and no server of ours is involved. Use one that only your devices can reach, if you can.

1. Start DeepCode with the port that the tunnel leads to, and the name that it has on the phone:

   ```bash
   deepcode web --port 4000 --remote my-mac.tail1234.ts.net
   ```

   With Tailscale, for example, `tailscale serve 4000` leads there. The tunnel has to pass on the name that the phone asked for (the `Host` header), as most do. If the address has a port, add it: `--remote my-mac.example.com:8443`.

2. Scan the code in the terminal with the phone's camera, open the link in the browser, and press **Pair this device**.

The code works once, and for 10 minutes. For another phone, run this in a second terminal:

```bash
deepcode web pair
```

Keep the page open on the phone. Its title counts what waits for you. There are no push notifications: those would have to go through a server of somebody else.

### Take it back

```bash
deepcode web devices
deepcode web forget <id>
```

`deepcode web forget all` removes every device, and a code that nobody has used yet. That works at once, also while the phone is connected. A phone that you haven't used for 30 days has to be paired again.

The terminal with `deepcode web` says when a device is paired, and what each one allowed, denied, answered or stopped.

**Whoever has your unlocked phone can allow what DeepCode asks for at that moment**, commands included. If you lose it, run `deepcode web forget all`. If a device turns up that you don't know, do the same.

## From a program

The host speaks the app-server protocol. From Node, use [the SDK](sdk.md#the-rest-of-the-protocol) with its `WebConnection`, which is what the page itself uses. Below that there are these calls:

| Call                | Header                                 | What it does                                                                                  |
| ------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `POST /api/clients` | `Authorization: Bearer <token>`        | Registers a client. Returns `{client, secret}`                                                |
| `POST /api/request` | `Authorization: Bearer <secret>`, JSON | One protocol request, and its response                                                        |
| `GET /api/events`   | `Authorization: Bearer <secret>`       | The events, one JSON object per line: `{seq, event}`. `?after=<seq>` goes on after that event |
| `POST /api/devices` | `Authorization: Bearer <code>`, JSON   | With `--remote` only. Pairs a device `{name}`. Returns `{secret}`, which is its token         |

A paired device gets `role: "approver"` in `host` of `initialize`, and `not_allowed` for whatever it may not do.

`{"gap": true}` in the events means that some were lost: read the thread again. An empty line only shows that the connection is alive. This interface is experimental and may still change.
