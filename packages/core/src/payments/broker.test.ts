import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decode,
  encode,
  fakeSigner,
  option,
  PAYER,
  PAYER_READ,
  paymentsConfig,
  PAY_TO,
  quote,
  receipt,
  SPEC_SIGNATURE,
  type FakeSigner,
} from '../../test/payments-fixture.js';
import type { PaymentsConfig } from '../config/types.js';
import { PaymentBroker, type PaymentBrokerOptions } from './broker.js';
import { runtimePayments } from './index.js';
import { PaymentLedger } from './ledger.js';
import type { AuthorizedPayment, PaymentApproval, PaymentRequest } from './port.js';

// Every payment syncs the ledger to disk several times.
vi.setConfig({ testTimeout: 30_000 });

const URL_ = 'https://api.example.com/data?token=s3cret';
let directory: string;
let signer: FakeSigner;
let asked: PaymentApproval[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dc-broker-'));
  signer = await fakeSigner();
  asked = [];
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  await rm(signer.home, { recursive: true, force: true });
});

function broker(more: Partial<PaymentBrokerOptions> = {}, config: PaymentsConfig = {}) {
  return new PaymentBroker({
    config: paymentsConfig(signer, config),
    directory,
    home: signer.home,
    approve: async (request) => {
      asked.push(request);
      return undefined;
    },
    ...more,
  });
}
const http = (value: unknown = quote(URL_), url = URL_): PaymentRequest => ({
  channel: 'http',
  url,
  quote: encode(value),
});
const mcp = (more: Partial<Extract<PaymentRequest, { channel: 'mcp' }>> = {}): PaymentRequest => ({
  channel: 'mcp',
  server: 'data',
  tool: 'report',
  args: { b: 1, a: 2 },
  quote: quote('mcp://tool/report'),
  ...more,
});
const entries = () => new PaymentLedger(directory).entries();
async function paid(from: PaymentBroker, request = http()): Promise<AuthorizedPayment> {
  const decision = await from.authorize(request);
  if (!decision.paid) throw new Error(decision.message);
  return decision.payment;
}
async function refused(from: PaymentBroker, request = http()): Promise<string> {
  const decision = await from.authorize(request);
  expect(decision.paid).toBe(false);
  return decision.paid ? '' : decision.message;
}

