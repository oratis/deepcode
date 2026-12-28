# Experimental app-server vertical slice

Status: experimental  
Transport: line-delimited JSON over stdio  
Implementation: `apps/server`

## Ownership model

Version 1 has one app-server process and one owning client. It is not a daemon and does not allow a
second client to attach to an active turn. The client keeps stdin open for the lifetime of the
server. EOF means the owner disconnected: the server aborts every active executor, persists each
turn as `interrupted`, waits for cancellation to settle, and exits.

This boundary is suitable for the Tauri-supervised sidecar selected in ADR 0001. A future shared
daemon requires a separate authenticated socket and subscription design.

## Framing

Each request and response occupies one UTF-8 JSON line. Events use a notification envelope:

```json
{ "method": "event", "params": { "type": "turn.completed", "threadId": "thread-1", "turn": {} } }
```

Malformed lines receive a `parse_error` response with a null id; the server continues reading the
connection. Request validation and lifecycle invariant errors use string error codes because the
protocol is still experimental.

The writer observes Node stream backpressure. If its bounded queue is saturated, it may drop only
`item.delta` notifications; durable lifecycle and completed-item events are never intentionally
dropped. Reconnecting clients recover completed state through `thread/read` or `thread/resume`, not
by expecting partial deltas to replay.

## Methods

| Method                 | Required parameters             | Result                                                              |
| ---------------------- | ------------------------------- | ------------------------------------------------------------------- |
| `initialize`           | none                            | version and capabilities                                            |
| `thread/start`         | `cwd`                           | new thread snapshot                                                 |
| `thread/read`          | `threadId`                      | thread snapshot or null                                             |
| `thread/resume`        | `threadId`                      | resumable snapshot                                                  |
| `turn/start`           | `threadId`, object `input`      | in-progress turn snapshot                                           |
| `turn/interrupt`       | `threadId`, `turnId`            | whether interruption won the state race                             |
| `turn/steer`           | see below                       | whether the running turn will read the message                      |
| `approval/respond`     | thread, turn, request, decision | whether the pending request accepted the response; optional `rule`  |
| `user-input/respond`   | thread, turn, request, answer   | whether the pending request accepted the response                   |
| `runtime/capabilities` | workspace cwd                   | write scope, always-confirmed actions, sandbox and contract posture |
| `config/diagnostics`   | workspace cwd                   | value-free layers, provenance, trust gates, issues                  |
| `diagnostics/export`   | workspace cwd                   | redacted local diagnostic bundle metadata                           |
| `workspace/diff`       | `threadId`                      | bounded structured workspace diff                                   |
| `review/apply`         | `threadId`, `findingIds`        | permission-gated review action turn                                 |
| `review/revert`        | `threadId`, `actionId`          | conflict-safe restore action turn                                   |
| `workspaces/list`      | none                            | every workspace on record, archived ones included                   |
| `workspaces/create`    | `source`                        | the new workspace record; optional `name`, `branch`, `baseRef`      |
| `workspaces/status`    | `workspaceId`                   | uncommitted files and commits since the base                        |
| `workspaces/archive`   | `workspaceId`                   | confirmation and the name of the branch that was kept               |
| `attempts/start`       | `source`, `input`, `attempts`   | the id of the set; optional `baseRef`                               |
| `attempts/read`        | `set`                           | the task, and what each attempt is doing and has changed            |
| `attempts/keep`        | `set`, `workspaceId`, `others`  | what became of each of the others                                   |
| `goals/read`           | `threadId`                      | the goal of the session, if it has one                              |
| `goals/draft`          | `threadId`                      | the goal, which the agent can now propose                           |
| `goals/start`          | see below                       | the goal, at work                                                   |
| `goals/stop`           | `threadId`                      | the goal, once its turn has ended                                   |
| `goals/close`          | `threadId`, `reached`           | the goal as reached, or nothing if it was given up                  |
| `attention/list`       | none                            | the current queue and its revision                                  |
| `attention/ack`        | `id`                            | `{ acknowledged: true }`, also when the item is already gone        |
| `usage/summary`        | none                            | what the recorded turns used, by day, folder and model              |
| `changes/status`       | `threadId`                      | branch, commits since the start, remotes, and what is refused       |
| `changes/commit`       | see below                       | the new commit, and a warning if the index could not be corrected   |
| `changes/push`         | see below                       | the commit that was pushed                                          |
| `changes/github`       | `threadId`, `remote`            | the branch's pull request, where one can go, and its checks         |
| `changes/pull-request` | see below                       | number and address of the new pull request                          |
| `changes/check-log`    | see below                       | the part of a check's output that says why it failed                |
| `rewind/plan`          | `threadId`, `turnId`            | what going back to before that turn would change                    |
| `rewind/apply`         | see below                       | the shorter thread and the files that were put back                 |
| `rewind/undo`          | see below                       | the thread as it was, or the files that are in the way              |
| `jobs/list`            | `threadId`, or none for all     | open shells, commands in the background and sub-agents              |
| `jobs/output`          | `threadId`, `jobId`             | the end of what it wrote                                            |
| `jobs/stop`            | `threadId`, `jobId`             | whether it was still there to stop                                  |
| `mcp/list`             | `threadId` or `cwd`             | the MCP servers, their state, and why one isn't connected           |
| `mcp/reconnect`        | `threadId`, `server`            | the same, once connecting is under way                              |
| `plugins/list`         | none                            | the installed plugins, and what is not loaded and why               |
| `plugins/inspect`      | `spec` or `name`                | what a plugin does, and an `id`; nothing is installed               |
| `plugins/install`      | `id`                            | the new list                                                        |
| `plugins/discard`      | none                            | ends the last look, also while it is being fetched                  |
| `plugins/rollback`     | `name`                          | the new list, with the version before in place                      |
| `plugins/uninstall`    | `name`                          | the new list                                                        |

