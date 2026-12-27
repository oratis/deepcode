import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Many tests start processes and flush journals to the disk, which takes
    // seconds on a busy machine. One that hangs still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
