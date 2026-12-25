import { PaymentLedger } from '@deepcode/core';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPaymentsCommand } from './payments-cmd.js';

vi.setConfig({ testTimeout: 30_000 });

const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';
const PAY_TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const TX = `0x${'12'.repeat(32)}`;

describe('deepcode payments', () => {
  let cwd: string;
  let directory: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-payments-cwd-'));
    directory = await mkdtemp(join(tmpdir(), 'dc-payments-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });

  async function run(args: string[], json = false) {
    const [output, errOutput] = [new PassThrough(), new PassThrough()];
    const code = await runPaymentsCommand(args, { cwd, directory, output, errOutput, json });
    return { code, out: String(output.read() ?? ''), err: String(errOutput.read() ?? '') };
  }
  const configure = (payments: Record<string, unknown>) =>
    writeFile(join(directory, 'settings.json'), JSON.stringify({ payments }));
  const complete = {
    enabled: true,
    networks: ['eip155:84532', 'eip155:8453'],
    payer: PAYER,
    signerCommand: '/bin/sh /home/me/sign.sh --password-file /home/me/secret-name',
    maxPerPayment: '0.05',
    maxPerDay: '1',
  };
  async function pay(resource: string, outcome: 'settled' | 'unconfirmed') {
    const ledger = new PaymentLedger(directory);
    const reserved = await ledger.reserve(
      {
        network: 'eip155:84532',
        asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        amount: '10000',
        payer: PAYER,
        payTo: PAY_TO,
        channel: 'http',
        resource,
        request: resource,
        expires: 1_900_000_000,
      },
      { perDay: 1_000_000n },
    );
    if (!('id' in reserved)) throw new Error(reserved.refusal);
    await ledger.update(reserved.id, { type: 'signed', expires: 1_900_000_000, nonce: '0x01' });
    await ledger.update(
      reserved.id,
      outcome === 'settled' ? { type: outcome, transaction: TX } : { type: outcome },
    );
  }

  it('is off by default, whatever the project says', async () => {
    await mkdir(join(cwd, '.deepcode'));
    await writeFile(
      join(cwd, '.deepcode', 'settings.json'),
      JSON.stringify({ payments: complete }),
    );
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/^Payments: off\n/);
    expect(out.toLowerCase()).not.toContain(PAYER.toLowerCase());
  });

  it('shows limits and use, without the signer arguments', async () => {
    await configure(complete);
    await pay('https://api.example.com/a', 'settled');
    await pay('https://api.example.com/b', 'unconfirmed');
    const { out } = await run(['status']);
    expect(out).toMatch(/^Payments: on\n/);
    expect(out).toContain('USDC on Base Sepolia (testnet), USDC on Base (REAL MONEY)');
    expect(out).toContain('0.05 USD per payment, 1 USD per 24 hours');
    expect(out).toContain('payments.maxPerSession is not set');
    expect(out).toContain('0.02 USD in the last 24 hours, 0.98 left');
    expect(out).toContain('1 payment(s) without a confirmation');
    const json = await run(['status'], true);
    expect(JSON.parse(json.out)).toMatchObject({
      enabled: true,
      ready: true,
      problems: [],
      signer: '/bin/sh',
      usedLast24Hours: '0.02',
      remaining: '0.98',
      unsettled: 1,
    });
    expect(out + json.out).not.toContain('secret-name');
  });

  it('shows OKX Wallet as the signer', async () => {
    await configure({
      ...complete,
      networks: ['eip155:196'],
      tokens: ['USDT0', 'USDC'],
      payer: PAYER.replace('0x', 'XKO'),
      signerCommand: undefined,
      wallet: 'okx',
    });
    const { out } = await run(['status']);
    expect(out).toMatch(/^Payments: on\n/);
    expect(out).toContain('USDT0 on X Layer (REAL MONEY), USDC on X Layer (REAL MONEY)');
    expect(out).toContain(`payer     : ${PAYER.toLowerCase()}`);
    expect(out).toContain('signer    : OKX Wallet, in your browser');
    expect(JSON.parse((await run(['status'], true)).out)).toMatchObject({
      ready: true,
      signer: 'okx',
      networks: [{ network: 'eip155:196', token: 'USDT0' }, { token: 'USDC' }],
    });
  });

  it('explains what is missing', async () => {
    await configure({ enabled: true, signerCommand: '/nonexistent/sign' });
    const incomplete = await run(['status']);
    expect(incomplete.out).toContain('on, but not usable');
    expect(incomplete.out).toContain('maxPerDay');
    await configure({ ...complete, signerCommand: '/nonexistent/sign' });
    expect(JSON.parse((await run([], true)).out)).toMatchObject({
      ready: false,
      problems: ['/nonexistent/sign is not an executable file'],
    });
  });

  it('lists the latest payments and says what each state means', async () => {
    expect((await run(['history'])).out).toBe('No payments yet.\n');
    expect(JSON.parse((await run(['history'], true)).out)).toEqual([]);
    for (const [name, outcome] of [
      ['a', 'settled'],
      ['b', 'settled'],
      ['c', 'unconfirmed'],
    ] as const)
      await pay(`https://api.example.com/${name}`, outcome);
    const { out } = await run(['history', '2']);
    expect(out).not.toContain('example.com/a');
    expect(out).toContain(`tx  : ${TX}`);
    expect(out).toContain('may be spent');
    expect(out).toContain('(1 older payments not shown)');
    const json = JSON.parse((await run(['history', '1'], true)).out) as unknown[];
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({
      state: 'unconfirmed',
      amount: '0.01',
      network: 'Base Sepolia',
      payTo: PAY_TO,
    });
  });

  it('fails loudly on a damaged ledger and on bad arguments', async () => {
    await pay('https://api.example.com/a', 'settled');
    await appendFile(new PaymentLedger(directory).path, 'x\n');
    for (const sub of ['status', 'history']) {
      const { code, err } = await run([sub]);
      expect(code).toBe(1);
      expect(err).toContain('damaged');
    }
    for (const args of [['pay'], ['history', '0'], ['history', 'x'], ['status', 'x']]) {
      const { code, err } = await run(args);
      expect(code).toBe(2);
      expect(err).toContain('Usage');
    }
  });
});
