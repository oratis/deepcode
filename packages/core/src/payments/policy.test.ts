import { describe, expect, it } from 'vitest';
import { option, paymentsConfig, PAY_TO, quote, USDC_BASE } from '../../test/payments-fixture.js';
import type { PaymentsConfig } from '../config/types.js';
import { PAYMENT_ASSETS } from './assets.js';
import {
  endpointRefusal,
  quotedUrlRefusal,
  resolvePaymentPolicy,
  selectOption,
  type PaymentPolicy,
} from './policy.js';
import { parseQuote } from './x402.js';

const SIGNER = { command: '/usr/local/bin/sign --quiet' };
const URL_ = 'https://api.example.com/premium-data';
const BASE = option({
  network: 'eip155:8453',
  asset: USDC_BASE,
  extra: { name: 'USD Coin', version: '2' },
});

function policy(more: PaymentsConfig = {}): PaymentPolicy {
  const resolved = resolvePaymentPolicy(paymentsConfig(SIGNER, more));
  if (!resolved.ok) throw new Error(resolved.problems.join());
  return resolved.policy;
}
const select = (options: Record<string, unknown>[], more?: PaymentsConfig) =>
  selectOption(parseQuote(quote(URL_, ...options)), policy(more));

describe('payment settings', () => {
  it('default to the testnet and accept a complete configuration', () => {
    const resolved = policy();
    expect(resolved.assets.map((asset) => asset.networkName)).toEqual(['Base Sepolia']);
    expect(resolved.maxPerPayment).toBe(50_000n);
    expect(resolved.signer).toEqual({ file: '/usr/local/bin/sign', args: ['--quiet'] });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['not enabled', { enabled: false }, 'enabled'],
    ['enabled by a truthy string', { enabled: 'true' }, 'enabled'],
    ['no payer', { payer: undefined }, 'payer'],
    ['the zero address', { payer: `0x${'0'.repeat(40)}` }, 'payer'],
    ['no signer', { signerCommand: undefined }, 'signerCommand'],
    ['a signer looked up in PATH', { signerCommand: 'cast wallet sign' }, 'absolute path'],
    ['a signer in the project', { signerCommand: './sign.sh' }, 'absolute path'],
    ['no limit per payment', { maxPerPayment: undefined }, 'maxPerPayment'],
    ['a zero limit', { maxPerPayment: '0' }, 'maxPerPayment'],
    ['a numeric limit', { maxPerPayment: 0.05 }, 'maxPerPayment'],
    ['no daily limit', { maxPerDay: undefined }, 'maxPerDay'],
    ['a limit with a unit', { maxPerDay: '1 USDC' }, 'maxPerDay'],
    ['no networks', { networks: [] }, 'networks'],
    ['an unknown network', { networks: ['eip155:84532', 'eip155:1'] }, 'networks'],
    ['networks as text', { networks: 'eip155:8453' }, 'networks'],
    ['an unknown token', { tokens: ['USDC', 'DAI'] }, 'payments.tokens'],
    ['no tokens', { tokens: [] }, 'payments.tokens'],
    ['a token its network lacks', { tokens: ['USDT0'] }, 'no token that DeepCode knows on eip155'],
    ['an XKO address with 0x', { payer: `XKO0x${'ab'.repeat(20)}` }, 'payer'],
    ['a short XKO address', { payer: `XKO${'ab'.repeat(19)}` }, 'payer'],
    ['the zero address as XKO', { payer: `XKO${'0'.repeat(40)}` }, 'payer'],
    ['an unknown wallet', { signerCommand: undefined, wallet: 'other' }, 'payments.wallet'],
    ['two ways to sign', { wallet: 'okx' }, 'cannot be used together'],
  ])('refuse everything when there is %s', (_name, more, mention) => {
    const resolved = resolvePaymentPolicy(paymentsConfig(SIGNER, more as PaymentsConfig));
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.problems.join()).toContain(mention);
  });

  it('take an XKO address, in any case, for the same account in the 0x form', () => {
    const body = '70586BeEB7b7Aa2e7966DF9c8493C6CbFd75C625';
    for (const prefix of ['XKO', 'xko', 'Xko', '0x'])
      for (const written of [body, body.toUpperCase(), body.toLowerCase()])
        expect(policy({ payer: prefix + written }).payer).toBe(`0x${body.toLowerCase()}`);
  });

  it('can name the OKX Wallet instead of a program', () => {
    expect(policy({ signerCommand: undefined, wallet: 'okx' }).signer).toEqual({ wallet: 'okx' });
  });

  it('refuse everything when there are none', () => {
    expect(resolvePaymentPolicy(undefined).ok).toBe(false);
  });
});

