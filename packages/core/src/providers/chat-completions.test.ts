// Our request loop next to the one in the `openai` package: the same requests,
// the same delays, the same chunks and the same errors. An SDK upgrade that
// changes any of them fails here, and then someone decides whether to follow.

import OpenAI from 'openai';
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { streamChatCompletion } from './chat-completions.js';

type Step = (init: RequestInit) => Response | Promise<Response>;
interface Scenario {
  /** What fetch does each time; the last one repeats. */
  steps: Step[];
  timeout?: number;
  baseURL?: string;
  /** Cancels the request after so many milliseconds. */
  abortAfter?: number;
  /** Stops reading after the first chunk. */
  leave?: boolean;
}

const body: ChatCompletionCreateParamsStreaming = {
  model: 'deepseek-chat',
  messages: [{ role: 'user', content: 'héllo' }],
  stream: true,
};
const clients = {
  sdk: (options, signal) => new OpenAI(options).chat.completions.create(body, { signal }),
  ours: (options, signal) => streamChatCompletion(options, body, signal),
} satisfies Record<
  string,
  (options: Parameters<typeof streamChatCompletion>[0], signal?: AbortSignal) => unknown
>;

const NOW = 1_800_000_000_000;
/** Bodies that were thrown away, so that their connections are free again. */
let discarded = 0;
// Once for the file: the SDK keeps the first console.error that it sees.
beforeAll(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.4);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => void vi.restoreAllMocks());
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Everything about a run that someone outside could notice. */
async function observe(client: keyof typeof clients, scenario: Scenario) {
  const { steps, timeout, baseURL = 'https://api.example.com/v1', abortAfter, leave } = scenario;
  vi.setSystemTime(NOW);
  discarded = 0;
  const requests: unknown[] = [];
  const signals: AbortSignal[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { headers, signal, ...rest } = init!;
    signals.push(signal!);
    requests.push({ at: Date.now() - NOW, url, headers: [...(headers as Headers)], ...rest });
    return steps[Math.min(requests.length, steps.length) - 1]!(init!);
  };
  const caller = new AbortController();
  if (abortAfter === 0) caller.abort('why');
  else if (abortAfter) setTimeout(() => caller.abort('why'), abortAfter);

  const chunks: unknown[] = [];
  const outcome = (async () => {
    const stream = await clients[client](
      { apiKey: 'sk-test', baseURL, fetch, timeout },
      caller.signal,
    );
    for await (const chunk of stream) {
      chunks.push(chunk);
      if (leave) break;
    }
    return 'done';
  })().catch(describeError);
  await vi.runAllTimersAsync();
  return {
    requests,
    chunks,
    outcome: await outcome,
    aborted: signals.map((signal) => signal.aborted),
    took: Date.now() - NOW,
    discarded,
    warned: vi.mocked(console.error).mock.calls.splice(0),
  };
}
function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { name, message, cause } = error;
  const {
    status,
    code,
    param,
    type,
    requestID,
    error: detail,
  } = error as InstanceType<typeof OpenAI.APIError>;
  return {
    class: error.constructor.name,
    ...{ name, message, status, code, param, type, requestID, detail },
    cause: describeError(cause),
  };
}

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const answer =
  (text: string, init?: ResponseInit): Step =>
  () =>
    new Response(text, init);
const ok = answer(`${chunk('a')}${chunk('b')}data: [DONE]\n\n`);
const status = (code: number, text = '', headers: Record<string, string> = {}) =>
  answer(text, { status: code, headers });
const reject =
  (error: unknown): Step =>
  () =>
    Promise.reject(error);
const silent: Step = ({ signal }) =>
  new Promise((_resolve, fail) => signal!.addEventListener('abort', () => fail(signal!.reason)));
/** Sends one chunk and then nothing, until it is cancelled. */
const stuck: Step = ({ signal }) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(chunk('a')));
        signal!.addEventListener('abort', () => controller.error(signal!.reason));
      },
    }),
  );
/** A failure whose body has not been read. */
const unread: Step = () =>
  new Response(new ReadableStream({ cancel: () => void discarded++ }), { status: 500 });
const failed = (cause: Error & { code?: string }) => new TypeError('fetch failed', { cause });
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

