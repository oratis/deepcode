// Model requests through a gateway that answers HTTP 402.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4.5
//
// The provider's SDK retries some failures by itself. A retry must never pay a
// second time, so whatever goes wrong once a gateway has asked for money comes
// back as a 402 of our own, which the SDK does not retry.

import type { Fetch, PaymentPort } from './port.js';

/** Time to the response headers, as in the OpenAI SDK, whose own timer is off. */
const HEADERS_TIMEOUT_MS = 10 * 60_000;

/** The money may be gone and the answer did not arrive. */
class PaymentError extends Error {
  override readonly name = 'PaymentError';
}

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
    const bill = await send(url, init);
    if (bill.status !== 402) return bill;
    await bill.body?.cancel();
    if (bill.redirected || typeof init?.body !== 'string')
      return stop('Payment required, not paid: the request was redirected or cannot be repeated.');

    const quote = bill.headers.get('payment-required');
    const decision = await payments.authorize(
      { channel: 'model', url: String(url), body: init.body, quote },
      init.signal ?? undefined,
    );
    if (!decision.paid) return stop(decision.message);

    const { payment } = decision;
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
    await answer.body?.cancel();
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
