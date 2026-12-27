# DeepCode in your own program

The npm package has a small SDK for Node 22 or newer. Your program starts a turn, sees what happens, decides what DeepCode may do, and gets the result.

```bash
npm install @oratis/deepcode
```

```js
import { DeepCode } from '@oratis/deepcode/sdk';

const deepcode = await DeepCode.start();
try {
  const session = await deepcode.newSession({ cwd: '/path/to/project' });
  const { status, text, error } = await session.send('Which tests are slow, and why?').result;
  console.log(status === 'completed' ? text : error);
} finally {
  await deepcode.close();
}
```

`start()` runs the DeepCode of the package as a process of its own. It uses the settings, the API key and the sessions of this computer, as the CLI does: run `deepcode` once to enter the key, or set `DEEPSEEK_API_KEY`. What a program starts can be opened later in the desktop app, and the other way round.

Always call `close()`. It stops the turns that still run. Until then the process keeps your program alive.

## Who says yes

**Nobody does by default.** What your permission rules don't allow is refused, and DeepCode goes on without it. To decide yourself, pass `approve`:

```js
const turn = session.send('Fix the failing test.', {
  approve: async ({ toolName, reason, rule }) => {
    if (toolName === 'Edit') return 'allow';
    return (await askSomebody(reason, rule)) ? 'allow' : 'deny';
  },
});
```

- `allow` is for this one call. `always` also stores `rule` for the project, if the request has one.
- `reason` says what the call does: the command, the path, the address. Some of that was written by the model. Show it as text.
- Anything other than those three words counts as `deny`. If your function throws, the turn stops and `result` rejects with your error.

`mode: 'acceptEdits'` allows edits inside the project without asking. `mode: 'plan'` only reads. `deny` rules, the file contract and the [sandbox](security-model.md) apply in all of them.

`answer` is the same for questions of the model: it gets `question` and `options`, and returns the text. Without it the model is told to decide by itself.

## What happens

A turn is an async iterable of the events of the [app-server protocol](design/app-server-v1.md):

```js
for await (const event of turn) {
  if (event.type === 'item.delta') process.stdout.write(event.delta);
  if (event.type === 'tool.started') console.log(event.name, event.input);
}
const { status, text } = await turn.result;
```

You can iterate, await `result`, or do both, also later: a turn keeps its events.

| `result.status` | Meaning                                     |
| --------------- | ------------------------------------------- |
| `completed`     | `text` is the last thing the model said     |
| `interrupted`   | Somebody stopped it                         |
| `failed`        | `error` says why, for example a used budget |

`result` rejects when there is no result: the turn was refused, or the DeepCode process ended.

## Stop, add, go on

```js
const stop = AbortSignal.timeout(10 * 60_000);
const turn = session.send('Update the changelog.', { signal: stop });
await turn.steer('Only the last release.'); // false if it was too late
await turn.stop(); // done when nothing of it runs any more
```

A session runs one turn at a time. Different sessions can run at the same time.

```js
const [last] = await deepcode.sessions({ cwd: '/path/to/project' });
const session = await deepcode.openSession(last.id);
```

## The rest of the protocol

`deepcode.client.request(method, params)` sends any request of the protocol, with types for what it takes and gives back: workspaces, commits and pull requests, usage, MCP servers. `deepcode.capabilities` says which of them this server has.

To talk to a running [`deepcode web`](web.md) instead of a process of your own:

```js
import { DeepCode, WebConnection } from '@oratis/deepcode/sdk';

const deepcode = await DeepCode.start({ connection: new WebConnection({ url, token }) });
```

The SDK is new and may change before version 1.0. The changelog says when. It refuses a server that speaks another version of the protocol.