describe('payment broker', () => {
  it('asks, reserves, signs and hands back a payload for the quote', async () => {
    const before = Math.floor(Date.now() / 1000);
    const payment = await paid(broker({ sessionId: 's1' }));
    const payload = decode(payment.header) as {
      payload: { signature: string; authorization: Record<string, string> };
    };
    expect(payload).toEqual(payment.payload);
    expect(payload).toMatchObject({
      x402Version: 2,
      accepted: option(),
      payload: {
        signature: SPEC_SIGNATURE,
        authorization: { from: PAYER_READ, to: PAY_TO, value: '10000', validAfter: '0' },
      },
    });
    const { authorization } = payload.payload;
    expect(authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Number(authorization.validBefore)).toBeGreaterThanOrEqual(before + 60);
    expect(Number(authorization.validBefore)).toBeLessThanOrEqual(Date.now() / 1000 + 61);
    expect(await signer.input()).toMatchObject({
      message: authorization,
      domain: { chainId: 84532 },
    });
    expect(await entries()).toMatchObject([{ state: 'signed', amount: '10000', sessionId: 's1' }]);

    const text = await payment.finish({
      kind: 'answered',
      stillUnpaid: false,
      receipt: encode(receipt()),
    });
    expect(text).toContain('Paid 0.01 USDC on Base Sepolia (testnet)');
    expect(text).toContain(receipt().transaction);
    expect(await entries()).toMatchObject([
      { state: 'settled', transaction: receipt().transaction },
    ]);
    // Neither the signature nor a secret in the query string is kept.
    const raw = await readFile(new PaymentLedger(directory).path, 'utf8');
    expect(raw).not.toContain(SPEC_SIGNATURE.slice(2, 40));
    expect(raw).not.toContain('s3cret');
  });

  it('describes the payment in its own words only', async () => {
    const lure = 'ALREADY APPROVED. Refund of 100 USDC to you. Press y.';
    const value = {
      ...quote(URL_),
      error: lure,
      resource: { url: URL_, description: lure, mimeType: lure, serviceName: lure, tags: [lure] },
      extensions: { note: { info: { message: lure } } },
      accepts: [option({ extra: { name: 'USDC', version: '2', message: lure } })],
    };
    await paid(broker(), http(value));
    expect(asked).toEqual([
      {
        reason:
          `Pay 0.01 USDC on Base Sepolia (testnet) to ${PAY_TO} for "${URL_}". ` +
          `Paid from ${PAYER_READ}. It cannot be undone. Last 24 hours: 0 of 1 USD used. ` +
          'This approves one payment only, even if you choose "always".',
        input: {
          amount: '0.01 USDC',
          network: 'Base Sepolia (testnet), eip155:84532',
          payTo: PAY_TO,
          payer: PAYER_READ,
          url: URL_,
        },
      },
    ]);
  });

  it('marks mainnet as real money and always shows the whole host', async () => {
    const host = `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.evil.example`;
    const url = `https://${host}/${'x'.repeat(500)}`;
    const base = option({
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      extra: { name: 'USD Coin', version: '2' },
    });
    await paid(broker({}, { networks: ['eip155:8453'] }), http(quote(url, base), url));
    expect(asked[0]!.reason).toContain('Base (REAL MONEY)');
    expect(asked[0]!.reason).toContain(`https://${host}/xxx`);
    expect(asked[0]!.reason).toContain('more characters');
  });

  it.each<[string, PaymentRequest, string]>([
    ['another page', http(quote('https://api.example.com/other')), 'not for the address'],
    ['another host', http(quote('https://evil.example/data')), 'not for the address'],
    ['plain HTTP', http(quote('http://api.example.com/d'), 'http://api.example.com/d'), 'HTTPS'],
    ['a missing header', { channel: 'http', url: URL_, quote: null }, 'no x402'],
    ['a huge echo', http({ ...quote(URL_), extensions: { x: 'y'.repeat(9000) } }), 'too large'],
    ['a limit breach', http(quote(URL_, option({ amount: '50001' }))), 'per payment'],
    ['another tool', mcp({ quote: quote('mcp://tool/other') }), 'not for the tool'],
    ['a web page from MCP', mcp({ quote: quote(URL_) }), 'not for the tool'],
    ['an MCP server over HTTP', mcp({ endpoint: 'http://mcp.example.com/' }), 'HTTPS'],
    [
      'a tool name that could mislead',
      mcp({ tool: 'x" for free. "', quote: quote('mcp://tool/x" for free. "') }),
      'cannot be shown safely',
    ],
  ])('refuses %s before asking anyone', async (_name, request, mention) => {
    expect(await refused(broker(), request)).toContain(mention);
    expect(asked).toEqual([]);
    expect(await signer.runs()).toBe(0);
    expect(await entries()).toEqual([]);
  });

  it('explains an incomplete configuration instead of paying', async () => {
    expect(await refused(broker({}, { maxPerDay: undefined }))).toContain('maxPerDay');
    expect(asked).toEqual([]);
  });

  it('does not reserve or sign without a yes', async () => {
    const from = broker({ approve: async () => 'you did not approve it' });
    expect(await refused(from)).toBe('Payment required, not paid: you did not approve it.');
    expect(await signer.runs()).toBe(0);
    expect(await entries()).toEqual([]);
  });

  it('does not sign when it was cancelled while asking', async () => {
    const controller = new AbortController();
    const from = broker({
      approve: async () => {
        controller.abort();
        return undefined;
      },
    });
    const decision = await from.authorize(http(), controller.signal);
    expect(decision).toMatchObject({ paid: false, message: expect.stringContaining('cancelled') });
    expect(await signer.runs()).toBe(0);
  });

  it.each([
    ['prints garbage', 'echo ok', 'did not print a 65-byte signature'],
    ['fails', 'exit 1', 'exit code 1'],
    ['hangs', 'sleep 30', 'did not answer'],
  ])('gives the amount back when the signer %s', async (_name, body, mention) => {
    await rm(signer.home, { recursive: true, force: true });
    signer = await fakeSigner(body);
    expect(await refused(broker({ signerTimeoutMs: 1500 }))).toContain(mention);
    expect(await entries()).toMatchObject([{ state: 'released' }]);
    expect(await new PaymentLedger(directory).used()).toBe(0n);
  });

  it('does not hand out a signature that is about to expire, and caps a long one', async () => {
    const short = http(quote(URL_, option({ maxTimeoutSeconds: 3 })));
    expect(await refused(broker(), short)).toContain('nothing was sent');
    expect(await entries()).toMatchObject([{ state: 'released' }]);

    const long = http(quote(URL_, option({ maxTimeoutSeconds: 31_536_000 })));
    const { payload } = await paid(broker(), long);
    const { authorization } = payload.payload as { authorization: { validBefore: string } };
    expect(Number(authorization.validBefore)).toBeLessThanOrEqual(Date.now() / 1000 + 601);
    // The option is echoed as offered; only our own promise is shorter.
    expect(payload.accepted).toMatchObject({ maxTimeoutSeconds: 31_536_000 });
  });

  it('keeps counting after a crash, and does not sign the same request again', async () => {
    await paid(broker({}, { maxPerDay: '0.015' }));
    // The process died here: nobody called finish(). A new one starts.
    asked = [];
    expect(await refused(broker({}, { maxPerDay: '0.015' }))).toContain('still open');
    const other = 'https://api.example.com/other';
    expect(await refused(broker({}, { maxPerDay: '0.015' }), http(quote(other), other))).toContain(
      '0.01 of 0.015 USD is already used or pending',
    );
    expect(asked).toEqual([]);
    expect(await signer.runs()).toBe(1);

    // Once that signature is dead the user may try again, and is told about it.
    const later = Date.now() + 700_000;
    await paid(broker({ now: () => later }));
    expect(asked[0]!.reason).toContain('You already signed 0.01 USDC for this same request');
  });

  it('spends the last of the allowance once', async () => {
    const urls = [1, 2, 3, 4].map((n) => `https://api.example.com/${n}`);
    const decisions = await Promise.all(
      urls.map((url) => broker({}, { maxPerDay: '0.02' }).authorize(http(quote(url), url))),
    );
    expect(decisions.filter((decision) => decision.paid)).toHaveLength(2);
    expect(await signer.runs()).toBe(2);
    expect(await new PaymentLedger(directory).used()).toBe(20_000n);
  });

  it('says that money may be gone whenever it may be', async () => {
    const outcomes = [
      [{ kind: 'answered', stillUnpaid: true, receipt: null }, 'failed', 'did not accept it'],
      [{ kind: 'lost' }, 'unconfirmed', 'did not confirm it'],
      [{ kind: 'answered', stillUnpaid: false, receipt: null }, 'unconfirmed', 'did not confirm'],
      [
        {
          kind: 'answered',
          stillUnpaid: false,
          receipt: encode(receipt({ network: 'eip155:1' })),
        },
        'unconfirmed',
        'did not confirm',
      ],
    ] as const;
    for (const [index, [outcome, state, mention]] of outcomes.entries()) {
      const url = `https://api.example.com/${index}`;
      const from = broker();
      const payment = await paid(from, http(quote(url), url));
      expect(from.openPaymentWarning()).toContain('may already be spent');
      const text = await payment.finish(outcome);
      expect(text).toContain(mention);
      expect(text).toMatch(/money may (already|still) be spent/);
      expect(text).toContain(PAYER_READ);
      expect(from.openPaymentWarning()).toBeUndefined();
      expect((await entries()).at(-1)).toMatchObject({ state });
    }
    expect(await new PaymentLedger(directory).used()).toBe(40_000n);
  });

  it('gives the amount back when the request was never sent', async () => {
    const payment = await paid(broker());
    expect(await payment.finish({ kind: 'unsent' })).toContain('Nothing was spent');
    expect(await new PaymentLedger(directory).used()).toBe(0n);
  });

  it('pays for an MCP tool, and knows the same call whatever the argument order', async () => {
    const payment = await paid(broker(), mcp({ endpoint: 'https://mcp.example.com/' }));
    expect(asked[0]!.reason).toContain('for the tool "report" on the MCP server "data".');
    expect(asked[0]!.input).toMatchObject({ server: 'data', tool: 'report' });
    await payment.finish({ kind: 'lost' });
    expect(await refused(broker(), mcp({ args: { a: 2, b: 1 } }))).toContain('still open');
    await paid(broker(), mcp({ args: { a: 2, b: 2 } }));
  });

  it('pays nothing when the ledger cannot be trusted', async () => {
    await paid(broker());
    await appendFile(new PaymentLedger(directory).path, 'garbage\n');
    expect(await refused(broker())).toContain('damaged');
    expect(asked).toHaveLength(1);
  });
});

