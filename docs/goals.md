# Goals

A task that takes more than one turn usually needs somebody to write "go on" and
to look whether it is done. With a goal, you agree with the agent on what counts
as reached and on a budget. Then it works turn after turn until it says that the
goal is reached, needs you, or has used up the budget.

This works in the desktop app. Why it works this way:
[ADR 0023](adr/0023-goals.md).

## Agree on it

1. Open **Goal** on the right, or click **+** next to the text and choose **Goal**.
2. Say what you want to reach and click **Ask for a proposal**. The agent reads your
   project in plan mode, asks you what only you can decide, and proposes a goal. Or
   write it yourself.
3. Change the proposal as you like. It has three parts: what is to be reached, a list
   of points that have to be true in the end, and what is not part of it. Points that
   somebody can check work best, such as "`npm test` passes".
4. Choose the permission mode and the budget, and start.

Nothing runs towards a goal before you click **Start**.

## What it may do

**The permission mode and your rules hold as in any other turn.** The panel shows the
mode. In the default mode the agent asks for each step that needs approval, and the
goal waits until you answer. What always needs your confirmation, such as a payment,
still does. A goal does not run in plan mode, because nothing could be done in it.

**The budget is in tokens**, sent and received, cached ones and those of sub-agents
included. When it is used up, the agent stops; only the request that is on its way
then still counts on top. The panel says what that costs at most. It usually costs far
less, because most of what is sent comes from the cache. If your settings have a
`limits.tokenBudget` for each turn, that holds as well.

While a goal runs, the agent can't write to [other sessions](session-messages.md):
they would work without its budget.

## While it runs

The conversation shows where each turn begins and what the agent was told. You can
write at any time. Your message goes before the next turn of the goal, or into the
running one with **Send now**.

It stops when

- you click **Stop**, in the panel or in the conversation, or go back to an earlier
  message,
- the agent reports that every point is true, with what shows it,
- the agent can't go on without you, and says what it needs,
- the budget is used up,
- a turn fails, for instance because the key was rejected. It is not tried again,
- two turns in a row end without the agent having done anything,
- DeepCode is closed. The goal does not go on by itself when you open it again.

Then **Needs me** lists the session, and you get a notification if you look at
something else.

## In the end

The agent checks its own work, so its report is not the last word. Look at the
changes, then click **It is reached**, or say what is missing and let it go on. You
set a budget each time. **Change the goal** lets you edit it first, and **Give it up**
removes it. The conversation and all changes stay.

Goals are stored in `~/.deepcode/goals`, one file for each session. Deleting a session
deletes its goal.
