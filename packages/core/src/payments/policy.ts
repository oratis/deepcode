// Which bills are worth showing to a person at all.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4.2
//
// Everything here runs before anyone is asked and before anything is signed. A
// refusal is phrased in our own words; nothing the server wrote is repeated.

import type { PaymentsConfig } from '../config/types.js';
import { formatUsdc, parseAtomic, parseUsdc } from './amount.js';
import {
  DEFAULT_PAYMENT_NETWORKS,
  DEFAULT_PAYMENT_TOKENS,
  PAYMENT_ASSETS,
  paymentAssets,
  sameAddress,
  USDC_DECIMALS,
  type PaymentAsset,
} from './assets.js';
import { parseSignerCommand, type SignerProgram } from './signer.js';
import type { PaymentOption, PaymentQuote } from './x402.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;
/** `XKO` is how OKX writes an address on X Layer. It is the same account. */
const PAYER = /^(?:0x|xko)([0-9a-f]{40})$/i;

/** What signs: a program of the user's, or the wallet extension in their browser. */
export type PaymentSigner = SignerProgram | { wallet: 'okx' };

export interface PaymentPolicy {
  /** By network, then token, each in the order of the settings: the order of preference. */
  assets: PaymentAsset[];
  /** `0x` and lower case: some servers refuse mixed case that is not a valid checksum. */
  payer: string;
  signer: PaymentSigner;
  maxPerPayment: bigint;
  maxPerDay: bigint;
  /** For model requests, which are approved once per session. Absent: never paid. */
  maxPerSession?: bigint;
}

export type ResolvedPaymentPolicy =
  { ok: true; policy: PaymentPolicy } | { ok: false; problems: string[] };

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS.test(value) && !ZERO_ADDRESS.test(value);
}

/**
 * Turn settings into a policy, or say everything that is wrong with them.
 *
 * Any problem means no payments at all. Settings are plain JSON, so the static
 * type proves nothing here, and guessing around a typo in a spending limit is
 * the wrong way to be helpful.
 */
export function resolvePaymentPolicy(
  config: PaymentsConfig | undefined,
  home?: string,
): ResolvedPaymentPolicy {
  const problems: string[] = [];
  const raw = (config ?? {}) as Record<string, unknown>;
  if (raw.enabled !== true) problems.push('payments.enabled is not true');

  const list = (key: string, fallback: readonly string[], known: string[]): string[] => {
    const value = raw[key] ?? fallback;
    if (!Array.isArray(value) || value.length === 0) {
      problems.push(`payments.${key} must list at least one of ${known.join(', ')}`);
      return [];
    }
    const listed = [...new Set(value as unknown[])];
    if (listed.every((entry) => (known as unknown[]).includes(entry))) return listed as string[];
    problems.push(`payments.${key} has an unsupported entry (supported: ${known.join(', ')})`);
    return [];
  };
  const values = (key: 'network' | 'symbol') => [
    ...new Set(PAYMENT_ASSETS.map((row): string => row[key])),
  ];
  const networks = list('networks', DEFAULT_PAYMENT_NETWORKS, values('network'));
  const tokens = list('tokens', DEFAULT_PAYMENT_TOKENS, values('symbol'));
  const assets = networks.flatMap((network) =>
    tokens.flatMap((token) => paymentAssets(network).filter((row) => row.symbol === token)),
  );
  // A network that can never be paid on is a mistake worth hearing about.
  for (const network of networks)
    if (tokens.length > 0 && !assets.some((row) => row.network === network))
      problems.push(`payments.tokens has no token that DeepCode knows on ${network}`);

  const account = typeof raw.payer === 'string' && PAYER.exec(raw.payer)?.[1];
  const payer = account && `0x${account.toLowerCase()}`;
  if (!isAddress(payer)) problems.push('payments.payer must be a 0x or XKO address');
  const signer = resolveSigner(raw, home);
  if ('problem' in signer) problems.push(signer.problem);
  const maxPerPayment = parseUsdc(raw.maxPerPayment);
  if (!maxPerPayment)
    problems.push('payments.maxPerPayment must be a positive amount such as "0.05"');
  const maxPerDay = parseUsdc(raw.maxPerDay);
  if (!maxPerDay) problems.push('payments.maxPerDay must be a positive amount such as "1"');
  const maxPerSession = parseUsdc(raw.maxPerSession);
  if (raw.maxPerSession !== undefined && !maxPerSession)
    problems.push('payments.maxPerSession must be a positive amount such as "0.5", or left out');

  if (problems.length > 0 || 'problem' in signer || !maxPerPayment || !maxPerDay)
    return { ok: false, problems };
  return {
    ok: true,
    policy: {
      assets,
      payer: payer as string,
      signer,
      maxPerPayment,
      maxPerDay,
      ...(maxPerSession ? { maxPerSession } : {}),
    },
  };
}