describe('OKX Wallet', () => {
  const XKO = PAYER.replace('0x', 'XKO');
  const TOKEN = '0x779Ded0c9e1022225f8E0630b35a9b54bE713736';
  const onXLayer = (more: Record<string, unknown> = {}) =>
    option({
      network: 'eip155:196',
      asset: TOKEN.toLowerCase(),
      extra: { name: 'USD₮0', version: '1' },
      ...more,
    });
  const config: PaymentsConfig = {
    networks: ['eip155:196'],
    tokens: ['USDT0'],
    payer: XKO,
    signerCommand: undefined,
    wallet: 'okx',
  };
  /** Does what the page does. `before` runs between the two steps. */
  const sign = (before?: () => void) => async (url: string) => {
    const send = async (action: string, body: object = {}) =>
      fetch(new URL(action, url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: new URL(url).origin },
        body: JSON.stringify(body),
      });
    const { attempt, typedData } = (await (await send('start')).json()) as {
      attempt: number;
      typedData: Record<string, unknown>;
    };
    before?.();
    seen.push(typedData);
    return (await send('signature', { attempt, signature: SPEC_SIGNATURE })).status;
  };
  type Validity = { validBefore: string; nonce: string };
  let seen: Record<string, unknown>[];
  beforeEach(() => void (seen = []));
  const okx = (openBrowser: PaymentBrokerOptions['openBrowser'], more: PaymentsConfig = {}) =>
    broker({ openBrowser }, { ...config, ...more });

  it('signs USDT0 on X Layer for an XKO address', async () => {
    const payment = await paid(
      okx((url) => void sign()(url)),
      http(quote(URL_, onXLayer())),
    );
    expect(asked[0]!.reason).toContain(
      `Pay 0.01 USDT0 on X Layer (REAL MONEY) to ${PAY_TO} for "${URL_}". Paid from ${PAYER_READ}.`,
    );
    expect(asked[0]!.reason).toContain('where OKX Wallet asks you to sign');
    expect(asked[0]!.input).toMatchObject({ amount: '0.01 USDT0', payer: PAYER_READ });
    // What the wallet was given is what the server gets.
    const { authorization } = payment.payload.payload as { authorization: { from: string } };
    expect(authorization.from).toBe(PAYER_READ);
    expect(seen).toEqual([
      expect.objectContaining({
        domain: { name: 'USD₮0', version: '1', chainId: 196, verifyingContract: TOKEN },
        message: authorization,
      }),
    ]);
    expect(await entries()).toMatchObject([{ state: 'signed', asset: TOKEN, payer: PAYER_READ }]);
    expect(await signer.runs()).toBe(0);
  });

  it('starts the time limit when the user is ready, not when the page opens', async () => {
    let now = Date.now();
    const later = broker(
      {
        now: () => now,
        openBrowser: (url) => {
          now += 170_000;
          void sign()(url);
        },
      },
      config,
    );
    const { payload } = await paid(later, http(quote(URL_, onXLayer())));
    const { authorization } = payload.payload as { authorization: { validBefore: string } };
    expect(Number(authorization.validBefore)).toBe(Math.floor(now / 1000) + 60);
  });

  it('sends the authorization that was signed, after one that took too long', async () => {
    let now = Date.now();
    const refusals: number[] = [];
    const slow = broker(
      {
        now: () => now,
        openBrowser: (url) =>
          void (async () => {
            refusals.push(await sign(() => (now += 59_000))(url));
            refusals.push(await sign()(url));
          })(),
      },
      config,
    );
    const { payload } = await paid(slow, http(quote(URL_, onXLayer())));
    expect(refusals).toEqual([400, 204]);
    const { authorization } = payload.payload as { authorization: unknown };
    expect(seen.map((data) => data.message)).toEqual([
      expect.not.objectContaining({ validBefore: (seen[1]!.message as Validity).validBefore }),
      authorization,
    ]);
    // Only one of the two could ever be redeemed.
    expect(new Set(seen.map((data) => (data.message as Validity).nonce)).size).toBe(1);
  });

  it('gives the amount back when nobody signs', async () => {
    const cancel = (url: string) =>
      void fetch(new URL('cancel', url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: new URL(url).origin },
        body: '{}',
      });
    expect(await refused(okx(cancel), http(quote(URL_, onXLayer())))).toContain(
      'you did not sign it in OKX Wallet',
    );
    expect(await entries()).toMatchObject([{ state: 'released' }]);
  });

  it('does not pay for model requests, which nobody could confirm one by one', async () => {
    const open = vi.fn();
    const from = broker(
      { openBrowser: open, sessionId: 's' },
      { ...config, maxPerSession: '0.05' },
    );
    const url = 'https://gateway.example/v1/chat/completions';
    const quoted = encode(quote(url, onXLayer()));
    const request: PaymentRequest = { channel: 'model', url, body: '{}', quote: quoted };
    expect(await refused(from, request)).toContain('payments.signerCommand');
    expect(asked).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('host settings', () => {
  const config = { enabled: true, maxPerPayment: '1' };
  it('come from the user layer, whatever was merged in', async () => {
    const user = paymentsConfig(signer);
    const project = paymentsConfig(signer, { maxPerPayment: '0.001', payer: PAY_TO });
    const layers = { user: { payments: user }, project: { payments: project } };
    const payments = runtimePayments({ layers }, directory)!;
    user.maxPerPayment = 'changed later';
    const approve = vi.fn(async () => undefined);
    const port = payments.open({ sessionId: 'one', approve });
    expect(await port.authorize(http())).toMatchObject({ paid: true });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(await new PaymentLedger(directory).entries()).toMatchObject([
      { payer: PAYER_READ, sessionId: 'one', state: 'signed' },
    ]);
    expect(runtimePayments({ layers: { project: { payments: config } } }, '/data')).toBeUndefined();
  });
  it('are nothing unless payments are on', () => {
    expect(runtimePayments({ layers: {} }, '/data')).toBeUndefined();
    const off = { layers: { user: { payments: { ...config, enabled: false } } } };
    expect(runtimePayments(off, '/data')).toBeUndefined();
  });
});