`turn/start` returns before model work finishes. The server emits transient deltas while the turn
runs, then persists new provider-history messages as completed items before emitting exactly one
terminal turn event.

If a process crashes after persisting an in-progress turn, the next `thread/resume` marks that
orphaned turn interrupted. Version 1 does not attempt to resurrect an unknown provider request or
tool process after a crash.

### Reviewing and delivering changes

`workspace/diff` takes two optional parameters. `base: "start"` compares with where the work on this
branch began instead of with `HEAD`, so committed work stays visible. For a DeepCode workspace that is
its recorded base, or a later commit it has taken over from there since; otherwise it is the merge
base with the remote's default branch. Where nothing is known, the answer says
`base: "HEAD"`. `paths` asks for certain files only, for those whose diff was left out of a large
result. The answer also has `root`, where all paths start, and `uncommitted`, the files a commit could
take, each with a `version` that changes when the file does.

`changes/*` is what a person does with that work. `initialize` declares `changes` only when the host
passed the feature in; today that is the desktop app. No tool of the agent leads here, so these methods
do not pass the tool permission policy. A client must ask the user before each of the three that change
something, and show what the request names:

| Method                 | Also required                                                                     |
| ---------------------- | --------------------------------------------------------------------------------- |
| `changes/commit`       | `branch`, `head` (`""` before the first commit), `message`, `files` with versions |
| `changes/push`         | `branch`, `commit`, `remote`, `address`                                           |
| `changes/pull-request` | `remote`, `branch`, `commit`, `repository`, `base`, `title`, `body`, `draft`      |
| `changes/check-log`    | `remote`, `repository`, `checkId`                                                 |

