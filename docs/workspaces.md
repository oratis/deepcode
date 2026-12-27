# Parallel workspaces

A workspace is one task's own checkout: a Git worktree on its own branch, plus a
record of where it came from. Several sessions can work on one repository at the
same time without touching each other's files or your main checkout.

> **A workspace is not a sandbox.** It separates files and branches, nothing
> else. Permissions, the file contract and the sandbox apply inside it exactly as
> they do anywhere else, and a new workspace starts as an untrusted directory.

## Commands

```bash
deepcode workspace create "Fix login"             # from the current commit
deepcode workspace create --from origin/main --branch fix/login
deepcode workspace list                           # --all includes archived ones
deepcode workspace status                         # the one you are in, or name it
deepcode workspace archive "Fix login"
deepcode workspace setup                          # review the setup script
```

Add `--json` to any of them. Names work wherever they are unambiguous; IDs
always do. Global options such as `-C <dir>` go before `workspace`.

`create` prints the path. Start a session there:

```bash
deepcode -C ~/.deepcode/worktrees/my-repo/fix-login-1a2b3c4d
```

| Exit code | Meaning                                                     |
| --------- | ----------------------------------------------------------- |
| `0`       | Done. A setup script waiting for approval still counts.     |
| `1`       | Refused or failed, including a setup script that failed     |
| `2`       | Bad usage, or a `--trust` hash that is not the current text |

## What is created

- **Folder**: `~/.deepcode/worktrees/<repo>/<name>-<id>`, or under
  `workspaces.root`.
- **Branch**: `dc/<name>-<id>` unless you pass `--branch`. It must be new, and it
  does not track the branch it started from.
- **Base**: `--from` is resolved to a commit once, at creation. `status` counts
  commits from there even after the original branch has moved.
- **Ports**: ten, reserved for this workspace among DeepCode's own. Other
  programs can still take them.

Commands DeepCode runs in a workspace get:

| Variable                  | Value                      |
| ------------------------- | -------------------------- |
| `DEEPCODE_ROOT_PATH`      | the main checkout          |
| `DEEPCODE_WORKSPACE_PATH` | the workspace folder       |
| `DEEPCODE_WORKSPACE_NAME` | its name                   |
| `DEEPCODE_PORT`           | the first of its ten ports |

Commands you excluded from the sandbox, and commands run by the optional Claude
SDK engine, do not get them from the app-server.

## Copying ignored files

A fresh checkout has no `.env`. List the ignored files it needs in
`.worktreeinclude` at the root of the repository:

```
# one path per line, relative to the repository root
.env
packages/api/.env.local
```

Only regular files that exist and that Git ignores are copied. Directories,
patterns, paths leaving the repository, files DeepCode may not read and anything
reached through a symbolic link are refused, and the workspace record says which.
The other files are still copied. Limits: 200 entries and 50 MB in total.

## Setup script

```json
{ "workspaces": { "setup": "pnpm install --offline" } }
```

The script runs once in each new workspace, inside the sandbox and without the
model provider's API key, whichever variable your settings keep it in. It is
limited to 15 minutes. `sandbox.excludedCommands` applies to it as it does to
Bash: a script made only of such commands runs outside the sandbox.

It runs only after **you approve its exact text**:

```bash
deepcode workspace setup                    # shows the script and its hash
deepcode workspace setup --trust <hash>     # approves that text
deepcode workspace setup "Fix login"        # runs it in an existing workspace
```

Trusting the directory does not approve the script. Any change to the text,
even one character, needs a new approval; until then new workspaces are created
without it and show `awaiting-trust`. A script from a repository's own settings
also needs the directory to be trusted.

`deepcode hooks revoke` in the main checkout withdraws the approval together with
that of project hooks, and `deepcode trust --remove` withdraws trust in the
directory. If `DEEPCODE_HOME` is set, both commands, and `deepcode trust`, change
that data directory as well as `~/.deepcode`, which CLI sessions read.

If the script fails, the workspace stays usable and is marked `setup-failed`.
The output is in `~/.deepcode/workspaces/logs/<id>.log`, with the values of
environment variables replaced by their names. Values shorter than four
characters, and secrets the script reads from files, are not replaced.

## Archiving

Archiving removes the folder and **always keeps the branch**. It never forces.
It is refused, and nothing changes, while

- there are uncommitted or untracked files. Edits to files marked `skip-worktree`
  or `assume-unchanged` count, although `git status` hides them,
- a rebase, merge, cherry-pick, revert or bisect is unfinished,
- the checkout is on a commit that no branch or tag contains,
- it has files in a submodule or in another repository Git tracks as one. DeepCode
  doesn't look inside those, so `status` doesn't count changes there either. A
  submodule's commits are not in the workspace folder but in the repository's
  `.git/worktrees/<name>/modules`. Push them and copy the files you need, delete the
  folders the message names, then archive,
- a link or a file has taken the place of the folder,
- a turn or an open CLI session is running in it, or another DeepCode process is
  running its setup script.

A setup script started by the same DeepCode process is stopped, and so are the
[shells and commands](background-work.md) that sessions left running in the folder,
but only once nothing else stands in the way.

If you renamed the branch, the renamed one is kept. `list` shows the original name
until you archive.

**Ignored files go with the folder**: `node_modules`, build output, and the
`.env` that was copied in. Git does not count them as changes, so move anything
you want to keep.

Git may be unable to delete some files, for example in a read-only folder. The
workspace then stays in the list with a note: keep what you need, delete the folder
yourself and archive again.

Nothing is archived or deleted automatically. If you delete a folder yourself,
the workspace shows as `missing`; archive it to clear the record. A workspace is
an ordinary Git worktree, so `git worktree` works on it too.

## Review and deliver

In the desktop app, **Changes** compares a workspace with the commit it was created from, so
what the agent already committed stays visible. Once you have merged or rebased onto newer
commits of the original branch, those count as the start and are not shown as your changes. From there you can comment on lines, commit,
push the branch and open a pull request. Each step asks you first. A workspace can't be
archived while one of them runs. See [quickstart](quickstart.md#configure-it).

## Running in parallel

To have one task done several times and choose, see [several attempts at one
task](attempts.md).

In the app-server, and so in the desktop app, at most four turns run at once.
Further turns wait their turn, and can be interrupted while they wait. Change
the limit in your **user** settings; a repository cannot set it:

```json
{ "workspaces": { "maxParallelTurns": 2 } }
```

A turn waiting for your approval keeps its place. If every running turn is
waiting for you, nothing else starts until you answer one.

The app-server also keeps one list of what needs you across all its sessions:
approvals and questions first, then failures, then finished turns, then what is
still running. A waiting turn is listed as running. The list covers turns run by
that server since it started; it is empty after a restart.

## Limits

- Workspaces need Git and a repository with at least one commit.
- The registry (`~/.deepcode/workspaces/registry.json`) is safe for several
  DeepCode processes on one machine. Do not put it on a network share.
- Windows is untested.
- All worktrees share one `.git`. A sandboxed command must be able to write there
  to commit, so it can also change branches and other worktrees' Git state. It
  cannot change hooks or configuration, so `git config` and `git remote add` fail
  there; run them yourself. See
  [security-model.md](security-model.md#git-control-files).