function resolveSigner(
  { wallet, signerCommand }: Record<string, unknown>,
  home: string | undefined,
): PaymentSigner | { problem: string } {
  if (wallet === undefined) {
    const program = parseSignerCommand(signerCommand, home);
    return 'problem' in program
      ? { problem: `payments.signerCommand ${program.problem}` }
      : program;
  }
  if (wallet !== 'okx') return { problem: 'payments.wallet must be "okx", or left out' };
  if (signerCommand !== undefined)
    return { problem: 'payments.wallet and payments.signerCommand cannot be used together' };
  return { wallet };
}

export interface SelectedOption {
  option: PaymentOption;
  asset: PaymentAsset;
  amount: bigint;
}

/** Pick the option to put in front of the user, or explain why none qualifies. */
export function selectOption(
  quote: PaymentQuote,
  policy: PaymentPolicy,
): SelectedOption | { refusal: string } {
  const accepted: SelectedOption[] = [];
  const refusals: string[] = [];
  for (const option of quote.options) {
    const checked = checkOption(option, policy);
    if ('refusal' in checked) refusals.push(checked.refusal);
    else accepted.push(checked);
  }
  accepted.sort(
    (a, b) =>
      policy.assets.indexOf(a.asset) - policy.assets.indexOf(b.asset) ||
      (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0),
  );
  return accepted[0] ?? { refusal: [...new Set(refusals)].join('; ') };
}

function checkOption(
  option: PaymentOption,
  policy: PaymentPolicy,
): SelectedOption | { refusal: string } {
  const refuse = (refusal: string) => ({ refusal });
  const { extra } = option;
  if (option.scheme !== 'exact') return refuse('the payment scheme is not "exact"');
  if ((extra.assetTransferMethod ?? 'eip3009') !== 'eip3009')
    return refuse('the transfer method is not EIP-3009');
  // Any other flow moves the money before the server has done the work.
  if ((extra.paymentFlow ?? 'authorization') !== 'authorization')
    return refuse('the payment flow takes the money before the resource is delivered');

  const known = paymentAssets(option.network);
  if (!known[0]) return refuse('the network is not one DeepCode supports');
  const { networkName } = known[0];
  if (!policy.assets.some((row) => row.network === option.network))
    return refuse(`${networkName} is not in payments.networks`);
  const asset = known.find((row) => sameAddress(row.address, option.asset));
  if (!asset)
    return refuse(
      `the token is not the official ${known.map((row) => row.symbol).join(' or ')} contract ` +
        `on ${networkName}`,
    );
  if (!policy.assets.includes(asset)) return refuse(`${asset.symbol} is not in payments.tokens`);
  // We could sign with the right domain anyway, but a server that got this wrong
  // cannot settle the result, and one that did it on purpose deserves nothing.
  if (extra.name !== asset.domainName || extra.version !== asset.domainVersion)
    return refuse(`the token details do not match ${asset.symbol} on ${asset.networkName}`);
  if (extra.decimals !== undefined && extra.decimals !== USDC_DECIMALS)
    return refuse(`the quote misstates how many decimals ${asset.symbol} has`);
  if (!isAddress(option.payTo)) return refuse('the recipient is not a valid address');

  const amount = parseAtomic(option.amount);
  if (amount === undefined) return refuse('the amount is malformed');
  if (amount === 0n) return refuse('the amount is zero');
  if (amount > policy.maxPerPayment)
    return refuse(
      `${formatUsdc(amount)} ${asset.symbol} is over the limit of ` +
        `${formatUsdc(policy.maxPerPayment)} per payment (payments.maxPerPayment)`,
    );
  return { option, asset, amount };
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * May a signature be sent to this address? HTTPS only, because whoever reads the
 * header can redeem it. Plain HTTP to this machine is allowed on a testnet so
 * that the flow can be tried without a certificate.
 */
export function endpointRefusal(url: URL, asset: PaymentAsset): string | undefined {
  if (url.username || url.password) return 'the address contains credentials';
  if (url.protocol === 'https:') return undefined;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname))
    return asset.testnet
      ? undefined
      : 'plain HTTP is only allowed for local testing on a testnet, not on a real-money network';
  return 'the address is not HTTPS';
}

/**
 * The bill has to be for the thing that was requested. The quote may leave out
 * the query string, as servers that price a whole route do; if it has one, it
 * must be the same.
 */
export function quotedUrlRefusal(requested: URL, quotedUrl: string): string | undefined {
  let quoted: URL;
  try {
    quoted = new URL(quotedUrl);
  } catch {
    return 'the quote is not for the address that was requested';
  }
  return quoted.origin === requested.origin &&
    quoted.origin !== 'null' &&
    quoted.pathname === requested.pathname &&
    (quoted.search === '' || quoted.search === requested.search) &&
    !quoted.username &&
    !quoted.password
    ? undefined
    : 'the quote is not for the address that was requested';
}
