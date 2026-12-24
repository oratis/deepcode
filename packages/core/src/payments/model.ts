// Model requests through a gateway that answers HTTP 402.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4.5
//
// The provider retries some failures by itself. A retry must never pay a second
// time, so whatever goes wrong once a gateway has asked for money comes back as
// a 402 of our own, which the provider does not retry.

import type { Fetch, PaymentPort } from './port.js';

/** Time to the response headers, as in the provider, whose own timer is off. */
const HEADERS_TIMEOUT_MS = 10 * 60_000;

/** The money may be gone and the answer did not arrive. */
class PaymentError extends Error {
  override readonly name = 'PaymentError';
}

/** Cancelling a body whose connection has already broken rejects. */
const discard = (response: Response) => response.body?.cancel().catch(() => undefined);

export async function payForModel<T>(
  payments: Pick<PaymentPort, 'authorize'>,
  run: (fetch: Fetch) => Promise<T>,
  fetch: Fetch = globalThis.fetch,
): Promise<T> {
  /** What became of the payment, once there is one. */
  let spent: string | undefined;

  const send: Fetch = async (url, init) => {
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error('the gateway did not answer in time')),
      HEADERS_TIMEOUT_MS,
    );
    const signals = init?.signal ? [init.signal, timeout.signal] : [timeout.signal];
    try {
      return await fetch(url, { ...init, signal: AbortSignal.any(signals) });
    } finally {
      clearTimeout(timer);
    }
  };
  const stop = (message: string) => Response.json({ error: { message } }, { status: 402 });

  const paying: Fetch = async (url, init) => {
    // Whatever made the provider try again, there is one payment per model request.
    if (spent) return stop(spent);
    const bill = await send(url, init);
    // Without a quote it is not a bill: DeepSeek answers 402 for an empty balance.
    if (bill.status !== 402 || !bill.headers.has('payment-required')) return bill;
    await discard(bill);
    if (bill.redirected || typeof init?.body !== 'string')
      return stop('Payment required, not paid: the request was redirected or cannot be repeated.');

    const quote = bill.headers.get('payment-required');
    const decision = await payments.authorize(
      { channel: 'model', url: String(url), body: init.body, quote },
      init.signal ?? undefined,
    );
    if (!decision.paid) return stop(decision.message);

    const { payment } = decision;
    spent = '[payment] A payment was signed, and what became of it is not known.';
    const headers = new Headers(init.headers);
    headers.set('payment-signature', payment.header);
    let answer: Response;
    try {
      // The signature goes to the address that asked for it and nowhere else.
      answer = await send(url, { ...init, headers, redirect: 'manual' });
    } catch {
      return stop((spent = await payment.finish({ kind: 'lost' })));
    }
    spent = await payment.finish({
      kind: 'answered',
      stillUnpaid: answer.status === 402,
      receipt: answer.headers.get('payment-response'),
    });
    if (answer.ok) return answer;
    await discard(answer);
    return stop((spent += ` The gateway answered with status ${answer.status}.`));
  };

  try {
    return await run(paying);
  } catch (error) {
    if (!spent) throw error;
    const { message } = error as Error;
    throw new PaymentError(message.includes(spent) ? message : `${message} ${spent}`, {
      cause: error,
    });
  }
}
