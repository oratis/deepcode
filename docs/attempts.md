# Several attempts at one task

A model does not solve a task the same way twice, and another model solves it in
yet another way. In the desktop app you can have a task done two to four times,
look at the results next to each other, and keep one.

Why it works this way: [ADR 0022](adr/0022-attempts.md).

## Start

1. Write the task in a new session.
2. Click **+** next to the text and choose **Several attempts**.
3. Say how many, choose a model for each, and start.

Each attempt gets a [workspace](workspaces.md) of its own, that is, a folder and a
branch, and a session in it. They all start from the last commit of the folder you
are in. **Changes that are not committed are not in them.** If the repository has an
approved setup script, each attempt begins when its script is done.

All of them run in the permission mode that the composer shows, and ask you as any
session does. Each one costs as much as a session of its own. If more turns run than
`workspaces.maxParallelTurns` allows, 4 by default, the rest wait.

## Compare

The comparison opens by itself. Later you get there with **Compare**, next to the
workspace in the sidebar. For each attempt it shows

- whether it is done, how long the agent worked and what that cost,
- its last message,
- the files it changed. Click a file to see what each attempt did to it.

**Open session** leads to the conversation, where you can answer a question, stop the
agent or go on. DeepCode does not say which attempt is the best one.

## Keep one

**Keep this one** says what will happen before it does:

- The attempt you keep stays as it is. Commit, push or open a pull request from its
  session as [usual](workspaces.md#review-and-deliver). Nothing is merged.
- An attempt that is still at work is stopped.
- What the others changed is committed to their own branches. Then their folders are
  deleted. **Their branches and sessions stay**, so you can still take something from
  them.
- Files that Git ignores, such as installed packages, go with the folders.

If the work of an attempt can't be saved this way, for instance because a merge is
unfinished there, that attempt stays as it is and you see why. DeepCode never forces
anything here.

You don't have to choose. Attempts are ordinary workspaces: keep them all, or archive
them one by one.