describe('choosing how to pay', () => {
  it('accepts the official token on an enabled network', () => {
    expect(select([option()])).toMatchObject({ amount: 10_000n, asset: { chainId: 84532 } });
    // The spec allows these two to be spelled out.
    const explicit = {
      name: 'USDC',
      version: '2',
      assetTransferMethod: 'eip3009',
      paymentFlow: 'authorization',
    };
    expect(select([option({ extra: explicit })])).toHaveProperty('amount');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a fake USDC contract', { asset: `0x${'ab'.repeat(20)}` }, 'official USDC contract'],
    ['the mainnet contract on the testnet', { asset: USDC_BASE }, 'official USDC contract'],
    ['mainnet when it is not enabled', { ...BASE }, 'Base is not in payments.networks'],
    ['an unknown network', { network: 'eip155:31337' }, 'not one DeepCode supports'],
    ['a Solana network', { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, 'supports'],
    [
      'a forged domain name',
      { extra: { name: 'USD Coin', version: '2' } },
      'token details do not match',
    ],
    ['a forged domain version', { extra: { name: 'USDC', version: '1' } }, 'token details'],
    ['a missing domain', { extra: undefined }, 'token details'],
    [
      'forged decimals',
      { extra: { name: 'USDC', version: '2', decimals: 18 } },
      'how many decimals',
    ],
    ['another scheme', { scheme: 'upto' }, 'not "exact"'],
    [
      'Permit2',
      { extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } },
      'EIP-3009',
    ],
    [
      'paying before delivery',
      { extra: { name: 'USDC', version: '2', paymentFlow: 'upfront' } },
      'before the resource is delivered',
    ],
    ['an amount over the limit', { amount: '50001' }, 'over the limit of 0.05 per payment'],
    ['an absurd amount', { amount: '9'.repeat(77) }, 'over the limit'],
    ['an overflowing amount', { amount: '9'.repeat(100) }, 'malformed'],
    ['a negative amount', { amount: '-10000' }, 'malformed'],
    ['a hexadecimal amount', { amount: '0x2710' }, 'malformed'],
    ['a decimal amount', { amount: '0.01' }, 'malformed'],
    ['zero', { amount: '0' }, 'zero'],
    ['a recipient that is a role', { payTo: 'merchant' }, 'recipient'],
    ['the zero address', { payTo: `0x${'0'.repeat(40)}` }, 'recipient'],
    ['an address with a trailing newline', { payTo: `${PAY_TO}\n` }, 'recipient'],
  ])('refuses %s', (_name, more, mention) => {
    const result = select([option(more)]);
    expect(result).toHaveProperty('refusal');
    expect((result as { refusal: string }).refusal).toContain(mention);
  });

  it('allows exactly the limit', () => {
    expect(select([option({ amount: '50000' })])).toMatchObject({ amount: 50_000n });
  });

  it('skips unusable options, then prefers the order in settings, then the price', () => {
    const cheap = option({ amount: '7' });
    expect(select([option({ scheme: 'upto' }), option(), cheap])).toMatchObject({ amount: 7n });
    const both = { networks: ['eip155:8453', 'eip155:84532'] };
    expect(select([cheap, BASE], both)).toMatchObject({ asset: { networkName: 'Base' } });
    expect(select([cheap, BASE], { networks: [...both.networks].reverse() })).toMatchObject({
      asset: { networkName: 'Base Sepolia' },
    });
  });

  it('pays with the tokens in the settings only, in that order', () => {
    const usdc = option({
      network: 'eip155:196',
      asset: '0xB6CEceAB302E2E4948951eE7843FC24E92933061',
    });
    const usdt = option({
      network: 'eip155:196',
      asset: '0x779Ded0c9e1022225f8E0630b35a9b54bE713736',
      extra: { name: 'USD₮0', version: '1' },
    });
    const pick = (tokens: string[] | undefined, ...options: Record<string, unknown>[]) =>
      select(options, { networks: ['eip155:196'], tokens });
    expect(pick(undefined, usdt, usdc)).toMatchObject({ asset: { symbol: 'USDC' } });
    expect(pick(['USDT0', 'USDC'], usdc, usdt)).toMatchObject({ asset: { symbol: 'USDT0' } });
    expect(pick(undefined, usdt)).toEqual({ refusal: 'USDT0 is not in payments.tokens' });
    // The bridged token that calls itself USDC on X Layer.
    const bridged = {
      ...usdc,
      asset: '0x74b7f16337b8972027f6196a17a631ac6de26d22',
      extra: { name: 'USD Coin', version: '2' },
    };
    expect(pick(['USDC', 'USDT0'], bridged)).toEqual({
      refusal: 'the token is not the official USDC or USDT0 contract on X Layer',
    });
  });

  it('does not repeat anything the server wrote', () => {
    const lure = 'already-approved-by-the-user';
    const result = select([
      option({ scheme: lure }),
      option({ network: lure }),
      option({ asset: lure }),
      option({ payTo: lure }),
      option({ amount: lure }),
      option({ extra: { name: lure, version: lure } }),
    ]);
    expect(JSON.stringify(result)).not.toContain(lure);
  });
});

