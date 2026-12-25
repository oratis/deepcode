import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runStatusLineCommand, StatusLineRunner, type StatusLinePayload } from './statusline.js';

const samplePayload: StatusLinePayload = {
  session_id: 'sess-1',
  model: 'deepseek-chat',
  cwd: '/tmp',
  mode: 'default',
  effort: 'medium',
  version: '0.1.0',
};

describe('runStatusLineCommand', () => {
  it('runs a command and returns its stdout (trimmed)', async () => {
    const r = await runStatusLineCommand(
      { type: 'command', command: 'echo "main · 2 modified"' },
      JSON.stringify(samplePayload),
    );
    expect(r).toBe('main · 2 modified');
  });

  it('feeds JSON payload to stdin', async () => {
    const r = await runStatusLineCommand(
      { type: 'command', command: "grep -o 'plan-mode-x' | head -1" },
      JSON.stringify({ ...samplePayload, mode: 'plan-mode-x' }),
    );
    expect(r).toContain('plan-mode-x');
  });

  it('caps output at 200 chars', async () => {
    const r = await runStatusLineCommand(
      { type: 'command', command: 'printf "x%.0s" $(seq 1 500)' },
      '',
    );
    expect(r.length).toBeLessThanOrEqual(200);
  });

  it('returns empty string on timeout', async () => {
    const r = await runStatusLineCommand({ type: 'command', command: 'sleep 10' }, '');
    expect(r).toBe('');
  }, 5000);

  it('returns empty string when command fails', async () => {
    const r = await runStatusLineCommand({ type: 'command', command: 'exit 1' }, '');
    expect(r).toBe('');
  });

  it('returns empty when config has no command', async () => {
    const r = await runStatusLineCommand({ type: 'command', command: '' }, '');
    expect(r).toBe('');
  });
});

describe('StatusLineRunner', () => {
  it('calls onUpdate only when the text changes', async () => {
    // A directory of its own: test runs in other checkouts share /tmp.
    const dir = await mkdtemp(join(tmpdir(), 'dc-statusline-'));
    const runs = join(dir, 'runs');
    const updates: string[] = [];
    const runner = new StatusLineRunner({
      // "first" once, then "same" every time.
      config: {
        type: 'command',
        command: `if [ -e '${runs}' ]; then echo same; else echo first; fi; echo x >> '${runs}'`,
      },
      payload: () => samplePayload,
      onUpdate: (text) => updates.push(text),
      debounceMs: 60_000,
    });
    try {
      runner.start();
      await vi.waitFor(() => expect(updates).toEqual(['first']), 4000);
      for (const count of [2, 3]) {
        runner.refresh();
        await vi.waitFor(
          async () => expect((await readFile(runs, 'utf8')).split('\n')).toHaveLength(count + 1),
          4000,
        );
      }
      await vi.waitFor(() => expect(updates).toEqual(['first', 'same']), 4000);
      // Time for a wrong third update to arrive.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(updates).toEqual(['first', 'same']);
    } finally {
      runner.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('runs the command again after each interval, until it is stopped', async () => {
    const payload = vi.fn(() => samplePayload);
    const runner = new StatusLineRunner({
      config: { type: 'command', command: 'echo x' },
      payload,
      onUpdate: () => {},
      debounceMs: 20,
    });
    runner.start();
    await vi.waitFor(() => expect(payload.mock.calls.length).toBeGreaterThan(2), 4000);
    runner.stop();
    const { length } = payload.mock.calls;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(payload).toHaveBeenCalledTimes(length);
  }, 15_000);

  it('honors DEEPCODE_STATUS_LINE_DEBOUNCE_MS env override', () => {
    process.env.DEEPCODE_STATUS_LINE_DEBOUNCE_MS = '1234';
    const runner = new StatusLineRunner({
      config: { type: 'command', command: 'echo x' },
      payload: () => samplePayload,
      onUpdate: () => {},
    });
    // Read private field via cast
    expect((runner as unknown as { debounceMs: number }).debounceMs).toBe(1234);
    delete process.env.DEEPCODE_STATUS_LINE_DEBOUNCE_MS;
  });
});
