# Migrating from Claude Code

DeepCode started as a Claude Code-compatible tool and still reads the same
file formats, so most of your workflow ports over with renames + a different
API key. It is no longer chasing 1:1 parity — see
[`THREE_WAY_REVIEW.md`](THREE_WAY_REVIEW.md) for where the two now differ.

## TL;DR — the 5-minute switch

DeepCode reads your existing Claude Code assets **in place** — you do not have to
move anything to try it:

| Read in place                 | Notes                                               |
| ----------------------------- | --------------------------------------------------- |
| `~/.claude/settings.json`     | Used when `~/.deepcode/settings.json` doesn't exist |
| `~/.claude/CLAUDE.md`         | Loaded as user memory                               |
| `CLAUDE.md` (any project dir) | Loaded alongside `DEEPCODE.md` / `AGENTS.md`        |
| `~/.claude/skills/`           | A same-named DeepCode skill wins                    |
| `~/.claude/agents/`           | A same-named DeepCode agent wins                    |

A project's `.claude/settings.json` is **not** read: project settings pass
through the directory-trust gate, and that boundary is not widened implicitly.

The CLI reads these. The desktop app and the editor extensions have DeepCode's own
settings and skills only.

The copy below is only needed if you want DeepCode to own its own copies.

```bash
# 1. Install DeepCode CLI
npm install -g @oratis/deepcode

# 2. Set your DeepSeek key
mkdir -p ~/.deepcode
cat > ~/.deepcode/credentials.json <<EOF
{ "apiKey": "sk-..." }
EOF
chmod 600 ~/.deepcode/credentials.json

# 3. Convert your existing CLAUDE.md → AGENTS.md
mv ~/CLAUDE.md ~/AGENTS.md  # global one
# Project-scoped:
mv <project>/CLAUDE.md <project>/AGENTS.md  # if you have one

# 4. Convert ~/.claude/ → ~/.deepcode/
mv ~/.claude/settings.json ~/.deepcode/settings.json
mv ~/.claude/skills ~/.deepcode/skills
mv ~/.claude/agents ~/.deepcode/agents
mv ~/.claude/plugins ~/.deepcode/plugins
mv ~/.claude/keybindings.json ~/.deepcode/keybindings.json

# 5. Run
deepcode
```

## Field-by-field mapping

| Claude Code                        | DeepCode                             | Notes                                                         |
| ---------------------------------- | ------------------------------------ | ------------------------------------------------------------- |
| `~/.claude/credentials.json`       | `~/.deepcode/credentials.json`       | Same shape; just rename.                                      |
| `~/.claude/settings.json`          | `~/.deepcode/settings.json`          | Schema mostly identical; see Settings table below.            |
| `<proj>/.claude/settings.json`     | `<proj>/.deepcode/settings.json`     | Same.                                                         |
| `~/.claude/skills/<name>/SKILL.md` | `~/.deepcode/skills/<name>/SKILL.md` | Same frontmatter format.                                      |
| `~/.claude/agents/*.md`            | `~/.deepcode/agents/*.md`            | Same shape.                                                   |
| `~/.claude/plugins/`               | `~/.deepcode/plugins/`               | Plugin manifest is identical (plugin.json).                   |
| `CLAUDE.md` (project root)         | `AGENTS.md` (project root)           | Or `DEEPCODE.md`. Both names recognized; AGENTS.md preferred. |
| `claude` CLI                       | `deepcode` CLI                       | Most flags identical (-p, --mode, --model, --effort).         |
| `claude doctor`                    | `deepcode doctor`                    | Same.                                                         |
| `/login`                           | `/login [<key>]`                     | Stores a new key; `/logout` clears it. No hosted account.     |

## Settings.json — model field

Claude Code:

```json
{ "model": "claude-sonnet-4-5" }
```

DeepCode:

```json
{ "model": "deepseek-chat" }
```

Valid values: `deepseek-chat` (Flash without thinking) · `deepseek-flash` and
`deepseek-v4-pro` (think before they answer).

## Slash commands

Most commands are identical:

