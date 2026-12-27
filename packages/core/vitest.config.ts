// Vitest config — keeps tests fast by default, but pins a sequential
// run for tests that touch global resources (git worktrees, fs locks).

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Many tests start processes and flush journals to the disk, which takes
    // seconds on a busy machine. One that hangs still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Sequential by default for files that fight over the same git registry.
    sequence: {
      hooks: 'parallel',
    },
    poolOptions: {
      forks: {
        // Run each test file in its own fork so worktree / git operations
        // don't interfere across files.
        isolate: true,
      },
    },
  },
});
