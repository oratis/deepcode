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
  const result = withoutSignature(await retry(trace, payment.header), payment);
  const { answer } = trace;
  const outcome = await payment.finish(
    answer
      ? {
          kind: 'answered',
          stillUnpaid: answer.status === 402,
          receipt: answer.headers.get('payment-response'),
        }
      : { kind: trace.sent ? 'lost' : 'unsent' },
  );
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
  return [header, signature]
    .filter((secret) => secret !== undefined && secret !== '')
    .reduce<T>(
      (rest, secret) =>
        JSON.parse(JSON.stringify(rest).replaceAll(secret!, '[payment signature removed]')) as T,
      value,
    );
}
