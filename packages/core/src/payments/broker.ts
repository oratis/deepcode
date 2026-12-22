// The one path from "HTTP 402" to a signature.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4
//
//   parse → policy → ask a person → reserve → sign → record → hand back
//
// Tools get this object only through ToolContext, from ToolExecutionService,
// which supplies `approve`. A tool can ask for a payment; it cannot approve one,
// pick the recipient's network or token, or see the signer.

import { createHash, randomBytes } from 'node:crypto';
import type { PaymentsConfig } from '../config/types.js';
import { formatUsdc } from './amount.js';
import type { PaymentAsset } from './assets.js';
import { PaymentLedger, type PaymentEntry, type Reservation } from './ledger.js';
import {
  endpointRefusal,
  quotedUrlRefusal,
  resolvePaymentPolicy,
  selectOption,
  type PaymentPolicy,
  type SelectedOption,
} from './policy.js';
import { SIGNER_TIMEOUT_MS, signTypedData, transferTypedData } from './signer.js';
import {
  buildPaymentPayload,
  encodePaymentHeader,
  fitsPaymentHeader,
  parseHttpQuote,
  parseHttpReceipt,
  parseQuote,
  parseReceipt,
  type PaymentQuote,
  type PaymentReceipt,
  type TransferAuthorization,
} from './x402.js';

/** The name approvals, permission rules, hooks and capabilities know this by. */
export const PAYMENT_ACTION = 'payment.send';

/** A quote may ask for a longer-lived signature. It does not get one. */
const MAX_VALIDITY_S = 600;
/** Facilitators reject an authorization with less than this left. */
const MIN_REMAINING_S = 6;

export type PaymentRequest =
  | {
      channel: 'http';
      /** The URL that answered 402, after redirects. */
      url: string;
      /** Value of its `PAYMENT-REQUIRED` header. */
      quote: string | null;
    }
  | {
      channel: 'mcp';
      server: string;
      tool: string;
      args: Record<string, unknown>;
      /** Absent for a stdio server, which is a local program the user configured. */
      endpoint?: string;
      quote: unknown;
    };

export type PaymentOutcome =
  /** The signature never left: the amount is given back. */
  | { kind: 'unsent' }
  /** Sent, then no answer. */
  | { kind: 'lost' }
  | {
      kind: 'answered';
      /** The server asked for payment again instead of delivering. */
      stillUnpaid: boolean;
      /** `PAYMENT-RESPONSE` header, or the MCP `_meta` value. */
      receipt: unknown;
    };

export interface AuthorizedPayment {
  /** MCP `_meta["x402/payment"]`. */
  payload: Record<string, unknown>;
  /** HTTP `PAYMENT-SIGNATURE`. */
  header: string;
  /** Record what happened. Returns a sentence for the tool result. */
  finish(outcome: PaymentOutcome): Promise<string>;
}

export type PaymentDecision =
  { paid: true; payment: AuthorizedPayment } | { paid: false; message: string };

/** What a tool sees. */
export interface ToolPayments {
  authorize(request: PaymentRequest, signal?: AbortSignal): Promise<PaymentDecision>;
}

export interface PaymentApproval {
  /** Complete on its own: some clients show nothing else. Holds no server text. */
  reason: string;
  input: Record<string, unknown>;
}

export interface PaymentBrokerOptions {
  config: PaymentsConfig;
  /** DeepCode data directory. */
  directory: string;
  sessionId?: string;
  /** Undefined means a person said yes to exactly this payment. */
  approve: (request: PaymentApproval, signal?: AbortSignal) => Promise<string | undefined>;
  /** Tests only. */
  now?: () => number;
  home?: string;
  signerTimeoutMs?: number;
}

class Refusal extends Error {}

interface Target {
  channel: Reservation['channel'];
  /** For the approval. */
  shown: string;
  /** For the ledger: without a query string. */
  stored: string;
  key: unknown[];
  input: Record<string, unknown>;
}

export class PaymentBroker implements ToolPayments {
  private readonly ledger: PaymentLedger;
  private readonly now: () => number;
  /** Signed payments whose outcome is not known yet, for whoever has to give up waiting. */
  private readonly open = new Map<string, string>();

  constructor(private readonly options: PaymentBrokerOptions) {
    this.now = options.now ?? Date.now;
    this.ledger = new PaymentLedger(options.directory, this.now);
  }

  /** A warning when the call was cut off after a signature had been handed out. */
  openPaymentWarning(): string | undefined {
    return this.open.size > 0 ? [...this.open.values()].join('\n') : undefined;
  }

  async authorize(request: PaymentRequest, signal?: AbortSignal): Promise<PaymentDecision> {
    try {
      return { paid: true, payment: await this.pay(request, signal) };
    } catch (error) {
      return { paid: false, message: `Payment required, not paid: ${(error as Error).message}.` };
    }
  }

