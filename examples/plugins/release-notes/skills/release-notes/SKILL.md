---
name: release-notes
description: Write release notes from the commits since the last tag. Use when the user asks for release notes or a changelog entry.
---

# Release notes

1. Find the last tag with `git describe --tags --abbrev=0`. If there is none, use the whole history.
2. Read the commits since then: `git log --no-merges --format='%h %s%n%b' <tag>..HEAD`. For a commit whose message does not say what changed for the user, look at its diff.
3. Leave out what a user does not notice: refactoring, tests, build changes.
4. Write three lists, and leave out the empty ones: **New**, **Changed**, **Fixed**. One line each, about what the user can do or sees now, not about the code. Put anything that needs an action from the user first, and say which.
5. Show the notes. Change a file only if the user asked for it.
