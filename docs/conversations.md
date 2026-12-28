# Long turns and long conversations

What you can say to the agent while it works, and what the model still gets once a
conversation has grown long. Why it works this way:
[ADR 0012](adr/0012-steering-and-pruning.md).

## Say something while a turn runs

You don't have to stop the agent to correct it.

**Desktop app.** Write a message as usual. **Enter** queues it: it is sent once the
turn is over. **⌘Enter**, or **Send now**, gives it to the turn that is running. A
message that is already queued has the same button. The model reads it when its
current step is done, that is after the reply it is writing and the tools it has
called, and goes on with it in mind. Until then the message stays above the message
box with the note "Read after this step". Then it moves into the conversation, to
where it was read.

**CLI.** Type a line and press Enter while the agent works. DeepCode answers `↳ read
after this step`, and shows the message again when the model has read it. Lines that
start with `/` or `#` are commands. They wait for the end of the turn.

An approval or a question of the agent takes the line you type as its answer, as
before. While nothing is being asked, a line that is only `y`, `n`, `a` or a digit is
ignored, since it was meant for a question.

A message does not stop what is running: a command that takes ten minutes is finished
first. To end it, stop the turn.

If the turn ends before it has read a message, the message is not lost. After a turn
that went well it is sent as the next message. After one that was stopped or failed,
it waits: in the paused queue of the desktop app, or in the prompt of the CLI, where
you can change it first.

In VS Code, in other editors and with `deepcode -p` a turn takes no messages while it
runs. With the Claude Agent SDK engine the message is sent
after the turn instead, and DeepCode says so.

## When a conversation gets long

A model can only take so much. When a conversation comes close to that limit, at 80 %,
DeepCode makes room before the next request:

1. **Old output of tools is cut.** Files that were read, search results and the output
   of commands are shortened to their beginning and end once ten newer messages follow
   them. The model is told that something was removed, and can look again. Your
   messages, the agent's, failed calls, your answers to questions, plans, skills and
   results of sub-agents stay whole. This costs nothing.
2. **If that is not enough, the older part is replaced by a summary.** The model writes
   it, which costs a request.

This only changes what the model gets. The conversation on your screen keeps
everything, and says when it happened. `/compact` in the CLI makes a summary at once.

A long sub-agent makes room in the same way if it uses the model of the conversation.

## See what was sent to the model

DeepCode keeps a record of each request of a conversation: the model, its settings, the
system prompt, the tools and every message, as they were at that step.

```bash
deepcode requests                   # the latest session in this directory
deepcode requests <session>         # the steps of another one, also from the desktop app
deepcode requests <session> <n>     # one request in full, as JSON
```

The list also says how each step ended and how many tokens it used. Nothing is sent
again. The record is in the folder of the session, readable only for you, and is deleted
with it. It has the same content as the conversation, so look through it before you
pass it on.

Requests of sub-agents and for summaries are not on record, nor are those of the
Claude Agent SDK engine. How it works: [ADR 0013](adr/0013-request-record.md).

## Check your sessions

```bash
deepcode sessions                              # read all of them, and say how each is
deepcode sessions check <session>              # only this one
deepcode sessions import <session> --dry-run   # what an import would bring, and from where
deepcode sessions import <session>             # do it, then read it back and compare
```

| It says                  | What that means                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `ready`                  | You can go on with it.                                                                                 |
| `from an older DeepCode` | From 0.4 or earlier. It is taken over with your next message, or by `import`. The old files stay.      |
| `can only be read`       | There is not enough of it to go on, and the line below says why. Start a new session.                  |
| `CANNOT BE READ`         | Its files are damaged, or a newer DeepCode wrote them. Nothing is changed in them. The exit code is 1. |

One session that cannot be read does not hide the others. The desktop app names it below
the list under **All sessions**.

Checking changes nothing. Nothing is imported when DeepCode starts, and no session is
imported unless you go on with it or ask for it.

You can go back to DeepCode 0.5.0 or later with the same sessions, and return. A version
before 0.5 opens its own old files, without what was said since. How it works:
[ADR 0027](adr/0027-compact-journal.md).