The server refuses if any of it is no longer true: another branch, another commit, a file that has
changed, an address that has changed. It also refuses a commit while a turn runs in the same folder or
in one above or below it. A push goes to the branch of the same name and is never forced; there is no
parameter for that. `refused` in `changes/status` says beforehand what will not work here and why, and
`skippedHooks` names the hooks a user might expect to run. See
[ADR 0007](../adr/0007-review-and-delivery.md) and the
[security model](../security-model.md#commits-pushes-and-pull-requests).

### Going back to before a message

`rewind/*` takes the turn of a message and all later ones out of a thread, puts the files back as they
were before that turn, or both. `initialize` declares `rewind` only when the host passed the feature
in; today that is the desktop app. As with `changes/*`, no tool of the agent leads here, and a client
must show the plan and ask the user first.

`rewind/plan` answers with `turns`, `files` (each with an `action`, and a `conflict` if it will be left
as it is), `conversation: false` if another engine keeps the history, and what stays: `gaps`, `moved`
and `inherited`. `rewind/apply` takes `threadId`, `turnId`, `turns` and `files`. `turns` is all turns of
the plan, or empty to leave the conversation alone; `files` is all files without a conflict, or empty
to leave the files alone. If either is no longer what the plan would say, nothing is done.

Afterwards the thread carries `rewound`, which names the rewind by its time `at`, and `removedTurns`:
the turns that were taken out, without their items. Count them for usage and don't show them.
`rewind/undo` takes `threadId`, `at` and `skipConflicts`, and works until another turn is added. If
files changed in the meantime it does nothing and answers with `conflicts`, unless `skipConflicts` is
true.

All three are refused while a turn runs in the thread. Files are also left alone while one runs for
another thread in the same folder, or in one above or below it. See
[ADR 0009](../adr/0009-desktop-rewind.md).

### Background jobs

`initialize` declares `jobs` only when the host passed the feature in; today that is the desktop
app. There shells stay open and commands go on between turns, so a client must show them and offer
to end them. Everywhere else both end with their turn, and the methods are refused as
`invalid_request`.

A job has a `threadId`, an `id` that is unique in that thread, a `kind` (`shell`, `command` or
`agent`), a `state`, a `title` (one shortened line) and `startedAt`. `running` and `idle` are on;
`done`, `failed` and `stopped` are over and have `endedAt`, and a command that ended by itself has
its `exitCode`. `idle` is an open shell with no command in it that the agent waits for: something may
still run there. For a shell, `startedAt` and `endedAt` are those of its last command. `awaited` marks
a sub-agent that is part of the running turn. `url` is the first address on this computer that a
running command wrote, mostly where a development server can be reached. Nobody checked it. Of those that are over, the last 20 of each kind are
kept, as long as the server runs.

`jobs/output` returns `text`, as it was written, with the control characters of a terminal, and `cut`
if there was more before it. It is untrusted. There is no event for more output: a client that shows
it asks again.

`jobs.changed` names only the `threadId`; ask again with `jobs/list`. The event belongs to no turn,
and like `attention.changed` it is not replayed. Archiving or deleting a thread, archiving its
workspace, and taking back the turn that used a shell or started a command end it. See
[ADR 0010](../adr/0010-owned-background-work.md) and [ADR 0024](../adr/0024-background-jobs.md).

### MCP servers

They stay connected between the turns of a thread, in every host. `initialize` declares `mcp`.

A server has a `name`, a `source` (`settings` or `plugin`), a `transport` and a `state`: `off`,
`untrusted`, `idle`, `connecting`, `connected` or `failed`. `idle` means that the next turn connects
it. `tools` is there while it is connected, `error` when it isn't, and `output` is the end of what a
server on this computer wrote to stderr: text by the server, to be shown as such. Commands, addresses,
headers and environment are never sent.

With `cwd` instead of `threadId`, `mcp/list` says what a first turn in that folder would connect.
`mcp/reconnect` is refused while a call to the server runs. `mcp.changed` names only the `threadId`; it
belongs to no turn and is not replayed. See [ADR 0011](../adr/0011-session-mcp-connections.md).

A turn that used up the user's token budget ends as `failed` with the error code `budget`.

### Installing plugins

Only the host of the desktop app serves these: whoever can install a plugin decides what runs on the
computer. `initialize` declares `plugins` there, and nowhere else.

`plugins/inspect` fetches the files to a place where nothing loads them, and reads from them what the
plugin can do. `plugins/install` takes the `id` of that answer and no address, so it installs what was
shown, or fails if anything changed since. There is one look at a time; the next one ends it. These
requests do not hold up others. See [ADR 0019](../adr/0019-plugin-installation.md).

### Workspaces and the needs-me queue

`initialize` declares `workspaces` and `attention` only when the host passed them in. The server
bundled with the editor extension has neither: it has no screens for them and a fixed size budget.
There the methods are refused as `invalid_request` and `attention.changed` is never sent. Every server
still marks a workspace as in use while a turn runs in it, so none can archive it underneath
another. A refusal (uncommitted files, a running turn, an unknown id) is an `invalid_state` error
whose message is written for the user.

Requests are answered in order, with two exceptions, because an approval or interrupt for another
session must not wait behind them. `workspaces/*`, `attempts/*` and `goals/*` run on their own: a
checkout can take a while.
`turn/interrupt` takes effect at once and is answered when the turn has ended; until then, later
requests that name the same `threadId` wait for it and all others go ahead. Clients match responses
by id.

One server can outlive its client, as when a desktop window reloads, and may then answer a request of
the previous one. A new client must not reuse ids that may still be open; `ProtocolClient` counts from
a random number. It gives up on a request after 30 seconds, except on those that take as long as Git
or a download does, such as `workspaces/create` and `attempts/keep`.

`approval.requested` says in `reason` why the call needs approval and then what it is: the command,
path or URL, or for any other tool its whole input as JSON. The text is one line. Control, invisible
and text-direction characters appear as `\u{…}`, line breaks as `⏎`, and anything left out is marked
`[CUT: n more characters]`. For `payment.send` it is the payment's own description, unchanged.

`rule` in that event, and in the queue item, is the permission rule that `always` would store for the
project. It is absent when the call cannot be allowed for good: see
[the security model](../security-model.md). A client that offers "always" has to show the rule and
send it back with the decision. `always` with another rule, or without one, allows this call only.

`mode`, in both places, is the permission mode that the agent was in when it asked. It can change
within a turn. Show it where the user can't see it otherwise.

`itemId` is the tool call that the approval is about, as in `tool.started`. A sub-agent's calls have no
`tool.started`, so a client can get an `itemId` that it doesn't know.

`turn/steer` gives a running turn another message of the user: `threadId`, `turnId`, `messageId`,
which the client chooses, and `text` of at most 100,000 characters. `accepted` says that the turn runs
and is going to read it. Only the event `turn.steered` says that the model gets it now, with the same
`messageId` and `text`. A turn can end before that, so keep the message until the event comes, and
send it as a turn of its own if it doesn't. At most 20 messages can wait. `accepted` is false once the
turn is over, and when its engine takes no messages. The thread keeps what was read as another
`user_message` item in the turn. If something was added to it for the model, `message` has all of it.
`initialize` declares this as `steering`.

A turn can begin without a client asking for it: the agent of another session may have written to
this one ([messages between sessions](../session-messages.md)). `turn.started` announces it as always.
Its `user_message` then has `from`: `threadId`, `turnId` and `title` of the session it came from,
`root`, the turn of the user that it goes back to, `hop`, the number of messages since, and `waits` if
that session waits for the answer. A client should say that the user did not write it. `turn/start`
refuses an input with `from`. Only `deepcode web` and the desktop app have such turns.

When a thread comes close to what the model can take, old tool output is left out of what the model
gets and a `pruning` item records it: `keepLast`, the number of messages at the end that were left
alone, and `maxChars`, up to which results stayed whole. If that is not enough, the older part is
replaced by a summary for the model and a `compaction` item records it: `summary`, `keepFirst` and `keepLast`, the number of
messages kept before and after it as the thread was at that point. The other items stay, so a client
can go on showing everything and may ignore both.

`workspaces/create` returns once the checkout is usable. An approved setup script may still be
running then (`setup: "running"`); there is no event for its end, so read `workspaces/list` again.
Approving a script is not a protocol method: it is done with `deepcode workspace setup`.

A turn above `maxParallelTurns` is accepted, saved as `in_progress` and started in order of arrival.
Interrupting it, or shutting down, ends it as `interrupted` without starting it. In the queue it
appears as `running`; the contract has no separate kind for it.

`attention.changed` carries only a revision, which increases with every change; read
`attention/list` for the content. A turn waiting for an answer appears once, as that approval or
question. `attention/ack` removes failed and finished items and rejects anything else with
`invalid_request`. Starting another turn in a thread clears its earlier outcome. The queue is held
in memory and starts empty with the process.

`review/apply` resolves every id from durable `review_finding` items already stored in the target
thread, then generates the bounded verification prompt inside the app-server. Its `review_action`
item records the selected ids and action turn. Direct `turn/start` requests cannot inject this
reserved metadata.

`review/revert` resolves only a completed Apply action. Its turn exposes only the
`RestoreReviewAction` mutation tool; unadvertised Edit/Write/Bash calls are rejected by the agent
loop even if a provider attempts them. Snapshot pairs carry the source turn id, and restoration is
an all-files compare-and-swap against the Apply post-images before any pre-image is written. Files
that the turn changed with commands are restored as well. If it isn't known what a command changed,
nothing is restored ([ADR 0008](../adr/0008-exact-change-records.md)).

### Several attempts at one task

A host that passes `Attempts` declares `attempts` ([guide](../attempts.md)). Only the desktop app does.

`attempts/start` takes the `source` folder, the `input` of a turn and `attempts`, two to four entries
that can each name a `model`. It makes a workspace and a thread for each, all from one commit, or none
at all, and answers with the `set` they belong to. Each turn begins when the setup script of its
workspace is done. The turns, their approvals and their events are those of any other thread. The
workspace record has `attempt`: `set`, `number` and `of`.

`attempts/read` puts together what the server knows about each: `state`, `threadId`, `model`, the
`turns` without their items, the last `answer`, and the `files` that differ from the start with their
line counts. `workspace/diff` with that `threadId` and `base: "start"` has the lines. It runs Git in
every folder, so read again when a turn of theirs ends rather than all the time.

`attempts/keep` takes the `workspaceId` that stays and, in `others`, the ones the user saw that are not
archived yet. If those are not the ones there are, nothing is done. Otherwise each of them is stopped,
its uncommitted files are committed to its branch, and its workspace is archived. The answer has the
`branch` of each, or in `error` why it was left as it is.

### Goals

A host that passes `Goals` declares `goals` ([guide](../goals.md)). Only the desktop app does: turns begin
by themselves, so the client has to show them and be able to stop them.

A session has at most one goal, with a `state`: `draft`, `running`, `stopped`, `blocked`, `reported` or
`reached`. `goal.changed` carries all of it whenever something changes, and no `goal` once there is none.

After `goals/draft` the turns of the session have the tool `GoalPropose`, which sets `spec`: an
`objective`, one to twelve `criteria`, and optional `bounds`. The server begins no turn for that; the
client sends what the user wants with `turn/start`, best in `plan` mode.

`goals/start` takes the `spec` as the user confirmed it, `tokens`, `input` and an optional `note` for
the next turn. `input` can have `model` and `effort`, and must have a `mode` other than `plan`. The goal
may use `tokens` more than it has `used` so far. The same method goes on with a goal that has ended.

Then one turn follows another, and a message of the user goes first. Their input carries `goal`: the
number of the `turn`, the first line of the `objective`, and the `note`. It is reserved: `turn/start`
refuses it. A turn that ends as failed because it came to a limit for one turn (`code` is `max_turns` or
`budget`) is no failure here, see `reachedLimit`. The goal stops with `stopped.by`: `user`, `closed`,
`failed`, `budget` or `idle`. `turn/interrupt`, `rewind/apply` and archiving the session stop it too.

`GoalReport` ends it as `blocked` or `reported`, with a `summary` and a check for each criterion. Only
`goals/close` with `reached: true` makes that `reached`; with `false` the goal is removed.

While a goal runs, the end of a turn is not in the needs-me queue. The last one appears when it stops.

## Storage and security

### Usage

A turn that ended carries `usage` in its snapshot: one entry per model asked, sub-agents and
summaries included, and `contextTokens`, the size of the conversation's own last request with its
answer. It is optional. It is absent when nothing was requested or reported, when the process stopped
before the turn ended, and in turns of earlier versions. In a fork the repeated turns keep the
`threadId` they ran in, so what the fork itself spent can be told apart. A `usage.updated` event with
`aside: true` is a summary or a sub-agent; do not take it for the size of the context.

`usage/summary` adds these records up by day, folder and model, archived sessions included, each turn
once. `costYuan` is an estimate from list prices and null for a model without a known price. It is
declared as `usage` by `initialize` and, like the queue, missing in the editor bundle.

The Node-specific `CanonicalThreadStore` writes one mode-0600 lifecycle snapshot per thread under
`~/.deepcode/threads-v1` through a same-directory temporary file and atomic rename. It also
materializes the message history under the same id in canonical `~/.deepcode/sessions/*.v1.jsonl`,
using the shared cross-process writer lock. Existing CLI/desktop session lists therefore see new
protocol threads immediately. If only a canonical or legacy session exists, the store lazily
imports its messages into a completed compatibility turn without modifying the legacy file.

`RuntimeHostExecutor` reconstructs exact stored provider messages from completed protocol items.
The default server runtime resolves credentials only in the trusted backend and uses the central
`RuntimeHost`. Tool starts/results and usage are structured transient events. Approval and
AskUserQuestion prompts are emitted with opaque request ids; responses must match the active
thread, turn, request id, and request kind. Interrupt and shutdown resolve pending prompts before
waiting for the executor, so an abandoned UI cannot strand the server.

The desktop sidecar loads credentials from its private data directory in file-only mode because
Tauri onboarding writes that file and never returns its secret fields to the webview. Every host
uses the core directory-trust store: untrusted project/local layers cannot replace permissions,
auto mode, sandbox, environment, hooks, MCP, helpers, or status-line configuration. The canonical
SessionManager remains attached for pre/post file snapshots, with message appends disabled because
`CanonicalThreadStore` is the single message materializer.

Configuration diagnostics expose only JSON-pointer key paths and source filenames. Values are
never serialized, so provider credentials, hook headers, MCP environment values, and helpers stay
inside the app-server. The report distinguishes discovered layers from effective trust gating and
includes shallow schema issues.

The default executor composes `DEEPCODE.md`, `AGENTS.md`, project rules, persistent memory,
user/project skills, output styles, hooks, and model/effort/mode defaults inside the backend for
every workspace turn. `RuntimeHostExecutor` accepts a turn-scoped lease containing the host and
composed prompt, and releases it in `finally`. Trusted plugin contributions live
inside that boundary. MCP servers belong to the thread and are lent to the turn: tools share the registry, deferred MCP tools sit behind `ToolSearch`, resource
references expand before provider input, and connection/plugin failures are persisted as value-free
diagnostics without aborting healthy peers. Plugin capability RPC goes through mode, permission,
hook, approval, and sandbox gates. Explicit client model/effort/mode values still override trusted
settings.

Directory trust does not directly authorize project/local command hooks. Their canonical event,
matcher, and handler definition is SHA-256 pinned in the shared hook trust store; pending or changed
definitions are removed before `HookDispatcher` construction and reported value-free through
configuration diagnostics. User-global and explicit override hooks remain trusted layers.

## Entrypoints

After `pnpm build`, either command starts the same handler:

```bash
node apps/server/dist/cli.js
node apps/cli/dist/cli.js app-server
```

The second form is exposed as `deepcode app-server` in packaged CLI builds. Existing REPL and
headless output contracts remain unchanged during this experimental phase.

`@deepcode/protocol` also exports the transport-neutral `ProtocolClient`. It owns initialization,
request correlation, timeouts, disconnect rejection, reconnection, and event fan-out; each host
supplies only an ordered message connection. The desktop implementation is now a thin Tauri
adapter, and editor clients use the same client state machine instead of duplicating RPC logic.
Node hosts use `SpawnedAppServerConnection`, which resolves the packaged app-server entrypoint,
honors stdio backpressure, bounds stderr diagnostics, treats exit as a protocol disconnect, and
closes stdin first so the server can interrupt and persist active turns before a timed SIGTERM.

## Deferred from this slice

- thread listing, archive, fork, and search;
- multi-client subscriptions or active-turn attachment;

## `runtime/capabilities` vs `initialize`

Both return something called capabilities, and the distinction is load-bearing:

- `initialize` answers **which protocol methods work** — `threadResume`,
  `workspaceDiff`, `reviewActions`. Flags about this server's feature set.
- `runtime/capabilities` answers **what the runtime is allowed to do to the
  machine** — where it may write, which actions always stop for a human, whether
  the sandbox is actually in effect, whether a file contract is loaded.

A client that wants to warn "this runtime can write anywhere" needs the second,
and no amount of feature flags substitutes for it.

Keeping them apart is also what stops the next field from landing in the wrong
one. If a field describes the server's _implementation_, it belongs in
`initialize`; if it describes the _authority_ the runtime holds, it belongs here.

```json
{
  "writeScope": ["/work/repo"],
  "confirmationRequired": [
    "ledger.rollback",
    "plugin.install",
    "contract.change",
    "trust.grant",
    "payment.send"
  ],
  "sandbox": { "mode": "workspace-write", "effective": true },
  "permissions": {
    "mode": "default",
    "fileContract": "loaded",
    "ruleCounts": { "allow": 2, "ask": 0, "deny": 1 }
  },
  "ledger": { "enabled": true, "path": "~/.deepcode/projects/-work-repo/ledger/changes.jsonl" },
  "modules": { "hooks": "enabled", "plugins": "disabled" }
}
```

Two deliberate choices in that payload:

- **`writeScope` reports `["<everything: sandbox disabled>"]`** under
  `danger-full-access`, not `[]`. An empty array reads as "writes nowhere",
  which is the exact opposite of the truth.
- **Permission rules are reported as counts, not contents.** The rules can hold
  user paths; a count answers "is anything configured" without handing them to
  every client that asks.

The CLI and the app-server both build this through
`buildRuntimeCapabilities` in `@deepcode/core`, and a test in
`apps/server/src/capabilities.test.ts` asserts they agree field-for-field. VS
Code and the LSP are thin protocol clients, so they receive the server's answer
verbatim.