  private async pay(request: PaymentRequest, signal?: AbortSignal): Promise<AuthorizedPayment> {
    const resolved = resolvePaymentPolicy(this.options.config, this.options.home);
    if (!resolved.ok) throw new Refusal(resolved.problems.join('; '));
    const { policy } = resolved;
    const quote =
      request.channel === 'http' ? parseHttpQuote(request.quote) : parseQuote(request.quote);
    const selected = selectOption(quote, policy);
    if ('refusal' in selected) throw new Refusal(selected.refusal);
    const target = describeTarget(request, quote, selected);

    const validity = Math.min(selected.option.maxTimeoutSeconds, MAX_VALIDITY_S);
    const timeoutMs = this.options.signerTimeoutMs ?? SIGNER_TIMEOUT_MS;
    const reservation = (): Reservation => ({
      network: selected.asset.network,
      asset: selected.asset.address,
      amount: selected.amount.toString(),
      payer: policy.payer,
      payTo: selected.option.payTo,
      channel: target.channel,
      resource: target.stored,
      request: createHash('sha256').update(JSON.stringify(target.key)).digest('hex'),
      expires: Math.ceil((this.now() + timeoutMs) / 1000) + validity,
      ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
    });
    const limits = { perDay: policy.maxPerDay };

    const before = await this.ledger.check(reservation(), limits);
    if (before.refusal) throw new Refusal(before.refusal);
    const declined = await this.options.approve(
      describeApproval(target, selected, policy, before.used, before.earlier),
      signal,
    );
    if (declined !== undefined) throw new Refusal(declined);
    const stopIfCancelled = () => {
      if (signal?.aborted) throw new Refusal('the request was cancelled');
    };
    stopIfCancelled();

    const reserved = await this.ledger.reserve(reservation(), limits);
    if ('refusal' in reserved) throw new Refusal(reserved.refusal);
    const { id } = reserved;

    const authorization: TransferAuthorization = {
      from: policy.payer,
      to: selected.option.payTo,
      value: selected.amount.toString(),
      validAfter: '0',
      validBefore: String(Math.floor(this.now() / 1000) + validity),
      nonce: `0x${randomBytes(32).toString('hex')}`,
    };
    const expires = Number(authorization.validBefore);
    let signature: string;
    try {
      signature = await signTypedData({
        program: policy.signer,
        typedData: transferTypedData(selected.asset, authorization),
        signal,
        timeoutMs,
        home: this.options.home,
      });
      if (this.now() / 1000 + MIN_REMAINING_S > expires)
        throw new Refusal(
          `signing took longer than the ${validity} s the server allows, so nothing was sent`,
        );
      // On disk before the caller can send it. From here on it counts as spent.
      await this.ledger.update(id, { type: 'signed', expires, nonce: authorization.nonce });
      stopIfCancelled();
    } catch (error) {
      // The signature, if there is one, has not left this function.
      await this.ledger.update(id, { type: 'released', reason: 'not sent' });
      throw error;
    }
    const summary = describePayment(selected);
    this.open.set(id, mayBeSpent(summary, policy.payer, expires));

    const payload = buildPaymentPayload(quote, selected.option, authorization, signature);
    return {
      payload,
      header: encodePaymentHeader(payload),
      finish: async (outcome) => {
        const receipt =
          outcome.kind !== 'answered'
            ? undefined
            : request.channel === 'http'
              ? parseHttpReceipt(outcome.receipt as string | null)
              : parseReceipt(outcome.receipt);
        const result = judge(outcome, receipt, selected.asset);
        let text = describeResult(result, summary, policy.payer, expires);
        try {
          await this.ledger.update(id, result);
        } catch (error) {
          text += ` This could not be recorded: ${(error as Error).message}.`;
        }
        this.open.delete(id);
        return text;
      },
    };
  }
}

