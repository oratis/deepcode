import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { DispatchVerdict } from '@deepcode/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalPrompt } from './approval.js';
import { makePalette } from './render.js';

describe('REPL approval prompt', () => {
  let cwd: string;
  let output: PassThrough;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-approval-'));
    output = new PassThrough();
  });
  afterEach(() => rm(cwd, { recursive: true, force: true }));

  const ask = async (tool: string, reply: string) => {
    const question = vi.fn(async (_text: string) => reply);
    const prompt = approvalPrompt({ output, palette: makePalette(false), cwd, question });
    const verdict: DispatchVerdict = { decision: 'ask', source: 'permission', reason: 'because' };
    const decision = await prompt(tool, { amount: '0.01 USDC' }, verdict);
    const stored = await readFile(join(cwd, '.deepcode', 'settings.local.json'), 'utf8').catch(
      () => '',
    );
    return { decision, stored, question: question.mock.calls[0]![0], text: String(output.read()) };
  };

  it('stores "always" for an ordinary tool', async () => {
    const result = await ask('Bash', 'a');
    expect(result.decision).toBe('always');
    expect(result.question).toContain('[a]lways');
    expect(JSON.parse(result.stored)).toMatchObject({ permissions: { alwaysAllow: ['Bash'] } });
  });

  it('neither offers nor stores it for a payment', async () => {
    const result = await ask('payment.send', 'always');
    expect(result.decision).toBe('always');
    expect(result.question).toBe('     [y]es / [n]o: ');
    expect(result.stored).toBe('');
    expect(result.text).toContain('Approve payment.send?  because');
    expect(result.text).toContain('0.01 USDC');
  });

  it('takes anything but a yes as a no', async () => {
    for (const reply of ['', 'n', 'ok', 'yes please'])
      expect((await ask('payment.send', reply)).decision).toBe(false);
    expect((await ask('payment.send', ' YES ')).decision).toBe(true);
  });
});
