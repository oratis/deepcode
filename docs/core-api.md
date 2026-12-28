# `@deepcode/core`

The part of DeepCode that runs the agent: models, tools, permission rules, sandbox, sessions, MCP,
plugins. It is internal. It is not published, and its exports change without notice.

**You want to use DeepCode from your own program?** Take the [SDK](sdk.md), `@oratis/deepcode/sdk`.
To add tools, commands or hooks, write a [plugin](plugins.md). For another editor or client, speak
the [app-server protocol](design/app-server-v1.md) or [ACP](acp.md).

This page is for people who change DeepCode itself.

## What other packages may import

| Import                               | For                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `@deepcode/core`                     | The CLI and the app-server: everything a client needs, nothing else                                      |
| `@deepcode/core/runtime`             | Building a runtime, and its profiles                                                                     |
| `@deepcode/core/sessions`            | The journal and the records of a session                                                                 |
| `@deepcode/core/config`              | Settings and permission rules                                                                            |
| `@deepcode/core/credentials`         | The store of keys. Never import it into a page                                                           |
| `@deepcode/core/mcp`, `…/plugins`    | Connections and installed plugins                                                                        |
| `@deepcode/core/dist/…` (five files) | For pages: the model list, prices, tool cards, line diffs, Vim keys. They read no files and hold no keys |

`pnpm lint` runs `scripts/check-architecture.mjs`, which fails for

- an import that is not in its list of layers, for example of `@deepcode/core` in the desktop page,
- a tool that is called anywhere but in the execution service,
- a new file that starts processes and does not say what for,
- an export of core that no other package uses, and any function that only its tests call.

If it stops you, first look whether what you need is already there. Then change the list at the top
of the script, with the reason. See [ADR 0028](adr/0028-one-path.md).

## Where things are

| To change                          | Look at                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------- |
| What every entry point starts with | `src/runtime/compose.ts`                                                    |
| How a tool call is checked and run | `src/runtime/tool-execution.ts`                                             |
| One turn                           | `src/runtime/host.ts`, then `src/agent.ts`                                  |
| Tools that come with DeepCode      | `src/tools/`. Add yours to `BUILTIN_TOOLS`, and a card in `presentation.ts` |
| Models and providers               | `src/providers/catalog.ts`                                                  |
| What is stored of a session        | `src/sessions/journal.ts`                                                   |
| Reading sessions of old versions   | `src/sessions/storage.ts`, which writes nothing                             |

A tool gets its folder, sandbox and limits from the execution service through `ToolContext`. It must
not ask for permission itself, and nothing else may call it.

## Tests

```bash
pnpm --filter @deepcode/core exec vitest run src/agent.test.ts   # one file
pnpm --filter @deepcode/core test                                # all of core
```
