// Which bills are worth showing to a person at all.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4.2
//
// Everything here runs before anyone is asked and before anything is signed. A
// refusal is phrased in our own words; nothing the server wrote is repeated.

import type { PaymentsConfig } from '../config/types.js';
import { formatUsdc, parseAtomic, parseUsdc } from './amount.js';
import {
  DEFAULT_PAYMENT_NETWORKS,
  PAYMENT_ASSETS,
  paymentAsset,
  USDC_DECIMALS,
  type PaymentAsset,
} from './assets.js';
import { parseSignerCommand, type SignerProgram } from './signer.js';
import type { PaymentOption, PaymentQuote } from './x402.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;

export interface PaymentPolicy {
  /** In the order the user listed them, which is also the order of preference. */
  assets: PaymentAsset[];
  payer: string;
  signer: SignerProgram;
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

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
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

  const networks = raw.networks ?? DEFAULT_PAYMENT_NETWORKS;
  const assets: PaymentAsset[] = [];
  if (!Array.isArray(networks) || networks.length === 0) {
    problems.push('payments.networks must list at least one network');
  } else {
    for (const network of new Set(networks as unknown[])) {
      const asset = typeof network === 'string' ? paymentAsset(network) : undefined;
      if (asset) assets.push(asset);
      else {
        const known = PAYMENT_ASSETS.map((row) => row.network).join(', ');
        problems.push(`payments.networks has an unsupported entry (supported: ${known})`);
      }
    }
  }

  if (!isAddress(raw.payer)) problems.push('payments.payer must be a 0x address');
  const signer = parseSignerCommand(raw.signerCommand, home);
  if ('problem' in signer) problems.push(`payments.signerCommand ${signer.problem}`);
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
      payer: raw.payer as string,
      signer,
      maxPerPayment,
      maxPerDay,
      ...(maxPerSession ? { maxPerSession } : {}),
    },
  };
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

  const asset = policy.assets.find((row) => row.network === option.network);
  if (!asset) {
    const known = paymentAsset(option.network);
    return refuse(
      known
        ? `${known.networkName} is not in payments.networks`
        : 'the network is not one DeepCode supports',
    );
  }
  if (!sameAddress(option.asset, asset.address))
    return refuse(`the token is not the official USDC contract on ${asset.networkName}`);
  // We could sign with the right domain anyway, but a server that got this wrong
  // cannot settle the result, and one that did it on purpose deserves nothing.
  if (extra.name !== asset.domainName || extra.version !== asset.domainVersion)
    return refuse(`the token details do not match USDC on ${asset.networkName}`);
  if (extra.decimals !== undefined && extra.decimals !== USDC_DECIMALS)
    return refuse('the quote misstates how many decimals USDC has');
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
