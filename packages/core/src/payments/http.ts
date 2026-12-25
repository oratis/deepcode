// Web pages that answer with HTTP 402.
// Plan: docs/WEB3_PAYMENTS_PLAN.md · Docs: docs/web3-payments.md

import type { ToolResult } from '../types.js';
import type { AuthorizedPayment, HttpPayments, HttpTrace, PaymentPort } from './port.js';

/** `HttpPayments`, given the port to pay with. */
export async function payForHttp(
  port: Pick<PaymentPort, 'authorize'>,
  ...[bill, unpaid, retry, signal]: Parameters<HttpPayments>
): ReturnType<HttpPayments> {
  const note = (text: string, result: ToolResult): ToolResult => ({
    ...result,
    content: `${text}\n\n${result.content}`,
  });
  const decision = await port.authorize(
    { channel: 'http', url: bill.url.toString(), quote: bill.headers.get('payment-required') },
    signal,
  );
  if (!decision.paid) return note(decision.message, unpaid);

  const { payment } = decision;
  const trace: HttpTrace = {};
  const finish = () =>
    payment.finish(
      trace.answer
        ? {
            kind: 'answered',
            stillUnpaid: trace.answer.status === 402,
            receipt: trace.answer.headers.get('payment-response'),
          }
        : { kind: trace.sent ? 'lost' : 'unsent' },
    );
  let result: ToolResult;
  try {
    result = withoutSignature(await retry(trace, payment.header), payment);
  } catch (error) {
    throw await failedAfterPayment(error, payment, finish);
  }
  const { answer } = trace;
  const outcome = await finish();
  if (answer && answer.status >= 300 && answer.status < 400)
    return note(`${outcome} The server answered with a redirect, which was not followed.`, result);
  return note(outcome, result);
}

/**
 * A server can send back what it was sent. The signature is good until it
 * expires, and has no business in a transcript or in front of a model.
 */
export function withoutSignature<T>(value: T, { header, payload }: AuthorizedPayment): T {
  const { signature } = (payload.payload ?? {}) as { signature?: string };
  const secrets = [header, signature].filter((secret) => !!secret) as string[];
  const clean = (text: string) =>
    secrets.reduce((rest, secret) => rest.replaceAll(secret, '[payment signature removed]'), text);
  // Text by text, not on the JSON of it all, where a match could begin inside an escape.
  const walk = (part: unknown): unknown => {
    if (typeof part === 'string') return clean(part);
    if (Array.isArray(part)) return part.map(walk);
    if (typeof part !== 'object' || part === null) return part;
    return Object.fromEntries(Object.entries(part).map(([key, item]) => [clean(key), walk(item)]));
  };
  return walk(value) as T;
}

/** What to throw when something breaks after paying: it has to say so. */
export async function failedAfterPayment(
  error: unknown,
  payment: AuthorizedPayment,
  finish: () => Promise<string>,
): Promise<Error> {
  // Not as `cause`: the original may repeat the signature.
  const message = withoutSignature((error as Error).message, payment);
  return new Error(`${message}\n\n${await finish()}`);
}