const scenarios: Record<string, Scenario> = {
  'an answer': { steps: [ok] },
  'a base URL with a slash': { steps: [ok], baseURL: 'http://localhost:1/v1/' },
  'CRLF, comments and named events': {
    steps: [answer(`: ping\r\n\r\nevent: x\r\n${chunk('a').replaceAll('\n', '\r\n')}`)],
  },
  'an answer without an end': { steps: [answer(chunk('a').trimEnd())] },
  'an answer that is not a stream': { steps: [answer('{"choices":[]}')] },
  'an empty answer': { steps: [answer('')] },
  'an answer without a body': { steps: [() => new Response(null, { status: 204 })] },
  'broken JSON in the stream': { steps: [answer(`${chunk('a')}data: {"choi\n\n`)] },
  'an error in the stream': {
    steps: [answer('data: {"error":{"message":"overloaded","code":"busy","type":"t"}}\n\n')],
  },
  'a reader that leaves early': { steps: [stuck], leave: true },
  'failures and then an answer': { steps: [status(500), reject(failed(new Error('x'))), ok] },
  'failures with a body that nobody reads': { steps: [unread, unread, ok] },
  'retry-after in seconds': { steps: [status(429, '', { 'retry-after': '3' }), ok] },
  'retry-after as a date': {
    steps: [status(429, '', { 'retry-after': new Date(NOW + 4_000).toUTCString() }), ok],
  },
  'retry-after in milliseconds': {
    steps: [status(429, '', { 'retry-after-ms': '40', 'retry-after': '3' }), ok],
  },
  'an unreadable retry-after-ms': {
    steps: [status(429, '', { 'retry-after-ms': 'soon', 'retry-after': '3' }), ok],
  },
  'an unreadable retry-after': { steps: [status(429, '', { 'retry-after': 'soon' }), ok] },
  'a negative retry-after': { steps: [status(429, '', { 'retry-after': '-1' }), ok] },
  'a retry-after of a minute': { steps: [status(429, '', { 'retry-after': '60' }), ok] },
  'a longer retry-after': { steps: [status(429, '', { 'retry-after': '60.1' }), ok] },
  'a refusal that may be repeated': { steps: [status(402, '', { 'x-should-retry': 'true' }), ok] },
  'a failure that may not': { steps: [status(503, 'x', { 'x-should-retry': 'false' }), ok] },
  'an error with details': {
    steps: [
      status(400, '{"error":{"message":"bad","code":"c","param":"p","type":"t"}}', {
        'x-request-id': 'req-1',
      }),
    ],
  },
  'an error message that is an object': { steps: [status(400, '{"error":{"message":{"a":1}}}')] },
  'an error that is a string': { steps: [status(400, '{"error":"bad"}')] },
  'an error without a wrapper': { steps: [status(400, '{"message":"bad"}')] },
  'an error that is null': { steps: [status(400, '{"error":null,"message":"bad"}')] },
  'an error body that is a JSON string': { steps: [status(400, '"bad"')] },
  'an error body that is JSON null': { steps: [status(400, 'null')] },
  'an error body that is an array': { steps: [status(400, '[1]')] },
  'an error body that breaks off': {
    steps: [
      () => {
        const broken = new ReadableStream({ start: (c) => c.error(new Error('cut')) });
        return new Response(broken, { status: 400 });
      },
    ],
  },
  'no connection': { steps: [reject(failed(coded('refused', 'ECONNREFUSED')))] },
  'a connection that times out': {
    steps: [reject(failed(coded('Connect Timeout Error', 'UND_ERR_CONNECT_TIMEOUT')))],
  },
  'headers that time out in Node': {
    steps: [reject(failed(coded('Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT')))],
  },
  'a fetch that throws no error': { steps: [reject('nope')] },
  'no answer in ten minutes': { steps: [silent] },
  'no answer in a given time': { steps: [silent, ok], timeout: 1_000 },
  'cancelled before': { steps: [ok], abortAfter: 0 },
  'cancelled while waiting': { steps: [silent], abortAfter: 50 },
  'cancelled during the answer': { steps: [stuck], abortAfter: 50 },
};
for (const code of [401, 402, 403, 404, 408, 409, 418, 422, 429, 500, 503])
  scenarios[`status ${code}`] = { steps: [status(code, '{"error":{"message":"no"}}')] };

it.each(Object.entries(scenarios))('behaves like the SDK with %s', async (_name, scenario) => {
  const sdk = await observe('sdk', scenario);
  expect(await observe('ours', scenario)).toEqual(sdk);
});

// The one intended difference. When the SDK learns this too, the first line fails.
it('ends a pause as soon as it is cancelled, which the SDK does not', async () => {
  const scenario = { steps: [status(500, '', { 'retry-after': '60' })], abortAfter: 50 };
  const sdk = await observe('sdk', scenario);
  expect(sdk.took).toBe(60_000);
  expect(await observe('ours', scenario)).toEqual({ ...sdk, took: 50 });
});

it('sends the headers that the SDK takes from the environment', async () => {
  vi.stubEnv('OPENAI_ORG_ID', ' org-1 ');
  vi.stubEnv('OPENAI_PROJECT_ID', 'proj-1');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Team: a:b\nnonsense\nauthorization: Custom\naccept:');
  const sdk = await observe('sdk', { steps: [ok] });
  expect(sdk.requests).toMatchObject([
    {
      headers: expect.arrayContaining([
        ['openai-organization', 'org-1'],
        ['x-team', 'a:b'],
      ]),
    },
  ]);
  expect(await observe('ours', { steps: [ok] })).toEqual(sdk);
});