function describeTarget(
  request: PaymentRequest,
  quote: PaymentQuote,
  selected: SelectedOption,
): Target {
  if (request.channel === 'http') {
    const url = new URL(request.url);
    url.hash = '';
    const refusal =
      endpointRefusal(url, selected.asset) ?? quotedUrlRefusal(url, quote.resourceUrl);
    if (refusal) throw new Refusal(refusal);
    if (!fitsPaymentHeader(quote, selected.option))
      throw new Refusal('the quote is too large to send back in a header');
    return {
      channel: 'http',
      shown: url.origin + shorten(url.href.slice(url.origin.length)),
      stored: url.origin + shorten(url.pathname),
      key: ['http', 'GET', url.href],
      input: { url: url.href },
    };
  }
  const { server, tool, endpoint } = request;
  // Both names reach the approval, and the server chose the second one.
  if (![server, tool].every((name) => /^[A-Za-z0-9_.@/-]{1,128}$/.test(name)))
    throw new Refusal('the MCP server or tool name has characters that cannot be shown safely');
  if (quote.resourceUrl !== `mcp://tool/${tool}`)
    throw new Refusal('the quote is not for the tool that was called');
  if (endpoint !== undefined) {
    const refusal = endpointRefusal(new URL(endpoint), selected.asset);
    if (refusal) throw new Refusal(refusal);
  }
  return {
    channel: 'mcp',
    shown: `the tool "${tool}" on the MCP server "${server}"`,
    stored: `mcp://${server}/${tool}`,
    key: ['mcp', server, tool, canonical(request.args)],
    input: { server, tool },
  };
}

/** Same arguments, same key, whatever order the model wrote them in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, entry]) => [key, canonical(entry)]);
}

/**
 * For the part after the host only. A long host is always shown whole, because
 * its end is what says who it belongs to. `URL` has escaped anything unprintable.
 */
function shorten(rest: string): string {
  const max = 160;
  return rest.length <= max
    ? rest
    : `${rest.slice(0, max)}… (${rest.length - max} more characters)`;
}

function networkLabel(asset: PaymentAsset): string {
  return asset.testnet ? `${asset.networkName} (testnet)` : `${asset.networkName} (REAL MONEY)`;
}

function describePayment({ amount, asset, option }: SelectedOption): string {
  return `${formatUsdc(amount)} ${asset.symbol} on ${networkLabel(asset)} to ${option.payTo}`;
}

function describeApproval(
  target: Target,
  selected: SelectedOption,
  policy: PaymentPolicy,
  used: bigint,
  earlier: PaymentEntry | undefined,
): PaymentApproval {
  return {
    reason: [
      `Pay ${describePayment(selected)} for ${target.shown}.`,
      `Paid from ${policy.payer}. It cannot be undone.`,
      `Last 24 hours: ${formatUsdc(used)} of ${formatUsdc(policy.maxPerDay)} USDC used.`,
      ...(earlier
        ? [
            `You already signed ${formatUsdc(BigInt(earlier.amount))} USDC for this same request at ` +
              `${earlier.at}, and it was never confirmed.`,
          ]
        : []),
      'This approves one payment only, even if you choose "always".',
    ].join(' '),
    input: {
      ...target.input,
      amount: `${formatUsdc(selected.amount)} ${selected.asset.symbol}`,
      network: `${networkLabel(selected.asset)}, ${selected.asset.network}`,
      payTo: selected.option.payTo,
      payer: policy.payer,
    },
  };
}

type Result = Parameters<PaymentLedger['update']>[1];

function judge(
  outcome: PaymentOutcome,
  receipt: PaymentReceipt | undefined,
  asset: PaymentAsset,
): Result {
  if (outcome.kind === 'unsent') return { type: 'released', reason: 'not sent' };
  if (outcome.kind === 'lost') return { type: 'unconfirmed' };
  // A receipt for some other network is not a receipt for this payment.
  const relevant = receipt?.network === asset.network ? receipt : undefined;
  if (outcome.stillUnpaid || relevant?.success === false)
    return { type: 'failed', reason: relevant?.errorReason ?? 'still asking for payment' };
  if (relevant?.success) return { type: 'settled', transaction: relevant.transaction };
  return { type: 'unconfirmed' };
}

function mayBeSpent(summary: string, payer: string, expires: number): string {
  return (
    `[payment] A payment of ${summary} was signed and may have been sent. ` +
    `The money may already be spent, and the signature can be used until ` +
    `${new Date(expires * 1000).toISOString()}. Check ${payer} on a block explorer.`
  );
}

function describeResult(result: Result, summary: string, payer: string, expires: number): string {
  switch (result.type) {
    case 'settled':
      return (
        `[payment] Paid ${summary}. The server reports it as settled` +
        `${result.transaction ? ` in transaction ${result.transaction}` : ''}.`
      );
    case 'released':
      return `[payment] A payment of ${summary} was signed but not sent. Nothing was spent.`;
    case 'failed':
      return (
        `[payment] A payment of ${summary} was signed and sent, but the server did not accept it ` +
        `(${result.reason}). The money may still be spent: the server has the signature and can use ` +
        `it until ${new Date(expires * 1000).toISOString()}. It will not be paid again before then. ` +
        `Check ${payer} on a block explorer.`
      );
    default:
      return mayBeSpent(summary, payer, expires).replace(
        'was signed and may have been sent.',
        'was signed and sent, but the server did not confirm it.',
      );
  }
}
