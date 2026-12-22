// x402 v2 wire format: what a server asks for, and what we send back.
// Spec: https://github.com/x402-foundation/x402 (specs/x402-specification-v2.md,
//       specs/transports-v2/http.md, specs/transports-v2/mcp.md)
//
// Everything parsed here was written by the server that wants the money. This
// file only decides whether it is well formed; `policy.ts` decides whether it is
// acceptable. Text fields (`error`, `description`, `serviceName`, …) are never
// read out of a quote, so there is no path by which they reach an approval.

import { Buffer } from 'node:buffer';

export const X402_VERSION = 2;
export const MCP_PAYMENT_META = 'x402/payment';
export const MCP_RECEIPT_META = 'x402/payment-response';

/** Base64 length. Node drops a response whose headers exceed 16 KiB anyway. */
const MAX_HEADER_CHARS = 16 * 1024;
const MAX_MCP_QUOTE_CHARS = 64 * 1024;
const MAX_OPTIONS = 16;
/**
 * What we echo back travels in a request header, and most servers cap those at
 * 16 KiB in total. Refusing before signing beats a 431 after signing.
 */
const MAX_ECHO_CHARS = 8 * 1024;

type JsonObject = Record<string, unknown>;

/** One entry of `accepts`, with the types checked but nothing else. */
export interface PaymentOption {
  /** As received. The server compares `accepted` with its own copy, key by key. */
  raw: JsonObject;
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: JsonObject;
}

export interface PaymentQuote {
  resourceUrl: string;
  resource: JsonObject;
  options: PaymentOption[];
  extensions?: JsonObject;
}

/** The message is ours and safe to show; it never quotes the server. */
export class QuoteError extends Error {}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function decodeHeader(header: string): unknown {
  if (header.length > MAX_HEADER_CHARS) throw new QuoteError('the payment header is too large');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(header) || header.length % 4 !== 0)
    throw new QuoteError('the payment header is not valid base64');
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(header, 'base64')),
    );
  } catch {
    throw new QuoteError('the payment header is not valid JSON');
  }
}

/** Read the `PAYMENT-REQUIRED` header of an HTTP 402. */
export function parseHttpQuote(header: string | null): PaymentQuote {
  if (!header) throw new QuoteError('the server sent no x402 v2 PAYMENT-REQUIRED header');
  return parseQuote(decodeHeader(header));
}

export function parseQuote(value: unknown): PaymentQuote {
  if (!isObject(value)) throw new QuoteError('the payment request is not a JSON object');
  if (value.x402Version !== X402_VERSION)
    throw new QuoteError('the payment request is not x402 version 2');
  const { resource, accepts, extensions } = value;
  if (!isObject(resource) || !text(resource.url, 4096))
    throw new QuoteError('the payment request names no resource');
  if (!Array.isArray(accepts) || accepts.length === 0 || accepts.length > MAX_OPTIONS)
    throw new QuoteError(`the payment request must offer 1 to ${MAX_OPTIONS} ways to pay`);
  if (extensions !== undefined && !isObject(extensions))
    throw new QuoteError('the payment request has malformed extensions');
  return {
    resourceUrl: resource.url,
    resource,
    options: accepts.map(parseOption),
    extensions,
  };
}

function parseOption(value: unknown): PaymentOption {
  if (
    !isObject(value) ||
    !text(value.scheme, 64) ||
    !text(value.network, 128) ||
    !text(value.amount, 128) ||
    !text(value.asset, 128) ||
    !text(value.payTo, 128) ||
    typeof value.maxTimeoutSeconds !== 'number' ||
    !Number.isSafeInteger(value.maxTimeoutSeconds) ||
    value.maxTimeoutSeconds < 1 ||
    (value.extra !== undefined && !isObject(value.extra))
  )
    throw new QuoteError('the payment request has a malformed payment option');
  return {
    raw: value,
    scheme: value.scheme,
    network: value.network,
    amount: value.amount,
    asset: value.asset,
    payTo: value.payTo,
    maxTimeoutSeconds: value.maxTimeoutSeconds,
    extra: value.extra ?? {},
  };
}

/**
 * Find the quote in an MCP tool result, or undefined when it is not one.
 *
 * The spec puts the same object in `structuredContent` and, as a string, in
 * `content[0].text`; clients prefer the first. Only an error result counts, so a
 * tool that merely returns x402-shaped data is not mistaken for a bill.
 */
export function mcpQuote(result: {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}): unknown {
  if (result.isError !== true) return undefined;
  if (looksLikeQuote(result.structuredContent)) {
    return JSON.stringify(result.structuredContent).length <= MAX_MCP_QUOTE_CHARS
      ? result.structuredContent
      : undefined;
  }
  const first = result.content?.[0];
  if (first?.type !== 'text' || !text(first.text, MAX_MCP_QUOTE_CHARS)) return undefined;
  try {
    const parsed = JSON.parse(first.text) as unknown;
    return looksLikeQuote(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function looksLikeQuote(value: unknown): boolean {
  return isObject(value) && 'x402Version' in value && 'accepts' in value;
}

/** EIP-3009 `transferWithAuthorization` arguments, as x402 carries them. */
export interface TransferAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export function fitsPaymentHeader(quote: PaymentQuote, option: PaymentOption): boolean {
  return (
    JSON.stringify([quote.resource, option.raw, quote.extensions ?? null]).length <= MAX_ECHO_CHARS
  );
}

/**
 * Build the `PaymentPayload`. `resource`, `accepted` and `extensions` go back
 * exactly as received: the spec requires the echo, and it is the server's own
 * data. None of it is covered by the signature.
 */
export function buildPaymentPayload(
  quote: PaymentQuote,
  option: PaymentOption,
  authorization: TransferAuthorization,
  signature: string,
): JsonObject {
  return {
    x402Version: X402_VERSION,
    resource: quote.resource,
    accepted: option.raw,
    payload: { signature, authorization },
    ...(quote.extensions ? { extensions: quote.extensions } : {}),
  };
}

export function encodePaymentHeader(payload: JsonObject): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/** What the server says happened. A claim, not proof: only the chain is proof. */
export interface PaymentReceipt {
  success: boolean;
  network: string;
  transaction?: string;
  errorReason?: string;
}

export function parseHttpReceipt(header: string | null): PaymentReceipt | undefined {
  if (!header) return undefined;
  try {
    return parseReceipt(decodeHeader(header));
  } catch {
    return undefined;
  }
}

export function parseReceipt(value: unknown): PaymentReceipt | undefined {
  if (!isObject(value) || typeof value.success !== 'boolean' || !text(value.network, 128))
    return undefined;
  const { transaction, errorReason } = value;
  return {
    success: value.success,
    network: value.network,
    // Both end up in the ledger and on screen, so only their exact shapes pass.
    ...(typeof transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(transaction)
      ? { transaction }
      : {}),
    ...(typeof errorReason === 'string' && /^[a-z0-9_]{1,64}$/.test(errorReason)
      ? { errorReason }
      : {}),
  };
}
