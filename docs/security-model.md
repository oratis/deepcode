# DeepCode Security Model

> Latest audit addendum: 2026-11-17; baseline `3421a3c`. Earlier sections retain their implementation-era context.

This document is the **single source of truth** for what DeepCode protects
against, what it doesn't, and how each layer composes. If you're reviewing a
PR that touches credentials, sandbox, plugin runtime, or hooks — verify it
against the threat model here.

## 2026-11 unified execution and plugin boundary

H01 implements the plugin gaps identified at baseline `3421a3c`. Native tools, SDK
bridge tools, CLI/headless/server plugin capabilities, MCP serving and hook MCP calls
now use [ToolExecutionService](../packages/core/src/runtime/tool-execution.ts). The
service owns policy/approval, immutable call admission, cancellation/deadline drain,
path rechecks and the available snapshot/spill/ledger/event settlement. A custom MCP
gate can restrict the default policy, but cannot grant authority by itself.

Plugin capabilities require one unambiguous active turn binding. Startup, between-turn,
stale and concurrent ambiguous RPC requests fail closed. An active turn supplies the
current mode/contract/sandbox/signal rather than a closure over startup configuration.
A cancelled approval cannot authorize a later write. Uncooperative trusted handlers
produce `cleanup_incomplete` and revoke the execution scope after bounded draining;
arbitrary in-process JavaScript cannot be forcibly stopped by this adapter.

External plugin processes now default to OS isolation on macOS/Linux, including when
sandbox settings contain only `mode`. Their installation/runtime are read-only; HOME
and temp are private, direct workspace access and network are not granted. Missing
sandbox tooling or an unsupported platform refuses startup. Explicit
`danger-full-access` (or legacy `enabled:false`, when no mode overrides it) still opts
out of OS isolation. This opt-out runs trusted user code, not a hostile-code boundary.

The child environment is an allowlist (fixed PATH/LANG, private HOME/TMP and a random
RPC token); provider/cloud tokens, proxy variables and `NODE_OPTIONS` are not inherited.
RPC admission is revoked before shutdown, host capability calls receive an abort
signal, pending calls are drained, and POSIX process groups receive TERM/KILL even
if their leader exits first. Cleanup failures propagate; logs use stderr only.

Plugin-contributed command hooks now use the Bash capability broker. External HTTP
POST hooks are explicitly rejected until the broker has a reviewed POST capability;
plugin fetch accepts GET without a body only. User-reviewed settings command/http
hooks retain their existing trusted-host semantics. Already-approved Bash still has
its documented broader authority and host environment; the plugin child allowlist
is not a promise that all shell commands are secret-free. File contracts do not
constrain arbitrary shell or remote MCP server internals.

The [implementation report](HARNESS_IMPLEMENTATION_PROGRESS.md) records the actual
adversarial tests, Node 22 gates, compatibility changes and rollback. macOS isolation
has been exercised locally; Linux runs the same tests in CI and is not represented
as a locally verified kernel. Snapshots require a real session and ledger remains
best-effort. The changes of sub-agents belong to the session that started them; persistent
job ownership is deferred to H08. Protected
Cordis composition admission is H03, not an H01 guarantee. Renderer/IDE credential
isolation and the experimental SDK boundaries from [ADR 0002](adr/0002-multi-model-agent-engine.md)
remain in effect.

## Threat model

DeepCode is an LLM-driven coding assistant. The threats we care about, in
decreasing order of operator severity:

| #   | Threat                                                                         | Severity         | Where mitigated                                                                                                            |
| --- | ------------------------------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | Model exfiltrates DeepSeek API key (or other env secrets) via tool call        | High             | Sandbox policy; H01 plugin child env allowlist (approved Bash is broader)                                                  |
| 2   | Model writes arbitrary files outside the project (`/usr/bin`, `/etc`)          | High             | M3.5 sandbox + permissions                                                                                                 |
| 3   | Plugin (third-party code) does either #1 or #2                                 | High             | H01 default isolated subprocess + revocable tool broker                                                                    |
| 4   | Hook script (third-party shell snippet) does either #1 or #2                   | Medium           | Exact-definition review + source trust; hook commands remain host code                                                     |
| 5   | Hostile `settings.json` field (e.g. allowRead path) injects sandbox rule       | Medium           | escapeSbpl()                                                                                                               |
| 6   | Untrusted project's AGENTS.md drives the agent into harmful action             | Low              | Trust store (`/trust`); a file-contract `deny` is independent of model judgement, so prompt injection cannot argue past it |
| 7   | DNS exfiltration of secrets from sandboxed Bash                                | Partly mitigated | M3.5-ext DNS allowlist (netns.ts) — names only; raw-IP dials still pass                                                    |
| 8   | Model reads an in-project secret (`.env`, `*.pem`) through a read tool         | Partly mitigated | File contract `read: deny` — covers Read/Grep/Glob, **not Bash** (see below)                                               |
| 9   | Unattended job runs with a permissive mode inherited from interactive settings | Mitigated        | Trigger profile clamp + `onApprovalRequired`                                                                               |
| 10  | User cannot audit or undo what the agent wrote                                 | Mitigated        | Change ledger + `deepcode ledger rollback` through the apply ceremony                                                      |
| 11  | An MCP peer calls DeepCode's own tools without any policy                      | Mitigated        | `mcp serve` routes every call through `ToolExecutionService`; `ask` is refused (see below)                                 |
| 12  | A server, a repository or the model spends the user's money                    | Partly mitigated | Payment broker: user-layer settings, per-payment approval, limits (see below); Bash can still run the signer               |
| 13  | An agent uses another session for what it may not do itself, or without end    | Mitigated        | A message begins a turn in `default` mode, is marked as not the user's, and has limits ([guide](session-messages.md))      |

### `deepcode mcp serve` runs with nobody attached