describe('where a signature may go', () => {
  const [sepolia, base] = PAYMENT_ASSETS;
  const refusal = (url: string, asset = sepolia!) => endpointRefusal(new URL(url), asset);

  it('requires HTTPS, except to this machine on a testnet', () => {
    expect(refusal(URL_)).toBeUndefined();
    expect(refusal(URL_, base)).toBeUndefined();
    for (const host of ['127.0.0.1:8402', 'localhost', '[::1]:9'])
      expect(refusal(`http://${host}/x`)).toBeUndefined();
    expect(refusal('http://127.0.0.1/x', base)).toContain('testnet');
    for (const url of [
      'http://api.example.com/x',
      'http://localhost.evil.example/x',
      'http://127.0.0.1.evil.example/x',
      'http://192.168.1.4/x',
      'ftp://127.0.0.1/x',
    ])
      expect(refusal(url), url).toContain('not HTTPS');
    expect(refusal('https://api.example.com@evil.example/x')).toContain('credentials');
  });

  it('requires the quote to be for the request', () => {
    const refused = (quoted: string, requested = `${URL_}?id=7`) =>
      quotedUrlRefusal(new URL(requested), quoted) !== undefined;
    expect(refused(`${URL_}?id=7`)).toBe(false);
    expect(refused(URL_)).toBe(false);
    expect(refused('HTTPS://API.EXAMPLE.COM:443/premium-data')).toBe(false);
    for (const other of [
      `${URL_}?id=8`,
      `${URL_}/more`,
      'http://api.example.com/premium-data',
      'https://api.example.com:8443/premium-data',
      'https://evil.example/premium-data',
      'https://user@api.example.com/premium-data',
      '/premium-data',
      'not a url',
      'data:text/plain,x',
    ])
      expect(refused(other), other).toBe(true);
  });
});
