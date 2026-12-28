import type { Job } from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';

import { addressOf, goesOn, groupJobs, jobStatus, plainOutput } from './jobs.js';

const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const job = (id: string, more: Partial<Job> = {}): Job => ({
  ...{ threadId: 'one', id, kind: 'command', state: 'running', startedAt: at(0) },
  ...more,
});

describe('groupJobs', () => {
  it('tells this session from the others, and what runs from what has ended', () => {
    const jobs = [
      job('a', { state: 'done', endedAt: at(1) }),
      job('b', { state: 'idle', kind: 'shell' }),
      job('c', { state: 'failed', endedAt: at(9) }),
      job('d', { threadId: 'two' }),
      job('e', { threadId: 'two', state: 'stopped', endedAt: at(2) }),
      job('f'),
    ];
    const ids = (threadId: string | null) =>
      Object.values(groupJobs(jobs, threadId)).map((group: Job[]) => group.map(({ id }) => id));
    expect(ids('one')).toEqual([['b', 'f'], ['d'], ['c', 'a']]);
    // Before its first message a session has none.
    expect(ids(null)).toEqual([[], ['b', 'd', 'f'], []]);
  });

  it('does not count a sub-agent the agent waits for as something that goes on', () => {
    expect(goesOn(job('a', { kind: 'agent', awaited: true }))).toBe(false);
    expect(goesOn(job('a', { kind: 'agent' }))).toBe(true);
    expect(goesOn(job('a', { kind: 'shell', state: 'idle' }))).toBe(true);
    expect(goesOn(job('a', { state: 'done' }))).toBe(false);
  });
});

describe('jobStatus', () => {
  const now = Date.parse(at(75));
  it.each([
    [{}, 'Running for 1 min 15 s'],
    [{ kind: 'shell', state: 'idle', endedAt: at(10) }, 'Open, last used 1m ago'],
    [{ state: 'done', endedAt: at(3), exitCode: 0 }, 'Done in 3 s'],
    [{ state: 'stopped', endedAt: at(3) }, 'Stopped after 3 s'],
    [{ state: 'failed', endedAt: at(3), exitCode: 2 }, 'Failed after 3 s (exit code 2)'],
    [{ kind: 'agent', state: 'failed', endedAt: at(3) }, 'Failed after 3 s'],
    // The clock of the server may be ahead.
    [{ startedAt: at(80) }, 'Running for 0 s'],
  ] as Array<[Partial<Job>, string]>)('%o: %s', (more, expected) => {
    expect(jobStatus(job('a', more), now)).toBe(expected);
  });
});

describe('addressOf', () => {
  it.each([
    ['http://localhost:5173/', 'localhost:5173'],
    ['http://127.0.0.1:8888/lab?token=abc', '127.0.0.1:8888/lab'],
    ['https://shop.localhost/', 'shop.localhost'],
    ['http://[::1]:3000/', '[::1]:3000'],
  ])('%s', (url, label) => expect(addressOf(job('a', { url }))).toEqual({ href: url, label }));

  it.each([
    'http://example.com/',
    'http://localhost.example.com/',
    'http://me@localhost:1/',
    'ftp://localhost:21/',
    'file:///etc/passwd',
    'javascript:alert(1)//localhost',
    'localhost:80',
    '',
  ])('is not %j', (url) => expect(addressOf(job('a', { url }))).toBeNull());

  it('is gone with the command', () => {
    const url = 'http://localhost:5173/';
    expect(addressOf(job('a', { url, state: 'stopped' }))).toBeNull();
  });
});

describe('plainOutput', () => {
  it.each([
    ['colors', '\x1b[32m  VITE\x1b[0m ready\n', '  VITE ready\n'],
    ['cursor moves', '\x1b[2J\x1b[1;1Hhere\x1b[?25l', 'here'],
    [
      'window titles',
      '\x1b]0;npm run dev\x07ok \x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\',
      'ok link',
    ],
    ['a progress bar', '10%\r50%\r100%\ndone\r\n', '100%\ndone\n'],
    ['a line that is not over', 'working\r', 'working'],
    ['other control characters', 'a\x00b\x08c\td', 'abc\td'],
  ])('leaves out %s', (_, text, expected) => expect(plainOutput(text)).toBe(expected));

  it('is quick with a long line that never ends', () => {
    const before = performance.now();
    plainOutput(`${'x'.repeat(65_536)}\r`.repeat(4) + '\x1b]'.repeat(20_000));
    expect(performance.now() - before).toBeLessThan(1_000);
  });
});