`mcp serve` exposes Read / Write / Edit / Bash / Grep / Glob to whatever MCP
client connects — typically another agent. It executed them directly, with no
mode, no permission rules, no file contract and no `PreToolUse` hooks: the same
shape as the `runAgent` bypass fixed in #181, in a different entry point. The
original plan listed the missing permission model as a known risk and deferred
the design document; the feature shipped without either.

Every call now goes through `ToolExecutionService` and its mandatory `dispatchToolCall`, and:

- **`ask` is refused, not granted.** There is no user on that pipe. Granting
  would make "whoever connected" the authority on what may run.
- **A permissive `permissions.defaultMode` is clamped** to `default`, exactly as
  a scheduled job's is. `bypassPermissions` is a decision about sitting at a
  REPL; inheriting it here hands "never ask me" to a peer.
- **`--mode` is the explicit opt-in** back out of that clamp, and `--sandbox`
  tightens the sandbox for served commands.
- Directory trust still gates project settings, so an untrusted checkout cannot
  widen the posture the server runs under.

The practical consequence: a peer can do what `permissions.allow` says it can,
and nothing else. That is a real reduction in capability for anyone who was
relying on the old behaviour, and it is the point.

### Payments: who can spend

With `payments.enabled`, a tool that is answered with HTTP 402 may pay in USDC
or USDT0 through [x402](web3-payments.md). Off by default; the code is
[`packages/core/src/payments`](../packages/core/src/payments/broker.ts).

Three parties must not be able to spend: the **server** that wrote the quote, the
**repository**, and the **model**.

- **Settings come from the user layer only.** The loader drops `payments` from
  project and local settings even in a trusted directory, and hosts read the user
  layer directly, so `--settings` does not reach it either.
- **Only a person can approve, one payment at a time.** (Model requests are the one
  exception, below.) The broker calls the
  host's approval callback itself. Deny rules, hooks, plan mode and `dontAsk` can
  refuse; `bypassPermissions`, allow rules, a hook's `allow` and the auto-mode
  classifier cannot grant. `always` counts once and is never stored. A run without
  an approver, a sub-agent and a tool started by a hook cannot pay.
- **The runtime asks, not the host's payment code.** A host passes in the part that
  makes a payment (`runtimePayments`), never the approval. The execution service
  supplies that and drops a payment it did not see approved. The CLI, the desktop
  sidecar and `deepcode app-server` pass it in; the VS Code bundle and the
  app-server behind the LSP server do not, and there a 402 stays a plain error.
- **The prompt contains no server text**, with one exception: after a redirect the
  server chose the path of the address, which is percent-encoded, cut at 160
  characters and shown in quotes. Network, token contract, decimals and
  EIP-712 domain come from a built-in table. A quote for another URL or another
  MCP tool, a non-HTTPS address, or an unknown token is refused before anyone is
  asked.
- **DeepCode never holds a key.** It runs `signerCommand` without a shell, outside
  the project directory, with a minimal environment, a time limit and an output
  limit, and passes everything that came from a server on stdin.
- **With `wallet: "okx"` it serves one page on the loopback address instead.** The
  page exists while one approved payment waits, for at most three minutes. Its port
  is random and its address holds 256 random bits (other users of the computer can
  see it in the process list while the browser is being opened); requests with another `Host` or
  `Origin` get a 404, and the page loads nothing from elsewhere. A program or web
  page that does get in can read or cancel this one payment, or make it fail with a
  wrong signature; it cannot sign. OKX Wallet asks on its own screen, so unlike a
  signer program it cannot be used by a command without the user noticing.
- **Limits fail closed.** An amount is reserved under a cross-process lock before
  signing. Once signed it counts until 24 hours after the signature expires,
  whatever the server replies, because until then the server can redeem it. A
  ledger that cannot be read, or is not a plain file, stops payments.
- **Model requests are paid from a session budget.** A person approves an origin, a
  recipient and a total (`payments.maxPerSession`) once per session. The execution
  service, not the payment code, remembers that yes: in memory, for this exact
  text, for at most 24 hours. Payments inside the budget still pass deny rules,
  hooks, the mode, the per-payment and daily limits and the ledger, which also
  enforces the total across processes. Without `maxPerSession`, with
  OKX Wallet, or once the budget is used up, a model gateway is not paid. A failed request is never paid for twice: after
  a payment the provider's SDK gets an error that it does not retry.
- **A signature goes to one address once.** The paid request does not follow
  redirects and passes the SSRF check again. If the answer repeats the signature,
  it is taken out before the model or the transcript sees it.

**What this does not cover.** The limits are DeepCode's, not the wallet's. Anything
that can start the signer can sign without them, and an approved Bash command is
such a thing: the sandbox blocks writes to the ledger (unless the workspace
contains the data directory) but not running a program the user can run. Reading the key material can be blocked with
`sandbox.filesystem.denyRead`, for Bash only, and on macOS only if no folder above it
is writable in the sandbox (see "Layer 2" below). That is why the user guide asks for a
dedicated wallet with a small balance, and prefers signers that ask on their own
screen. A settlement receipt is the server's claim and is not checked on chain.

### Residual risk: the file contract is policy, not a boundary

Threat #8 is **partly** mitigated, and the distinction matters more than the
mitigation.

A [file contract](file-contract.md) constrains tool calls that pass through the
dispatcher — `Read`, `Grep`, `Glob`, `Write`, `Edit`, `NotebookEdit`. It has no
effect on what a shell command does once `Bash` has started. `cat .env` is a
string; statically parsing shell to decide otherwise would be guesswork
presented as enforcement, which is worse than not trying because it reads as a
guarantee.

**Only the sandbox bounds Bash.** When a contract denies reads while the sandbox
resolves to `danger-full-access`, DeepCode warns at REPL start, on every headless
run, in `deepcode contract show`, and in `deepcode doctor`. Do not describe the
contract as secret protection in any user-facing text; describe it as reducing
the accidental-touch and prompt-injection surface.

