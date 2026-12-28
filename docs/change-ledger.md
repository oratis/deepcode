# Change ledger

The ledger records what the agent changed, why, and how to undo it.

```bash
deepcode ledger list                 # recent records
deepcode ledger show <id>            # one record in full
deepcode ledger export --out audit.md
deepcode ledger rollback <id>        # undo one recorded change
deepcode ledger rollback <id> --and-later       # and everything after it in that session
deepcode ledger rollback <id> --skip-conflicts  # leave out files that changed since
```

## Why it exists separately from sessions

Sessions already store the message stream, and snapshots already capture file
state before and after each mutation. Neither answers the question people
actually ask after a run: **what did it change, and how do I undo that one
thing?** A message log means reading a conversation to find out; snapshots are
addressable but carry no intent.

The ledger is the index over both — it pairs each mutation with the request that
motivated it and the checkpoint that reverses it.

## Two timelines

| File               | Contents                                                                     |
| ------------------ | ---------------------------------------------------------------------------- |
| `changes.jsonl`    | Workspace mutations — edits, commands, and any other tool that changed files |
| `governance.jsonl` | Contract edits, plugin installs, trust grants, rollbacks                     |

Kept apart rather than as one file with a type column. Governance events are
rare and high-impact; interleaved with thousands of edits, nobody would ever see
them again.

## Where it is stored

```
~/.deepcode/projects/<project-key>/ledger/{changes,governance}.jsonl
```

**Not in your repository.** Appending to a tracked file on every edit would turn
`git status` into noise during exactly the activity you're reviewing. If you do
want it committed, `deepcode ledger export --out <path>` writes a Markdown
digest wherever you like.

## Record shape

```jsonc
{
  "id": "chg-lz4k2p-01",
  "timestamp": "2026-08-08T09:12:33.417Z",
  "actor": "agent",
  "threadId": "thread-lz4k1x-a3f9",
  "turnId": "turn-lz4k2m-77c1",
  "tool": "Edit",
  "intent": "fix the expired-token branch in auth.ts",
  "paths": ["src/auth.ts"],
  "summary": "edited src/auth.ts",
  "derivedFrom": ["schema.json"],
  "change": "0b0e7c1e-6c1f-4f0e-9b5e-0d5b7f3c2a11",
  "rollbackHint": { "kind": "snapshot", "ref": "7" },
}
```

`intent` is the request that drove the turn. `paths` are workspace-relative, so
records stay readable after the repo moves. `change` names the snapshots of that
one call, and `rollbackHint` points at the first of them. The hint is **absent
when there is nothing to undo**, rather than guessing at something.

`actor` is `agent`, or `subagent:<type>` for a change made by a sub-agent. Its
changes belong to the session that started it. A very long list of paths is cut
to 20; `pathCount` then has the full number. `unknown` says why nobody knows what
a command changed.

## What a command changed

A command can't say in advance what it will touch, so DeepCode asks Git before
and after it, and keeps the content of each changed file from both moments. This
covers `Bash`, persistent shells, and the tools of MCP servers and plugins. It
includes new files, files you had not committed, and commands that failed or were
stopped halfway.

Not covered:

- **Files that Git ignores**, such as `node_modules` or `.env`.
- **Submodules and other repositories inside yours**, and anything outside the
  workspace folder.
- **Folders that are not in a Git repository.** The record of a command says so.
  `Write` and `Edit` can still be undone there.
- **Background commands**, beyond the moment they were started.
- **Tasks you start with `/background`** in the CLI. Those the agent starts are
  recorded with its turn.
- **Large files and changes**: over 16 MB in one file, or over 64 MB or 2,000
  files in one command.
- **Very busy folders**: more than 10,000 uncommitted files, or so large that
  looking takes longer than ten seconds.
- **Files that Git stores in another form**, through a filter such as Git LFS, an
  encoding or converted line ends, if they had no uncommitted changes. They are
  listed, but their old content is not known.

Most MCP and plugin tools only read, so if DeepCode can't look at the folder it
records that gap for commands, and nothing for those tools.

If two commands run at the same time, the changes are recorded but not undone,
since either may have made them. A file that you save while a command runs counts
as the command's.

The old content is stored with the session under `~/.deepcode`, readable only by
you, as the snapshots of edits are.

## Provenance — what a change came from

`derivedFrom` lists the files the turn **read** before making the change. It
answers the third question, after "what changed" and "how do I undo it": _what
was this derived from_ — which is what you ask when a generated file is wrong and
you need to know which input to fix, or when something turns up in a commit and
you need to know what the turn had open.

```bash
deepcode ledger show chg-lz4k2p-01
#   paths    : src/client.ts
#   from     : config/gen.yaml, schema.json
```

It is **observed, not declared**. These are the reads the turn actually
performed, so a tool that ignored its inputs shows nothing rather than a
plausible list. Consequences worth knowing:

- **Only `Read` counts.** `Grep` and `Glob` take a search _root_ and return many
  paths; calling the root an input would claim a derivation the turn did not
  make, and listing every hit would drown the real inputs in whatever the search
  swept up. Narrow and true beats wide and approximate.
- **A failed read is not an input.** It gave the turn nothing, and crediting it
  would send someone to fix a file that was never opened.
- **The file being written is excluded.** `Edit` reads its own target by
  construction, and including it would make every edit look self-derived.
- The field is **absent**, not empty, when there is nothing to say. A field that
  is always present is a field that stops being read.

Provenance is a derivation record, not a dependency graph: it says what this one
turn read, not what the file transitively depends on.

## What is not recorded

- **Reads.** A ledger answering "what changed" has nothing to say about a read,
  and the traffic would bury the mutations.
- **Calls that changed nothing.** A blocked call, or an edit that failed. A
  command that failed is recorded if it changed files.
- **File contents.** Only paths and summaries, so the ledger never becomes a
  second copy of your secrets.

A shell command **is** recorded even if it changed no file: "the agent ran this" is
exactly what an audit needs.

## Failure behaviour

Ledger writes never fail a tool call. If the disk is full or the path is
unwritable, the edit still succeeds and the record is dropped. An audit trail
that can cost you a completed edit is worse than one with a gap.

Corrupt lines are skipped on read. Unlike a session, nothing is reconstructed
from these records, so the readable ones stay useful on their own.

## Retention

Newest 5000 records per file, nothing older than 90 days; trimmed automatically
as records accumulate. A log that only grows is one somebody eventually deletes
wholesale — which loses the recent records too.

## Rolling back

`deepcode ledger rollback <id>` undoes one recorded change. It never applies
silently — every rollback goes through four steps:

1. **Explain** — where the change came from, how the states were compared, what
   will physically happen, and how to get back afterwards.
2. **Preview** — the files that will be restored, deleted or created again.
3. **Confirm** — accept, reject, or defer. Anything other than an explicit yes
   is a no; a mistyped answer must not overwrite your files.
4. **Apply** — and record the rollback itself on the governance timeline. An
   audit trail with an unlogged undo is not an audit trail.

A rollback is a change too: `deepcode ledger list --kind governance` shows its id,
and rolling that back brings the files back.

### Your work is never overwritten

A file is put back only if it is exactly as DeepCode left it. Otherwise the
rollback changes nothing and names each file with the reason:

- you, or another program, changed the file since;
- DeepCode changed it again later. `--and-later` undoes those changes as well;
- another command was running at the same time;
- it isn't known what the command left there.

`--skip-conflicts` undoes the rest and leaves those files as they are. Only files
are put back: a commit, a branch or a push that a command made stays, and the
plan says so.

### In the desktop app

Point at one of your messages and choose **Rewind**, or type `/rewind` for the last
one. A form shows what going back to before that message means, and you choose
either part or both:

- **The conversation**: that message and everything after it are taken out. The
  model no longer sees them, and the text of the message is in the composer again.
- **The files**: every file DeepCode has changed since then is put back, whichever
  turn or background task changed it. Files that somebody else changed are listed
  with the reason and stay as they are.

Nothing happens if the files or the conversation have changed since the form was
drawn; it shows the new state instead. **Undo** at the end of the conversation
brings everything back, also after a restart, until you send the next message.

It isn't available while a turn runs. If you put back only the files, tell the
model: the conversation still says that it made those changes. What was taken
out still counts under **Usage**, and it stays in the session's log on your disk
until you delete the session.

### `/rewind` in the CLI

There, `/rewind` lists the changes of the session, the newest first.

| Command                    | Effect                                                  |
| -------------------------- | ------------------------------------------------------- |
| `/rewind <n> code`         | Undo this change to the files, and every later one      |
| `/rewind <n> file`         | The same, only for the file of this change              |
| `/rewind <n> conversation` | Trim what the model sees to before this change          |
| `/rewind <n> both`         | Files and conversation; neither if a file is in the way |

The same rules hold, and `--skip-conflicts` works here too. Afterwards it prints
the command that undoes the rewind. Trimming the conversation lasts until you
leave: `--resume` brings the whole conversation back.

### When it isn't possible

Snapshots and ledger records age out on different schedules, so a record can
outlive the checkpoint it points at. You get a reason — "snapshot 7 is no longer
available", "this record has no rollback point" — rather than a stack trace.
These are expected states of an audit log, not errors.

Commands that an older version recorded can't be undone automatically. It kept a
checkpoint of the whole folder instead of the files the command changed, and
restoring that would have overwritten your work as well. Edits by older versions
can still be undone.

How this works inside: [ADR 0008](adr/0008-exact-change-records.md) and, for the
desktop app, [ADR 0009](adr/0009-desktop-rewind.md).

## It is not an authority

The ledger records decisions; it never influences one. Nothing in the permission
path reads it. (Selfware draws the same line: memory must not become protocol
authority.)
