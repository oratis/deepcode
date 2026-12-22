// WebFetch tool — fetch a URL and return its body as text.
// Spec: docs/DEVELOPMENT_PLAN.md §3.15 (M3c-rest, plan §3.15.4)
//
// Safety:
//   · Caps response at WEBFETCH_MAX_BYTES (default 5 MiB).
//   · Honors AbortSignal from agent loop.
//   · Strips request to HEAD/GET only — no POST from this tool (use Bash + curl
//     if a write is truly needed; permission gate catches that).
//   · SSRF guard: rejects targets that resolve to private/loopback/link-local
//     ranges, and re-checks every redirect hop (manual redirect following, capped
//     at MAX_REDIRECTS). See ./ssrf.ts.
//   · HTTP 402: paid only when the user has turned payments on, and only through
//     `ctx.payments`, which asks them. The paid request goes once, to the URL that
//     answered 402, and never follows a redirect. See ../payments/broker.ts.

import type { ToolPayments } from '../payments/index.js';
import type { ToolContext, ToolHandler, ToolResult } from '../types.js';
import { fetchPolicyFromEnv, ssrfCheckUrl } from './ssrf.js';

interface FetchInput {
  url: string;
  /** Optional prompt for the model — surfaced in response metadata for traceability. */
  prompt?: string;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

export const WebFetchTool: ToolHandler = {
  name: 'WebFetch',
  definition: {
    name: 'WebFetch',
    description:
      'Fetch a URL via GET and return its body as text. Capped at 5 MiB. Read-only — for writes, use Bash + curl with an explicit permission grant.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Absolute http(s) URL.',
        },
        prompt: {
          type: 'string',
          description: 'Optional intent — recorded in the result metadata.',
        },
      },
      required: ['url'],
    },
  },
  async execute(rawInput: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as FetchInput;
    if (!input?.url || typeof input.url !== 'string') {
      return { content: 'Error: url is required (string).', isError: true };
    }
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      return { content: `Error: invalid URL: ${input.url}`, isError: true };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        content: `Error: only http(s) URLs supported (got ${parsed.protocol}).`,
        isError: true,
      };
    }

    const trace: FetchTrace = {};
    const result = await get(parsed, input, ctx.signal, trace);
    return trace.answer?.status === 402 && ctx.payments
      ? payAndRetry(trace.answer, result, input, ctx.payments, ctx.signal)
      : result;
  },
};

/** What a payment needs to know about a request besides the text it produced. */
interface FetchTrace {
  /** The request left this machine, whether or not anything came back. */
  sent?: boolean;
  /** The last response, kept even if reading its body then failed. */
  answer?: { url: URL; status: number; headers: Headers };
}

/**
 * One GET with its own time limit.
 *
 * With `payment`, the first answer is final: anyone who receives that header can
 * redeem it, so a redirect must not carry it anywhere else.
 */
async function get(
  parsed: URL,
  input: FetchInput,
  signal: AbortSignal | undefined,
  trace: FetchTrace,
  payment?: string,
): Promise<ToolResult> {
  const maxBytes = Number(process.env['DEEPCODE_WEBFETCH_MAX_BYTES'] ?? DEFAULT_MAX_BYTES);
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const linkedAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', linkedAbort);

  try {
    // Follow redirects manually so each hop is SSRF-checked (fetch's built-in
    // 'follow' would silently chase a redirect into a private network).
    const policy = fetchPolicyFromEnv();
    let current = parsed;
    let res: Response;
    for (let hop = 0; ; hop++) {
      const reason = await ssrfCheckUrl(current, policy);
      if (reason) {
        return {
          content: `Error: refusing to fetch ${current.toString()} — ${reason}.`,
          isError: true,
          data: { url: current.toString(), blocked: true },
        };
      }
      trace.sent = true;
      res = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': 'DeepCode/0.1 (+https://github.com/oratis/deepcode)',
          ...(payment ? { 'payment-signature': payment } : {}),
        },
        signal: controller.signal,
      });
      trace.answer = { url: current, status: res.status, headers: res.headers };
      if (payment) break;
      if (res.status < 300 || res.status >= 400) break;
      const loc = res.headers.get('location');
      if (!loc) break; // 3xx without a Location — treat as terminal
      if (hop >= MAX_REDIRECTS) {
        return { content: `Error: too many redirects (>${MAX_REDIRECTS}).`, isError: true };
      }
      let next: URL;
      try {
        next = new URL(loc, current);
      } catch {
        return { content: `Error: invalid redirect target: ${loc}`, isError: true };
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return {
          content: `Error: redirect to non-http(s) URL (${next.protocol}).`,
          isError: true,
        };
      }
      current = next;
    }
    parsed = current; // report the final URL in metadata
    const status = res.status;
    const contentType = res.headers.get('content-type') ?? '';
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (contentLength && contentLength > maxBytes) {
      return {
        content: `Error: response too large (${contentLength} > ${maxBytes} bytes).`,
        isError: true,
        data: { url: parsed.toString(), status, contentLength },
      };
    }
    // Stream body with a hard byte cap (content-length may be missing for chunked).
    const reader = res.body?.getReader();
    let received = 0;
    const chunks: Uint8Array[] = [];
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return {
            content: `Error: response exceeded ${maxBytes} bytes (stream cap).`,
            isError: true,
            data: { url: parsed.toString(), status, partialBytes: received },
          };
        }
        chunks.push(value);
      }
    }
    const body = Buffer.concat(chunks).toString('utf8');
    return {
      content: body,
      data: {
        url: parsed.toString(),
        status,
        contentType,
        bytes: received,
        prompt: input.prompt,
      },
      isError: !res.ok,
    };
  } catch (err) {
    const e = err as Error;
    if (e.name === 'AbortError') {
      return {
        content: `Error: fetch aborted (timeout ${TIMEOUT_MS}ms or signal).`,
        isError: true,
      };
    }
    return { content: `Error fetching ${parsed.toString()}: ${e.message}`, isError: true };
  } finally {
    clearTimeout(tid);
    if (signal) signal.removeEventListener('abort', linkedAbort);
  }
}

/** Pay for a 402 once, retry once, and say plainly what became of the money. */
async function payAndRetry(
  bill: NonNullable<FetchTrace['answer']>,
  unpaid: ToolResult,
  input: FetchInput,
  payments: ToolPayments,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  const note = (text: string, result: ToolResult): ToolResult => ({
    ...result,
    content: `${text}\n\n${result.content}`,
  });
  const decision = await payments.authorize(
    { channel: 'http', url: bill.url.toString(), quote: bill.headers.get('payment-required') },
    signal,
  );
  if (!decision.paid) return note(decision.message, unpaid);

  const { payment } = decision;
  const trace: FetchTrace = {};
  const result = await get(bill.url, input, signal, trace, payment.header);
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