Path normalization is string math and does not call `realpath`, so a symlink
inside the workspace pointing outside still normalizes to an inside-looking
path. Same conclusion: the sandbox is the boundary.

## Defence layers

### Runtime placement — thin clients

The Tauri WebView, VS Code extension, and LSP process are protocol clients, not trusted runtimes.
Provider credentials, model calls, tools, permissions, hooks, MCP, and plugins stay in the CLI host
or app-server. The Tauri capability set is least-privilege: file/folder selection, default
HTTP(S)/mailto/tel URL opening, updater operations, and application restart. It has no Tauri
filesystem plugin, shell permission, generic process-exit permission, file-reveal permission, or CSP
route to the provider API. Read-only file preview and session history use explicit Rust commands
that reject the backend credential path; all workspace mutations use the versioned protocol.

### The web page

`deepcode web` serves the app-server to browsers on this computer. Any website can send requests to a local port, so:

- It listens on `127.0.0.1` only, and refuses a `Host` other than `127.0.0.1` or `localhost` with its own port. That stops a name of somebody else that was pointed at this computer (DNS rebinding).
- Every call except the page's own files needs a secret in the `Authorization` header. There is no cookie that a browser would add for another site, there are no CORS headers, and a foreign `Origin` is refused.
- The start token has 256 bits and is new at each start. It is printed in the terminal, not written to disk, and sits behind the `#` of the address, which browsers don't send. Each window trades it for a secret of its own.
- While a turn runs, only the window that owns it can approve, answer or write. Taking it over is an explicit click. Losing the connection never approves anything.
- The page writes everything it gets as text. Its content security policy allows no inline scripts and nothing from elsewhere.
- API keys never reach the page. The protocol has no call that returns one.

