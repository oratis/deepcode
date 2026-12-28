// A CLI session for tests: type a line, and wait for what it prints.

import { PassThrough } from 'node:stream';
import { expect, vi } from 'vitest';
import { startRepl, type ReplOpts } from './repl.js';

/** Where readline puts the cursor. */
// eslint-disable-next-line no-control-regex
const CURSOR = /\x1b\[\d*[A-Z]/g;
const timeout = 30_000;

export function openSession(options: Omit<ReplOpts, 'input' | 'output'>) {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk) => (printed += chunk));
  const ended = startRepl({ input, output, noColor: true, bare: true, ...options });
  /** Without the cursor's moves. */
  const text = (): string => printed.replace(CURSOR, '');
  return {
    ended,
    /** Type a line when asked for one: what comes before that is lost. */
    say: async (line: string, prompt = '› ') => {
      await vi.waitFor(() => expect(text()).toMatch(new RegExp(`${prompt}$`)), { timeout });
      input.write(`${line}\r`);
    },
    /** Type a line whether asked or not. */
    type: (line: string, end = '\r') => input.write(`${line}${end}`),
    seen: (what: string | RegExp) => vi.waitFor(() => expect(text()).toMatch(what), { timeout }),
    text,
  };
}
