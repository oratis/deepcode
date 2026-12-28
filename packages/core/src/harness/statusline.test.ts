import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runStatusLine, type StatusLinePayload } from './statusline.js';

let cwd: string;
let payload: StatusLinePayload;
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'dc-status-')));
  payload = {
    ...{ session_id: 's1', model: 'deepseek-chat', mode: 'default', effort: 'medium' },
    ...{ cwd, version: '1.2.3', output_style: 'concise' },
  };
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

const show = (command: string) => runStatusLine({ type: 'command', command }, payload);

describe('the status line', () => {
  it('gives the command the session, in its folder', async () => {
    expect(await show('cat > got.json; pwd')).toBe(cwd);
    expect(JSON.parse(await readFile(join(cwd, 'got.json'), 'utf8'))).toEqual(payload);
  });

  it('is one short line, whatever the command prints', async () => {
    expect(await show("printf '\\033[1;31mmain\\033[0m  3 files\\nsecond\\n'")).toBe(
      'main  3 files',
    );
    expect(await show("printf 'a\\033]0;title\\007b\\rc'")).toBe('a\\u{1b}]0;title\\u{7}b\\u{d}c');
    expect(await show("printf 'x%.0s' $(seq 1 500)")).toBe('x'.repeat(200));
  });

  it('is empty without a command, or with one that fails', async () => {
    expect(await runStatusLine(undefined, payload)).toBe('');
    expect(await show('')).toBe('');
    expect(await show('echo half; exit 3')).toBe('');
    expect(await show('no-such-program-here')).toBe('');
  });

  it('ends a command that takes too long, with all it started', async () => {
    const started = Date.now();
    expect(await show('(sleep 4; touch late) & sleep 30; echo done')).toBe('');
    expect(Date.now() - started).toBeLessThan(3500);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    await expect(readFile(join(cwd, 'late'))).rejects.toThrow('ENOENT');
  });
});