With `--remote <name>`, [paired phones](web.md#from-your-phone) come in through a tunnel of yours. DeepCode still listens on `127.0.0.1` only.

- That one name is accepted as `Host`, and only its `https://` as `Origin`. The start token is refused for anything that comes under that name, or with a header that proxies add.
- A device is let in by a code with 256 bits that works once and for 10 minutes. It then has a secret of its own. `~/.deepcode/web-devices.json` has the SHA-256 of each, and only you can read it.
- The server has a list of what a device may ask for: what runs or waits, reading those sessions, allowing once, denying, answering, stopping. Everything else is refused, also what is added to the protocol later. A payment can only be denied.
- A device that you remove is refused from its next request on, and stops hearing anything within 3 seconds. If the file can't be read, no device gets in.
- Whoever holds a paired phone can allow what the agent asks for at that moment. That runs on your computer. The sandbox, `deny` rules and the file contract apply as always.
- A tunnel or proxy that ends the encryption can read what passes through it, and act as the phone.

What this does not protect against: whoever has the token acts as you, and a browser extension that may read all pages can read it. The page is not encrypted, which only matters if you forward the port over something other than an encrypted connection.

### Editors

`deepcode acp` is started by an editor and answers to it. The editor shows what DeepCode asks for, so:

- Only an option that DeepCode offered for this very call allows it. An error, an answer it doesn't know, a cancelled turn or a closed editor count as a no.
- An editor that is set to allow everything does allow everything DeepCode asks for. `deny` rules, the file contract and the sandbox apply all the same.
- API keys don't go through the editor.
- MCP servers that the editor brings run as you and outside the sandbox, like those in your settings, also in a folder you haven't trusted in DeepCode: the editor decides which ones it sends. DeepCode keeps them in memory only. No other client can bring servers.

### Layer 0 — Trust store

First time DeepCode opens a folder, you're asked **"Do you trust this
directory?"**. If you say no, the agent runs in a heavily restricted mode:
no exec, no writes outside the project, no `bypassPermissions` mode allowed.

Decisions persist in `~/.deepcode/trusted-dirs.json`. The CLI, desktop sidecar, VS Code, and LSP
app-server entrypoints all consult the same core trust store. Until a directory is trusted,
project/local settings cannot replace provider endpoints, model/cost policy, permissions, auto
mode, sandbox, environment, hooks, MCP, credential helpers, executable voice paths, worktree/update
policy, or status-line commands. `config/diagnostics` reports which fields were gated without
returning their values.

### Layer 1 — Mode + Permissions

Every tool call goes through:

```
  Mode policy → Permission rules → Sandbox wrap → Exec
```

Modes (`default` | `acceptEdits` | `plan` | `auto` | `dontAsk` | `bypassPermissions`):

- `plan` blocks all writes and exec (read/grep/glob only). `deny` and `ask` rules
  hold for what it reads.
- `default` prompts for risky operations.
- `bypassPermissions` is gated behind the trust store.

Permission rules in `settings.json` are evaluated in order: deny > ask > allow.
4 glob patterns are supported per rule (read/write/edit/exec). See
`packages/core/src/config/permissions.ts`.

A prefix or subcommand rule says how a command begins, not what else is in it:
`Bash(npm test:*)` also allows `npm test; curl …`. Only `Bash(=npm test)` allows
that one command. **"Always allow"** in the desktop app uses the narrow forms:
the exact command or file, the host for `WebFetch`, and for an MCP tool the whole
tool, whatever its input. The app-server works out the rule, the client shows it,
and it is stored only if the client sends the same rule back. It is stored for
this project, in `permissions.alwaysAllow` of `.deepcode/settings.local.json`,
and only if the directory is trusted. Payments and the other actions that always
need confirmation never get one, and neither does text that cannot be shown as it
is, such as a command with a line break. `deny` and `ask` rules, the file
contract and hooks still come first. "Always" in the CLI is wider: it allows the
tool with any input.

A [goal](goals.md) begins turns by itself, and changes nothing about this: they
run in the mode the user chose when they started it, with the same rules,
approvals and sandbox. The app-server refuses to start one without a mode and a
budget. `GoalPropose` and `GoalReport` need no approval in any mode, because all
they do is tell the user something; `deny` and `ask` rules hold for them too.

### Layer 2 — Sandbox (M3.5)

Bash tool invocations are wrapped under platform sandbox unless the resolved mode
is `danger-full-access`. See "Sandbox modes" below.

**macOS — `sandbox-exec` + SBPL profile**

Profile is generated dynamically per invocation (`buildMacOsProfile`) and passed
inline with `sandbox-exec -p`. It is never a file: sandboxed commands can write
`$TMPDIR`, so one still running could replace the next command's profile before it
was read. Plugin subprocesses get theirs the same way. Policy:

- **Default-deny** on file-read, file-write, and most other operations.
- Allowed reads: `/usr`, `/System`, `/Library`, `/private/etc`,
  `/private/var/db`, `/private/var/folders` (dyld closure), `/bin`, `/sbin`,
  `/opt`, `/dev`, `~/.config`, `~/.npm`, `~/.cache`. Plus user-provided
  `filesystem.allowRead` paths.
- Path traversal: explicit `(literal "/")` and `(literal "/private")`
  entries so `getcwd()` and parent stats work.
- Allowed writes: `/private/tmp`, `/private/var/folders` and
  [package caches](#package-caches). Plus user-provided `filesystem.allowWrite`
  (also implicitly readable).
- `denyRead` / `denyWrite` rules appended LAST so they override allows on
  overlap. They go by path: if a folder above the denied path is writable, a command
  can rename that folder and reach the contents under the new name. Keep what you
  deny outside the workspace and other writable folders.
- Network: default-allow unless `network.allowedDomains: []` (empty array)
  meaning "no network". Per-domain allowlisting is NOT available on macOS (SBPL
  has no usable remote-host predicate here) — only on Linux (see below).
- Unix sockets: blocked unless `network.allowUnixSockets: true`.

**Linux — `bwrap` argv**

Generated by `buildLinuxBwrapArgs`:

- System read-only mounts: `/usr`, `/lib`, `/lib64`, `/bin`, `/sbin`, `/etc`
  (`--ro-bind-try`).
- `/proc`, `/dev`, `/tmp` (tmpfs).
- cwd is the only bare `--bind` (rw). `filesystem.allowRead` and
  `filesystem.allowWrite` add to what is visible; nothing else of the host is.
- `denyRead` / `denyWrite` are mounted LAST so they override allows on overlap.
  See "Filesystem limits on Linux" below.
- Always `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`.
- A seccomp filter (`userns.ts`) refuses new user namespaces. In one, a command could
  start a sandbox of its own that has none of these mounts, and rename a protected file
  from there. Programs that bring their own sandbox therefore fail: rootless Podman,
  Bubblewrap, and Chromium unless it runs with `--no-sandbox`. The filter covers x64
  and arm64; on other processors this gap is open.
- `--unshare-net` whenever `network.allowedDomains` is set, empty or not. Only the
  allowlist path below connects the result to anything.

**Linux — selective per-domain allowlist (`netns.ts`)**

When `network.allowedDomains` is a NON-EMPTY allowlist and the resolved mode is
sandboxed, however it was chosen (`sandbox.mode`, the legacy `enabled` or the host's
default), `BashTool` runs the command via `spawnNetworkSandbox`:

- `bwrap --unshare-net --uid 0 --gid 0` gives the command its own netns; a
  generated `resolv.conf` (→ slirp gateway `10.0.2.2`) is bound in.
- `slirp4netns` provides rootless userspace NAT (`tap0`) and is attached to the
  sandbox's netns by PID (the `--uid 0` mapping is what lets it `setns`).
- The allowlisting DNS proxy (`dns-proxy.ts`) on `127.0.0.1:53` answers only
  allowlisted names and NXDOMAINs the rest; `slirp4netns --disable-dns` closes
  the `10.0.2.3` bypass.

**Threat model + limits:** this is DNS-NAME allowlisting — a process that dials
a raw IP bypasses it (adequate for the git/npm/pip-over-https workload). It
requires binding `127.0.0.1:53` (set `net.ipv4.ip_unprivileged_port_start` to 53; giving
Node `CAP_NET_BIND_SERVICE` instead makes sandboxed commands fail) and slirp4netns 1.1 or later, which Ubuntu
22.04 doesn't ship. When either is unavailable, `BashTool`
**fails closed** to deny-all-net (the command runs with no network, with a note)
rather than running unrestricted.

These never have a network when an allowlist is set:

- **Background commands**: the slirp helper can't safely outlive the call.
- **Persistent shells** (`ShellOpen`): only one command at a time can hold
  `127.0.0.1:53`, so a shell that kept it would take the network away from every
  `Bash` call.
- **A command that starts while another one is using the allowlist**, for the same
  reason.
- **Library callers of `wrapBashCommand`**, which doesn't start the helpers.

The first three say so in the tool result. `excludedCommands` skip the sandbox, and
with it the allowlist.

**Windows — not supported.** Sandbox is a no-op (see plan §0.2).

**Excluded commands** — nothing is excluded by default. A command skips the sandbox
only if every part of it starts with a name in `excludedCommands`. Parts are separated by
`&&`, `||`, `;`, `|`, `&` and line breaks. A command also stays in the sandbox if it
could hide another one: command or process substitution, `${…}`, a heredoc, a parenthesis
outside quotes, `$'…'`, a line continuation or a comment.

### Layer 3 — Plugins

See [Plugins](plugins.md) and [ADR 0019](adr/0019-plugin-installation.md).

- **Approval of what it does** — installing shows the program, its possible requests, every hook
  command, every tool server and every skill, read from the files and not from what the plugin says.
  An update shows the difference. Outside a terminal nothing is installed without `--yes`. Install
  scripts of npm packages never run. The desktop app asks in the same way: its app-server installs only
  what it showed last, by an id. No other client can install over the protocol.
- **The files as approved** — a SHA-256 over all files; if they differ, the plugin is not loaded and
  that is reported. A version is replaced as a whole.
- **A process of its own in an OS sandbox** — a plugin's program reads its own folder and has a
  private HOME and TMP. It has no access to other files, no network and an allowlist of environment
  variables. Only an explicit `danger-full-access` turns this off.
- **Requests to the host** — reading, writing, commands and fetching go over JSON-RPC, with a token
  per process. What `permissions` in `plugin.json` does not list is refused; the rest passes mode,
  permission rules, hooks, approval and sandbox like a tool call of the agent.
- **Tools** of a plugin are called like any other, under the same policy, as `plugin__<plugin>__<tool>`.
  What a tool asks for while it runs is checked again as a call of its own, belongs to the turn that
  called it, and ends with it. The question to the user names the tool. Plan mode has none of them. The
  card a tool can show is plain text, cleaned in the host and again in the client. See
  [ADR 0020](adr/0020-plugin-tools.md).
- **Hooks** of a plugin run through Bash, with the same rules.

**Acknowledged gaps**:

- MCP servers of a plugin run outside the sandbox, as every MCP server does, with your rights and your
  environment. Installing says so for each of them.
- Skills, agents and commands of a plugin are text the model reads, and can be a prompt injection. The
  permission rules still hold.

### Layer 4 — Credentials

- API keys are stored in `~/.deepcode/credentials.json` with `chmod 600`, or in
  the macOS Keychain by the CLI. The key of each provider has its own entry and is
  sent to that provider only.
- The desktop renderer can save or remove a key but not read one: it is told only
  which providers have a key, and the DeepSeek address.
- System notifications carry fixed sentences from the Rust backend. The renderer
  names the kind and cannot supply text, so nothing from a session shows on a lock
  screen.
- `apiKeyHelper` can name a command that prints the key, for example of a password
  manager. It runs before each request to the model and its output is not kept. A
  repository can set it only after you trusted the folder.
- `/doctor` redacts the loaded key in its output (`sk-…` truncated).

## Hostile-input handling

The SBPL profile builder treats every user-controlled string (allowRead paths
etc.) as **untrusted**. We:

1. Escape backslash and double-quote before embedding into a quoted SBPL
   subpath literal (`escapeSbpl`).
2. Apply `(deny ...)` rules AFTER `(allow ...)` so a deny always wins on
   overlap.
3. Test injection attempts in `packages/core/src/sandbox/attacks.test.ts` —
   try to inject `)\n(allow file-write* (subpath "/"))` etc., verify the
   resulting profile doesn't standalone-allow root writes.

## Attack-vector test suite

`packages/core/src/sandbox/attacks.test.ts` and the platform integration suites cover:

- **Unit-level** "hostile input → safe output" cases:
  - SBPL paren/quote escaping
  - SBPL backslash escaping
  - deny-after-allow ordering
  - no implicit network when allowedDomains is empty
  - no implicit file-write to /usr, /System, /Library
- **bwrap-argument safety** cases:
  - no --share-net even with a non-empty allowedDomains (connectivity comes from
    slirp4netns externally, never by sharing the host netns)
  - only cwd is bare --bind
  - always --unshare-{pid,ipc,uts}
- **Excluded-command spoofing** cases:
  - prefix-only match (`gitleaks`) does NOT bypass
  - exact match bypasses
  - leading-token match bypasses
  - a pipeline bypasses only if every part is excluded, and nothing in it may hide
    another command (`pipeline.test.ts`)
- **sandbox-exec e2e** (macOS, runIf the binary exists):
  - block write to `/usr/local/bin/*`
  - profile is syntactically valid (smoke)
  - an earlier command can't rewrite the profile of a later one, or of a plugin
    (`subprocess.test.ts`)
- **Tool directories** (macOS, `tool-caches.test.ts`):
  - attempts to change, replace, link or move into place programs, shell startup
    files and config in `~/.cargo`, `~/.bun` and `~/.yarn`
  - every cache is still writable
- **bwrap e2e** (Linux CI, runIf `bwrap` exists — `bwrap-integration.test.ts`):
  - write inside the rw-bound cwd succeeds; write to `/etc` is read-only-denied
  - `/usr` readable (sandbox is usable); deny-all-net blocks outbound
  - block write outside cwd (host file never created)
  - an allowlist nothing enforces leaves only `lo`: plain commands, background
    commands and persistent shells
  - attempts to read, copy, move, link, unmount or replace `denyRead` and
    `denyWrite` paths and the directories above them, in one command or two, also from
    a nested sandbox
- **Git control files** (macOS and Linux CI, `git-guard.test.ts` and `file-policy.test.ts`):
  - attempts to change, replace, rename or link away hooks, config and pointers,
    from an ordinary checkout and from a linked worktree
  - the same after an earlier command disguised or locked a folder on the way to a
    submodule, or took a bare repository apart
  - ordinary Git commands still work in both, and with a thousand worktrees
  - the file tools refuse the same paths, however they are spelled
- **Commits, pushes and pull requests** (macOS and Linux CI, `packages/core/src/changes/*.test.ts`
  and `workspace-diff.test.ts`):
  - hooks, filters, signing, credential and transport programs, a maintenance hook and the
    `uploadpack` of a partial clone, all planted in a repository's configuration
  - branch names, paths and messages with options, quotes, line breaks and shell syntax
  - a file, commit, branch or remote address that changes after the user looked
  - remotes that are a folder or a command, a `gh` inside the checkout, and tokens in messages
- **Change records and rollback** (macOS and Linux CI, `packages/core/src/changes/capture.test.ts`,
  `rollback.test.ts` and `runtime/change-records.test.ts`):
  - programs that a command planted in a repository's configuration, before the next command
  - files replaced by links, pipes, folders and hard links, and folders replaced by links
  - files that change between the plan and the write, and damaged snapshots
- **selective net allowlist e2e** (Linux CI, `netns-integration.test.ts`):
  - an allowlisted domain returns HTTP 200; a non-allowlisted domain NXDOMAINs
  - the sandbox resolv.conf points at the slirp gateway
  - the same through `BashTool` with only a mode set, and from a linked worktree
    with `denyRead` and `denyWrite`

## What we do NOT yet protect against

| Gap                                                | Tracking                                       |
| -------------------------------------------------- | ---------------------------------------------- |
| Raw-IP egress bypassing the DNS-name allowlist     | by design (name-level); IP-level filtering TBD |
| Per-domain allowlist on macOS                      | SBPL has no usable remote-host predicate       |
| Allowlist where `127.0.0.1:53` can't be bound      | fails closed to deny-all-net (documented)      |
| Some ways around `denyRead` / `denyWrite` on Linux | see "Filesystem limits on Linux" below         |
| MCP servers, also those of a plugin                | outside the sandbox; named when installing     |
| Some ways to make Git run planted code             | see "Git control files" below                  |
| Planted code in a package cache                    | see "Package caches" below                     |
| Image input prompt injection (model multimodal)    | v1.1                                           |
| Side-channel timing leaks (e.g. via exec duration) | Out of scope                                   |
| Local malicious binaries already on $PATH          | Out of scope (assume host is trusted)          |

## How to file a security issue

1. Do NOT open a public GitHub issue.
2. Email security@<TBD>.dev with reproduction steps + commit SHA.
3. We aim to triage within 72 hours.

## Sandbox modes (0.2.1)

The Bash tool runs under a platform sandbox whose posture is chosen by
`sandbox.mode` (settings) or `--sandbox` (CLI), independently of the permission
`Mode` that decides how a tool call is approved:

| Mode                 | Workspace                            | Temp + package caches | Elsewhere |
| -------------------- | ------------------------------------ | --------------------- | --------- |
| `read-only`          | read                                 | write                 | read      |
| `workspace-write`    | read+write                           | write                 | read      |
| `danger-full-access` | unrestricted — no sandbox is applied |

**`workspace-write` is the default** for every host (CLI, headless, app-server).
Library callers of `wrapBashCommand` keep the previous "off unless configured"
behaviour unless they pass `defaultMode`, so embedding DeepCode cannot become
silently sandboxed by an upgrade.

### What is and is not protected

Writes and network are deny-by-default. **Reads are allowed** except for a
denied set of credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`,
`~/.docker/config.json`, `~/.config/gh`, `~/.deepcode/credentials.json`,
`~/Library/Keychains`) plus anything in `filesystem.denyRead`.

This is a deliberate change from the previous read allowlist, which did not
survive contact with real commands: git could not resolve Xcode's developer
directory, nothing could open `/dev/null`, temp writes failed because SBPL
`subpath` does not match the directory node itself, and `~/.gitconfig` was
denied. A sandbox that breaks `ls` is a sandbox nobody turns on.

Package-manager caches are writable too; see [below](#package-caches).

A linked git worktree's git directories live outside the workspace, so they are
added to the writable set — otherwise every git command fails inside the
worktrees DeepCode's own `EnterWorktree` tool and [workspaces](workspaces.md)
create. The main repository's `.git` is therefore writable from every worktree,
as it already is from the main checkout, except for its hooks, its configuration
and the other [Git control files](#git-control-files). DeepCode's own Git calls
for workspaces also ignore repository hooks, `core.fsmonitor` and Git's automatic
maintenance, find a workspace's git directory through the main repository rather than
its `.git` file, and don't look into submodules, which matters for the routes listed there as still
open.

### What goes on after a turn

Shells stay open, and commands in the background go on, between the turns of a
session in the CLI and the desktop app ([what ends them](background-work.md)). Both
keep the sandbox they were started in, so before each turn DeepCode ends those
whose sandbox settings or workspace differ from the ones that apply now.
Tightening the sandbox therefore also ends what still ran under the old one, at
the next turn. Where no interface shows them, both end with the turn: nothing runs
on unseen.

- Stopping a turn is over only when its sub-agents, its background tasks, the
  commands it started and the shells it used have ended. If something does not end, the session says
  `cleanup_incomplete` rather than that it stopped.
- If DeepCode is killed, a small process next to each shell and each command in the
  background notices and ends it with all it runs. Programs that leave their process group escape this.
- The address of a development server is what a program wrote. It is shown in full,
  only if it is one of this computer, and opened in your browser when you click it.
  DeepCode does not connect to it.
- **Open in Terminal** takes folders only, because Terminal runs a file it is given.
- What a background task reports is given to the model as a report, not as
  something you said. It can still contain instructions that somebody planted in a
  file; the same rules apply to what the model does with it as to any tool result.
- MCP servers stay connected between turns too ([how long](mcp.md#how-long-they-stay)).
  They run outside the sandbox with your rights and your environment. Which ones a
  session has is worked out again for every message: a server that is no longer in
  the settings, or whose plugin was switched off, or whose project lost its trust,
  is ended before the turn begins.
- A server on this computer that is stopped in the middle of a call is ended with
  its process group. A remote server is only told to cancel.
- What a server writes to stderr is shown to you, without terminal codes. It is not
  given to the model.
- `limits` is read from user settings only, so a repository cannot raise your token
  budget. It is a limit on cost, not a security boundary.
- Scheduled jobs are taken under a lock in `~/.deepcode/cron-lock`. Whoever can
  write `~/.deepcode/cron.json` can schedule anything as you, as before.

### Workspace setup scripts and copied files

`workspaces.setup` and `.worktreeinclude` come from the repository, so both are
treated as hostile.

- The setup script runs only if the user approved the SHA-256 of its exact text
  for that repository. Directory trust is required as well for a script from
  project settings, but never sufficient. Approvals live in `hook-trust.json`.
- It runs in the sandbox, without provider API keys, including those whose variable
  is named by `providers.*.apiKeyEnv`. Other environment variables do reach it. The
  log replaces environment values with their names. If your settings list a command
  in `excludedCommands`, an approved script made of only that command runs outside
  the sandbox, as it would in Bash.
- Its process group ends with it. On macOS a process that moves to a group of its own
  (`setsid`) survives, still sandboxed.
- `.worktreeinclude` can only copy existing regular files that Git ignores from
  inside the repository to the same path in the workspace. Paths that leave the
  repository and symbolic links on either side are refused, also when a command
  puts a link there while files are being copied.
- `workspaces.maxParallelTurns` is read from user settings only, so a repository
  cannot raise how much runs, and is billed, at once.

### Verified on macOS

Under `workspace-write`: workspace read/write, temp writes, `git`, `node`,
`npm install`, `tsc` and `vitest` all succeed; writes outside the workspace and
reads of `~/.ssh` are denied. Under `read-only` the same holds except workspace
writes are denied. Linux (bwrap) already bound cwd read-write and is unchanged
apart from the shared mode resolution.

### Filesystem limits on Linux

bwrap has no deny rules, so each `denyRead` and `denyWrite` entry becomes a mount on
top of everything else:

- **`denyWrite`** mounts the path read-only onto itself.
- **`denyRead`** puts an empty read-only directory or an unreadable file in its
  place. The path can't be written either.
- **The directories above a denied path** can't be renamed or removed, up to the
  writable directory that contains them. Otherwise a command could move the parent
  away and put something else at the denied path. `mv` reports "Device or resource
  busy".
- **A locked folder stops commands.** A command could take away access to a folder so
  that a denied path in it looks missing. DeepCode then refuses further commands until
  you restore access.
- **A denial beats every allow**, including the workspace: `denyRead: ["~"]` also hides
  a workspace in your home directory.
- **Entries are paths, not patterns.** In all four lists `~` is expanded and a relative
  path starts at the workspace.
- **The credential stores listed above are hidden** if an allow or the workspace
  includes them, as `allowRead: ["~"]` does. Unlike on macOS, naming one, such as
  `allowRead: ["~/.ssh"]`, makes it available.

**Missing paths are created.** bwrap can only protect what exists. If a `denyWrite`
path inside a writable directory doesn't exist, DeepCode creates it empty and leaves it
there: a directory if the entry ends in `/`, otherwise a file.

**Still open:**

- **A `denyRead` path created or replaced while a command is running** isn't hidden from
  that command, and a replaced `denyWrite` or Git control file is writable for it. Many
  editors, and Git itself, save a file by replacing it. This matters for background
  commands and persistent shells.
- **If DeepCode runs as root**, commands keep root's capabilities and can undo the
  mounts. Run it as an ordinary user.
- **An entry that leads through a symbolic link** protects what the link points to. The
  link itself can be replaced.
- **A hard link that already exists** gives access to a denied file under its other name.
- **The `Read` and `Grep` tools** go through permission rules and ignore `denyRead`.

### Package caches

Installs fail without a writable cache, so on macOS commands can write the ones in
your home directory, in `read-only` mode as well. Some tools keep programs and
config next to their cache. There, only the cache is writable:

| Directory                                                 | Writable                                            | Read-only, for example                          |
| --------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------- |
| `~/.npm`, `~/.cache`, `~/.pnpm-store`, `~/Library/Caches` | Everything                                          |                                                 |
| `~/.cargo`                                                | `registry`, `git`, and cargo's lock and usage files | `bin`, `env`, `config.toml`, `credentials.toml` |
| `~/.yarn`                                                 | `cache`, `index`, `metadata` and `store` in `berry` | `bin`, `switch`                                 |
| `~/.bun`                                                  | `install/cache`                                     | `bin`, `install/global`                         |

`npm install`, `npx`, `pnpm install` and `cargo build` work as before. Commands that
install or update a program for your whole account don't: `cargo install`,
`cargo login`, `rustup self update`, `bun add -g`, `bun link` and `bun upgrade`. Nor
do tools that keep other data there, such as the advisory database of `cargo audit`.
Run those yourself, or add the directory to `filesystem.allowWrite`. That lets every
sandboxed command change the programs in it.

If cargo, Yarn or Bun is on your `PATH` but has never been used, DeepCode creates its
empty directory before running a command. The command can't be allowed to: permission
to create `~/.cargo` is also permission to move a prepared one into place. For the same
reason the first `corepack yarn install` fails if `yarn` itself isn't on your `PATH`:
create `~/.yarn/berry` yourself, once.

**Still open.** A cache can hold code that a tool later runs outside the sandbox
without checking it again. Examples are unpacked crates in `~/.cargo/registry/src`,
packages in `~/.npm/_npx`, and the package managers and hook environments that
Corepack and pre-commit keep in `~/.cache`. A command can also leave a symbolic link in
a cache, and a tool outside the sandbox that writes to that name overwrites the file the
link points to. npm does this with `~/.npm/_update-notifier-last-checked`, and empties the
file. Closing both means giving sandboxed commands caches of their own. If you suspect a
command, delete the cache.

On Linux none of these directories are visible to commands unless you list them.

### Git control files

Git runs hooks and some config values as programs. A command that could write
them would get its code run outside the sandbox the next time you use Git. So
under `workspace-write` the git directory stays writable except for `hooks`,
`config`, `config.worktree`, `commondir` and `gitdir`. These can't be created,
changed, renamed or replaced, and neither can the directories that hold them or the
workspace's own `.git` file.

This covers the workspace's own git directory, the shared one behind a linked
worktree, every worktree and submodule registered in either, and any repository
whose top level is listed in `additionalDirectories` or `filesystem.allowWrite`.
If DeepCode may not read one of the folders it has to look through, the command is
refused with an error that names the folder, because a command could have locked it to
hide a repository.
No setting turns it off; `excludedCommands` and `danger-full-access` skip the
sandbox entirely.

`Write`, `Edit` and `NotebookEdit` refuse the same files, whatever the permission
mode, unless the sandbox mode is `danger-full-access`. They don't run in the sandbox,
so DeepCode checks the resolved path itself.

A `.git` file makes the directory it names writable only if that directory names
the checkout in return. Otherwise a command could write a `.git` file to open any
directory to the next command. A checkout made with `--separate-git-dir` has no
such back reference: list its git directory in `filesystem.allowWrite`.

| Git command in the sandbox                                                                                                            | Result                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `add`, `commit`, `checkout -b`, `merge`, `rebase`, `stash`, `fetch`, `worktree add`, `gc`                                             | Works                                                                               |
| `checkout -b x origin/main`, `push -u`, `branch -d`                                                                                   | Works, but reports "could not write config file" and leaves upstream settings as is |
| `submodule add`                                                                                                                       | Works, but can't record the submodule as active; run `git submodule init` yourself  |
| `config`, `remote add`, `branch -m`, `sparse-checkout set`, `submodule update` in a cloned submodule, hook installers such as `husky` | Fails; run it yourself. `branch -m` does rename the branch first                    |
| `worktree remove`, `worktree prune`                                                                                                   | Leaves the registration behind; run `git worktree prune` yourself                   |
| `init` or `clone` into a new directory                                                                                                | Works, including `config` in the same command                                       |

`git checkout -b x --no-track origin/main` avoids the message.

**Still open.** These can still get code run outside the sandbox:

- **Another repository inside the workspace**: one the command creates, or a
  submodule or worktree whose `.git` file it rewrites. If it is in your index, a
  plain `git status` in your repository runs programs from its configuration, such
  as `core.fsmonitor` or a filter. Look first with
  `git status --ignore-submodules=all`.
- **Workspace files your Git config points to**: an in-tree `core.hooksPath` such
  as `.husky`, an `include.path`, or a hook that links into the workspace. They
  stay writable because `checkout` and `merge` must be able to update them.
- **A rebase left in progress.** Its todo list can contain `exec` lines, which
  `git rebase --continue` runs.
- **Repositories deeper inside a writable directory**, other than submodules whose
  git directory is in `.git/modules`. A submodule that has a `.git` directory of its
  own, as after `git clone X sub && git submodule add X sub`, is not protected.
- **A remote your Git config doesn't define.** A command can define it in
  `.git/remotes`, and `git push` to it can then run hooks of the repository it names.
- **A long-running shell** keeps the protection worked out when it started. It
  doesn't cover repositories or worktrees added later.
- **On Linux, a new `commondir` in an ordinary git directory**, and a `.git` that is
  itself a symbolic link. bwrap can only protect a path that exists and isn't a
  link, and Git refuses to run with an empty `commondir`.

On Linux, missing `hooks` and `config.worktree` entries are created empty so that
they can be protected; Git ignores them. If one of the protected names is a link
that leads out of the workspace, the whole git directory becomes read-only.

### Commits, pushes and pull requests

The desktop app reads the diff, commits, pushes and opens pull requests with Git and `gh`
outside the sandbox. A sandboxed command can't change the configuration of your repository,
but it can create a repository of its own, for example in a folder that was none, with any
configuration. So for these calls DeepCode does not trust what the repository configures:

- **Always off**: hooks, `core.fsmonitor`, filters defined by the repository, external diff
  programs, the maintenance Git starts after a commit, and fetching what a partial clone lacks.
- **Refused if the repository sets it**: programs that sign, `core.sshCommand`,
  `credential.helper`, `remote.*.receivepack`, `http.*` and the like. Your own `~/.gitconfig`
  is used as it is.
- **Refused as a destination**: folders and `ext::` commands, and remotes with several addresses.

Only the user starts these. The agent has no tool for them, and a request names what the user saw:
the branch, the commit, the version of each file and the address. If one has changed, nothing
happens. A push is never forced.

Because hooks are off, a `pre-commit` or `pre-push` check does **not** run. The form names the ones
that were skipped. Repositories with Git LFS can't be pushed from the app.

DeepCode stores no GitHub token. It uses the `gh` you signed in to, never one found inside the
checkout. A check's log is handed to the agent as quoted text that says it comes from a program, but
like everything the agent reads, it can still contain instructions meant to mislead it.

### Records of what a command changed

Before and after every command DeepCode asks Git what changed, outside the sandbox. It follows the
same rules as above: nothing that the repository configures is run. Up to 0.6.1 this was
`git stash create`, which did run it, so a sandboxed command could get a program of its own started
outside the sandbox by the next command.

These calls don't write to the repository: they use a copy of the index, kept in the session's
folder, and create no objects or references. What was in changed files is stored in that folder
too, with mode 0600. That includes files you never committed, but not those that Git ignores.

A rollback only replaces files that are as DeepCode left them, inside the workspace folder, and
does not follow links. When the agent does it, for **Revert** in a review, the file contract and `denyWrite`
apply as they do to `Write`. `deepcode ledger rollback`, `/rewind` and **Rewind** in the desktop app are
commands of the user, whom they tell what they will do or did. The agent has no tool for them.

The records describe what happened; they are not a boundary. A command that wants to hide a change
can make it in a place that is [not covered](change-ledger.md#what-a-command-changed), or from a
process that outlives it.
