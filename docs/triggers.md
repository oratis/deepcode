# Trigger sources

A scheduled job runs when its **trigger** fires. Until 0.4 the only trigger was a
clock, so "every weekday at 09:00" was expressible and "when the release meeting
starts" or "when the schema changes" were not — both of which are scheduling, and
neither of which is a time.

```jsonc
// ~/.deepcode/cron.json
{
  "jobs": [
    {
      "id": "nightly",
      "schedule": "0 3 * * *",
      "prompt": "…",
      "cwd": "/repo",
      "enabled": true,
    },

    {
      "id": "release-prep",
      "trigger": { "kind": "ics", "path": "team.ics", "match": "release" },
      "prompt": "Run the release checklist",
      "cwd": "/repo",
      "enabled": true,
    },

    {
      "id": "regen",
      "trigger": { "kind": "file", "paths": ["schema.json"] },
      "prompt": "Regenerate the client from schema.json",
      "cwd": "/repo",
      "enabled": true,
    },
  ],
}
```

A job without `"enabled": true` does not run.

`deepcode cron list` shows for each job what makes it run. A job that cannot run,
for instance because its trigger has no path, is marked with the reason, there
and in `deepcode cron status`, and the scheduler writes it into its log once. The
other jobs run as usual.

`schedule` still works and still means cron. A job written before triggers
existed needs no migration — a store nobody has to rewrite cannot be rewritten
wrongly.

## Everything is polled

`deepcode scheduler run` already wakes on a timer and asks what is due. Every
trigger answers that same question, so there is no daemon, no watcher process,
and no way for a trigger to fire while nothing is listening.

The cost is **minute granularity** for all of them, which is the granularity you
can observe anyway: a trigger resolvable to the second would fire or not
depending on how promptly launchd got around to it.

## A time that was missed

The computer may be asleep at nine, or another job may still be running. A job
that was due up to **an hour** ago still runs, once, however often it was due.
The log says `was due at …`. What is older is skipped, and so is what became due
while the job itself was still running.

For this DeepCode has to know that nobody looked: it goes by `createdAt` and by
the last run. A job you write by hand without `createdAt` runs only at its exact
time until it has run once.

## Two schedulers

launchd, a cron entry and you can all start `deepcode scheduler run`, at the same
time too. Before a job runs, its scheduler writes into `cron.json` that it has
taken it; the others see that and leave it alone. So:

- **A job runs once** for each time it is due, whoever is first.
- **A job never runs twice at the same time.** If it is due again while it still
  runs, that one is skipped, and the log says so.
- **A run that was cut off is not repeated**, for instance when the computer was
  switched off. Nobody knows how far it got. It is recorded as `interrupted`, and
  the job runs again when it is next due.
- Jobs you add or delete while others run stay added or deleted.

`deepcode cron list` shows how the last run of each job ended. `deepcode cron
status` names the jobs that are running, and those that failed, with the reason. A
run that needed an approval, or used up its steps or its
[token budget](background-work.md#a-token-budget-for-each-turn), has failed.

This works between DeepCode versions that have it, on one computer. An older
version does not look at these entries and may overwrite them, so don't let it run
the same jobs. The reasons are in [ADR 0010](adr/0010-owned-background-work.md).

## `cron`

```jsonc
{ "kind": "cron", "schedule": "0 9 * * 1-5" }
```

Five fields: minute, hour, day-of-month, month, day-of-week.

## `ics` — a calendar file

```jsonc
{ "kind": "ics", "path": "team.ics", "match": "release" }
```

Fires in the minute a matching event **starts**. `match` is a case-insensitive
substring of the event summary; without it, every event in the file fires the
job.

**Standard iCalendar text is the only calendar input.** No vendor SDK, no OAuth
to anybody's calendar service, no remote account polling. Every calendar worth
integrating with exports `.ics`, and a file on disk is a boundary you can
inspect — which a vendor client library is not. Point the path at an export, a
synced file, or something your own tooling writes.

### What the reader supports

| Construct                      | Behaviour                                            |
| ------------------------------ | ---------------------------------------------------- |
| `DTSTART` UTC (`…Z`)           | Used as written                                      |
| `DTSTART` floating (no zone)   | Read as UTC                                          |
| `DTSTART;VALUE=DATE` (all-day) | **Never fires** — see below                          |
| `SUMMARY`, incl. folded lines  | Used for `match`                                     |
| `RRULE FREQ=DAILY` / `=WEEKLY` | Expanded, with `INTERVAL`, `BYDAY`, `UNTIL`, `COUNT` |
| Anything else                  | **Reported**, never silently dropped                 |

Unsupported constructs are logged next to the job that hit them. A silently
ignored `RRULE` is a job that never fires, and that failure looks exactly like
"nothing was scheduled" — which is the one thing it must not be mistaken for.

`TZID` is reported rather than honoured. DeepCode carries no timezone database,
and quietly applying the host's zone would make the same file fire at different
moments on different machines.

**All-day entries never fire.** They name a day, not a moment; choosing one
(midnight? 09:00?) would be DeepCode inventing a schedule you did not write. Use
a `cron` trigger if you want a time.

## `file` — something changed

```jsonc
{ "kind": "file", "paths": ["schema.json", "proto/"] }
```

Fires when any listed path's modification time is newer than the job's last run.
Relative paths resolve against the job's `cwd`.

Two behaviours worth knowing:

- **The first evaluation never fires.** It records a baseline instead. Otherwise
  every file trigger would fire the moment it was created, on files nobody had
  touched since anyone cared.
- **A missing path is not a change.** A watched file may simply not have been
  generated yet, and reporting that every minute would bury the messages that
  matter.

## Permissions are unchanged

A trigger decides _when_, never _what may happen_. Every scheduled run still goes
through the [trigger profile](FLOATBOAT_ADOPTION_PLAN.md) clamp: a permissive
`permissions.defaultMode` inherited from interactive settings is reduced to
`default` unless the job sets `profile.mode` explicitly, and a call needing
approval is refused because nobody is present to give it.

A calendar you do not control deciding _when_ DeepCode runs is already worth
thinking about. It must never also decide what it may do.