| Command          | Claude Code | DeepCode                    |
| ---------------- | ----------- | --------------------------- |
| `/help`, `/?`    | ✓           | ✓                           |
| `/clear`         | ✓           | ✓                           |
| `/exit`, `/quit` | ✓           | ✓                           |
| `/model`         | ✓           | ✓ (constrained to DeepSeek) |
| `/mode`          | ✓           | ✓                           |
| `/effort`        | ✓           | ✓                           |
| `/cost`          | ✓           | ✓                           |
| `/context`       | ✓           | ✓                           |
| `/init`          | ✓           | ✓                           |
| `/mcp`           | ✓           | ✓                           |
| `/todos`         | ✓           | ✓                           |
| `/plugins`       | ✓           | ✓                           |
| `/keybindings`   | ✓           | ✓                           |
| `/vim`           | ✓           | ✓                           |

See `docs/BEHAVIOR_PARITY.md` for the full comparison.

## Hooks

Identical schema. Copy your `hooks` block from Claude's settings.json
verbatim. DeepCode supports the same 10 event types (PreToolUse,
PostToolUse, Stop, SubagentStop, PreCompact, PostCompact, SessionStart,
SessionEnd, UserPromptSubmit, Notification) and the same 5 handler
types (command, http, mcp_tool, prompt, agent).

## Permission rules

Identical syntax: `Tool(spec)`. The 4 sub-syntaxes (bare, subcommand,
prefix, domain) work the same way. DeepCode adds a fifth, exact: `Bash(=npm test)`
matches that command and nothing else, while the prefix `Bash(npm test)` also
matches `npm test; rm -rf dist`:

```jsonc
{
  "permissions": {
    "deny": ["Bash(rm -rf /:*)", "WebFetch(domain:internal.corp)"],
    "ask": ["Bash(npm install:*)"],
    "allow": ["Read", "Bash(git diff:*)"],
  },
}
```

## Sandbox

Claude Code's sandbox subsystem maps directly. `sandbox.filesystem`,
`sandbox.network`, `sandbox.excludedCommands` all work identically.
**Difference**: DeepCode's M3.5-ext adds shell-pipeline analysis — a
pipeline like `git status && rm -rf /` will NOT bypass `excludedCommands`
even if `git` is excluded. (Claude Code allows the bypass.) See
`docs/security-model.md`.

## Plugins

Plugin manifest schema is identical. Plugins authored for Claude Code
should load in DeepCode unmodified. The trust ladder + hash pin work
the same way. **Difference**: DeepCode's M5.2 ships marketplace +
ed25519 signature verification; if you want that, sign your plugins.

## MCP servers

Identical. Copy your `mcpServers` block verbatim. DeepCode uses
`@modelcontextprotocol/sdk` so all standard stdio/http/sse MCP servers
work as-is. See [MCP servers](mcp.md) for how long they stay connected.

## Sub-agents

`~/.deepcode/agents/<name>.md` — same frontmatter shape as Claude Code's
sub-agents. Both reference systems work.

## Behaviors that DIFFER

1. **Models**: only DeepSeek models. The `/model` picker constrains to
   `deepseek-*`. To use Claude/GPT, keep Claude Code (or use the LSP
   bridge once IDE-provider-routing lands — TBD).
2. **Pricing**: DeepSeek is 10-20× cheaper than Claude for similar
   token counts. `/cost` reflects DeepSeek pricing.
3. **No image input**: the vision abstraction exists but DeepSeek ships no
   vision model, so nothing is wired to it. Screenshots/pasted images are
   Claude Code-only.
4. **Terminal UI**: DeepCode's REPL is line-based, not a full-screen TUI.
   No inline diffs, no `Shift+Tab` mode cycling, no `Ctrl+R` transcript.

## Behaviors that are NEW in DeepCode

- `auto` classifier mode (LLM-judged per-tool-call approval)
- Effort-bench (`packages/core/scripts/effort-bench.ts`) for measuring
  cost/latency per tier
- Pipeline-aware sandbox bypass (vs Claude Code's leading-token-only)
- LSP bridge (Neovim / Emacs / Sublime via `deepcode-lsp`)
- VS Code extension + LSP bridge, both driving the same app-server protocol

## Getting help

- `deepcode doctor` — diagnostic dump
- `deepcode --help` — flag reference
- `~/.deepcode/sessions/<id>.v1.jsonl` — transcript of every session
- File issues at https://github.com/oratis/deepcode/issues
