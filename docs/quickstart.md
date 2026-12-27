# DeepCode Quickstart

DeepCode is a coding agent with **DeepSeek** as the default provider. Kimi/GLM support and the optional Claude Agent SDK engine are described in the [multi-model guide](multi-model.md). The repository includes a **CLI**, a **macOS desktop app**, and VS Code/LSP integrations. Version 0.6.1 provides a VSIX and a standalone CLI tarball on [GitHub Releases](https://github.com/oratis/deepcode/releases/tag/v0.6.1). The macOS app is signed and notarized separately; the one to download is [v0.5.3](https://github.com/oratis/deepcode/releases/tag/v0.5.3). The CLI is also published to npm, which can be a version behind. Versions 0.5.2 and earlier must install the v0.5.3 DMG manually once to migrate to the new automatic-update public key. See the [Harness implementation progress](HARNESS_IMPLEMENTATION_PROGRESS.md) for implemented and remaining work.

> Requirements: **Node 22 and pnpm 9** to build the CLI from source. A **DeepSeek API key** (get one at
> <https://platform.deepseek.com/>). macOS 12+ for the desktop app.

---

## CLI (macOS + Linux)

Install Node 22, download `oratis-deepcode-0.6.1.tgz` from the release, then run:

```bash
npm install -g --omit=optional ./oratis-deepcode-0.6.1.tgz
deepcode --help
```

This installs the native runtime without fetching the optional experimental Claude SDK.
Alternatively, build the tagged source and define a command for the current shell:

```bash
# Node 22 + pnpm 9
git clone --branch v0.6.1 https://github.com/oratis/deepcode.git
cd deepcode
pnpm install --frozen-lockfile
pnpm build
deepcode_checkout="$PWD"
deepcode() { node "$deepcode_checkout/apps/cli/dist/cli.js" "$@"; }
deepcode --help
# First run walks you through setting your DeepSeek key
deepcode
```

The `deepcode` function remains available in this shell after changing project directories. In another shell, define it again or invoke the built CLI by its absolute path.

On first launch DeepCode asks for your DeepSeek API key and stores it in the
macOS Keychain (or `~/.deepcode/credentials.json`, `chmod 600`, on Linux). You
can also set it via environment variable:

```bash
export DEEPSEEK_API_KEY="sk-..."     # X-Api-Key
# or, for a Bearer token / CI:
export DEEPSEEK_AUTH_TOKEN="..."
```

### Everyday use

```bash
deepcode                                   # interactive REPL in the current repo
deepcode -p "fix the bug in src/auth.ts"   # headless one-shot, prints the result
deepcode --mode plan                        # read-only "plan" mode (no writes)
deepcode --model deepseek-v4-pro --effort high   # deeper reasoning
```

- **Models**: `deepseek-chat` (Flash without thinking, default) · `deepseek-flash` (thinks first) ·
  `deepseek-v4-pro` (thinks first, costs more). See [models and thinking](multi-model.md#deepseek).
- **Effort**: `low | medium | high | xhigh | max` — raises the per-turn output
  budget (DeepSeek caps output at 8192 tokens).
- **Modes**: `default` (ask before risky tools) · `acceptEdits` · `plan` ·
  `dontAsk` · `bypassPermissions`.

### Headless / CI

`-p`/`--print` runs a single prompt and exits. Combine with `--output-format json`
for machine-readable output. Exit codes: `0` ok · `1` generic · `2` bad-input ·
`3` api/auth · `4` output/turn budget exhausted · `5` aborted · `6` blocked (see below).

```bash
deepcode -p "summarize the architecture" --output-format json
```

For long-lived CI tokens, run `deepcode setup-token` once and store the printed
token as `DEEPSEEK_AUTH_TOKEN` in your CI secrets.

### While it works

A message you write while the agent works reaches it after its current step: type it
in the CLI, or press **⌘Enter** in the desktop app. See
[long turns and long conversations](conversations.md).

### Long runs

Set how many tokens a turn may use with `--token-budget <n>` or under **Settings →
General** in the desktop app. Shells that stay open, background tasks and what
stops them are described in [work in the background](background-work.md).

### MCP servers

Servers listed under `mcpServers` in your settings give the agent more tools. `/mcp`
and **Settings → MCP servers** show which are connected. See [MCP servers](mcp.md).

### Scheduled jobs

`CronCreate` (or `deepcode cron`) schedules a prompt to run headlessly on a cron
expression. Nobody is watching when it fires, so approval-requiring tool calls
cannot be answered. Each job chooses what happens then:

| `onApprovalRequired` | Behaviour                                                              |
| -------------------- | ---------------------------------------------------------------------- |
| `deny` (default)     | Refuse that one call, let the run continue                             |
| `abort`              | Stop the run, exit `6`, and log the reason to `~/.deepcode/cron-logs/` |

Pick `abort` when a partially-executed job is worse than no job — a run whose
first write was refused usually produces a confidently wrong summary otherwise.

### The permission posture of a scheduled job

A job reads the same `settings.json` you use interactively. A permissive
`permissions.defaultMode` — `bypassPermissions` or `acceptEdits` — chosen for
REPL convenience is **not** inherited by unattended runs: DeepCode clamps it to
`default` and says so in the job log.

Those are different decisions. Choosing "never ask me" while you're sitting
there watching is not the same as choosing it for a run at 3am that nobody sees.

To opt back in, say so per job:

| Field     | Effect                                                                         |
| --------- | ------------------------------------------------------------------------------ |
| `mode`    | Permission mode for this job, honoured as written — including a permissive one |
| `sandbox` | Sandbox for this job; applied only when **stricter** than ambient              |

Any extra permission rules on a job can only tighten: denies and asks are added,
allows are intersected. A job profile can narrow what runs without approval, and
can never widen it.

---

## VS Code and macOS desktop

Download `deepcode-0.6.1.vsix` from the [v0.6.1 release](https://github.com/oratis/deepcode/releases/tag/v0.6.1), run **Extensions: Install from VSIX…**, then open the DeepCode panel.

For Apple Silicon Macs, download `DeepCode-0.5.3-arm64.dmg` from the [v0.5.3 release](https://github.com/oratis/deepcode/releases/tag/v0.5.3) and drag the notarized app into Applications. The app includes its Node runtime, so a separate Node installation is not required. Automatic updates use the signed update archive and published feed. Versions 0.5.2 and earlier must install this DMG manually once because their updater public key differs. Desktop development builds require the Tauri/Rust toolchain; see [Releasing DeepCode](RELEASING.md).

---

## Configure it

Settings live in `~/.deepcode/settings.json` (user) and `<project>/.deepcode/
settings.json` (project). The desktop app's **Settings** screen edits the
user file (form or raw JSON). Common knobs: `model`, `effortLevel`, `permissions`
(allow/ask/deny matchers), `mcpServers`, `hooks`.

- **Project memory**: write a `DEEPCODE.md` in your repo — DeepCode reads it as
  durable context (supports `@import` of other files; interops with `AGENTS.md`).
- **Permissions**: `Bash(git diff:*)` matches a subcommand, `Bash(git diff *)`
  a prefix, and `Bash(=git diff)` that exact command and nothing else. Manage
  them in Settings → Permissions or in `settings.json`. Answering "always" to an
  approval adds a rule for this project only, to `permissions.alwaysAllow` in
  `.deepcode/settings.local.json`.
- **Models**: the desktop app stores a key per provider under Settings → Models.
- **Theme, language, notifications and updates**: Settings → This app. The interface
  is in English or Simplified Chinese, and follows macOS unless you choose. If no
  notification appears, allow DeepCode in System Settings → Notifications. These
  choices belong to the app on this computer and are not in `settings.json`.
- **Usage**: Settings → Usage adds up tokens and estimated cost by model, project and
  day, for the sessions of the desktop app and the editors on this computer. It is an
  estimate from list prices; your provider's bill is what counts.
- **Changes** in the desktop app shows what this branch changed since it began, or only
  what is not committed. Point at a line and press **+** to comment on it. Comments collect
  until you send them to the agent as one message.
- **Commit, push and pull request** are in the same panel, each with a form that says what
  will happen. Pull requests and checks on GitHub need the [GitHub CLI](https://cli.github.com),
  signed in with `gh auth login`. A failed check can be handed to the agent with its log.
  The repository's Git hooks do not run, and DeepCode never forces a push.
- **⌘K** in the desktop app finds sessions, commands and settings. Sessions that wait
  for you come first.

---

## Next steps

- `docs/MIGRATION_FROM_CLAUDE_CODE.md` — what maps 1:1 from Claude Code.
- `docs/cli-flags.md` — the full flag reference.
- `docs/security-model.md` — sandbox, permissions, and credential storage.
