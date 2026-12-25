// What the provider does on the wire: streaming, retries, cancellation,
// timeouts and the text of its errors. A loopback server plays the endpoint.

import { getEventListeners } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepSeekProvider, type DeepSeekProviderOpts } from './deepseek.js';
import type { ProviderRunOpts } from './types.js';

type Handler = (res: ServerResponse, attempt: number, req: IncomingMessage) => void;

let server: Server;
let origin: string;
let bodies: string[];
let heads: IncomingMessage[];
let handler: Handler;

beforeEach(async () => {
  bodies = [];
  heads = [];
  handler = say('hello');
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      heads.push(req);
      bodies.push(body);
      handler(res, bodies.length, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const SSE = { 'content-type': 'text/event-stream' };
/** Answers at once, so that a test does not sit through the default backoff. */
const SOON = { 'retry-after-ms': '1' };
const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const text = (content: string) => event({ choices: [{ index: 0, delta: { content } }] });
const end = (finish_reason = 'stop') =>
  event({ choices: [{ index: 0, delta: {}, finish_reason }] });

function say(content: string): Handler {
  return (res) => void res.writeHead(200, SSE).end(`${text(content)}${end()}data: [DONE]\n\n`);
}
const fail =
  (status: number, body = '', headers: Record<string, string> = SOON): Handler =>
  (res) =>
    void res.writeHead(status, headers).end(body);
const failOnce =
  (...args: Parameters<typeof fail>): Handler =>
  (res, attempt, req) =>
    (attempt === 1 ? fail(...args) : say('hello'))(res, attempt, req);

function run(more: Partial<ProviderRunOpts> = {}, opts: Partial<DeepSeekProviderOpts> = {}) {
  return new DeepSeekProvider({ apiKey: 'sk-test', baseURL: `${origin}/v1`, ...opts }).runTurn({
    model: 'deepseek-chat',
    systemPrompt: 'be brief',
    tools: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...more,
  });
}
const HELLO = { stopReason: 'end_turn', content: [{ type: 'text', text: 'hello' }] };
/** The error of a run that has to fail. */
const failure = (result: Promise<unknown>) =>
  result.then(
    () => expect.unreachable('the request succeeded'),
    (error: Error) => error,
  );

describe('the request', () => {
  it('is one authenticated POST that asks for a stream', async () => {
    const tool = { name: 'Read', description: 'reads', inputSchema: { type: 'object' as const } };
    expect(await run({ tools: [tool], maxTokens: 100 })).toMatchObject(HELLO);
    expect(heads).toHaveLength(1);
    expect(heads[0]).toMatchObject({ method: 'POST', url: '/v1/chat/completions' });
    expect(heads[0]!.headers).toMatchObject({
      authorization: 'Bearer sk-test',
      'content-type': 'application/json',
    });
    expect(JSON.parse(bodies[0]!)).toEqual({
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'Read', description: 'reads', parameters: { type: 'object' } },
        },
      ],
      max_tokens: 100,
      temperature: 0.4,
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('accepts a base URL that ends in a slash', async () => {
    await run({}, { baseURL: `${origin}/v1/` });
    expect(heads[0]!.url).toBe('/v1/chat/completions');
  });
});

describe('the stream', () => {
  it('survives any split into chunks, CRLF and keep-alive comments', async () => {
    const answer = Buffer.from(
      `: keep-alive\r\n\r\n${text('héllo ').replaceAll('\n', '\r\n')}: keep-alive\n\n${text('🌍')}${end()}data: [DONE]\n\n`,
    );
    handler = async (res) => {
      res.writeHead(200, SSE);
      for (const byte of answer) {
        res.write(Buffer.of(byte));
        await new Promise(setImmediate);
      }
      res.end();
    };
    const deltas: string[] = [];
    const result = await run({ handlers: { onTextDelta: (delta) => deltas.push(delta) } });
    expect(deltas).toEqual(['héllo ', '🌍']);
    expect(result).toMatchObject({ stopReason: 'end_turn' });
  });

  it('hands over each delta when it arrives', async () => {
    let more!: () => void;
    handler = (res) => {
      res.writeHead(200, SSE).write(text('first'));
      more = () => res.end(`${text('second')}${end()}`);
    };
    const deltas: string[] = [];
    await run({
      handlers: {
        onTextDelta: (delta) => {
          if (deltas.push(delta) === 1) more();
        },
      },
    });
    expect(deltas).toEqual(['first', 'second']);
  });

  it('assembles parallel tool calls whose arguments arrive in pieces', async () => {
    const piece = (index: number, args: string, start: object = {}) =>
      event({
        choices: [{ delta: { tool_calls: [{ index, ...start, function: { arguments: args } }] } }],
      });
    const start = (index: number, id: string, name: string) =>
      event({
        choices: [{ delta: { tool_calls: [{ index, id, function: { name, arguments: '' } }] } }],
      });
    handler = (res) =>
      void res
        .writeHead(200, SSE)
        .end(
          start(0, 'a', 'Read') +
            piece(0, '{"path":') +
            start(1, 'b', 'Grep') +
            piece(1, '{"q":"x"}') +
            piece(0, '"a.ts"}') +
            end('tool_calls') +
            'data: [DONE]\n\n',
        );
    expect(await run()).toMatchObject({
      stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'a', name: 'Read', input: { path: 'a.ts' } },
        { type: 'tool_use', id: 'b', name: 'Grep', input: { q: 'x' } },
      ],
    });
  });

  it('is not repeated when it fails after it has started', async () => {
    handler = (res) => {
      res.writeHead(200, SSE).write(text('hel'));
      setTimeout(() => res.destroy(), 20);
    };
    expect((await failure(run())).message).toBe('terminated');
    expect(bodies).toHaveLength(1);
  });

  it('reports an error that the endpoint sends inside it', async () => {
    handler = (res) =>
      void res.writeHead(200, SSE).end(text('hel') + event({ error: { message: 'overloaded' } }));
    expect((await failure(run())).message).toBe('overloaded');
    expect(bodies).toHaveLength(1);
  });
});

describe('a request that fails', () => {
  it.each([408, 409, 429, 500, 502, 503])('with %i is repeated unchanged', async (status) => {
    handler = failOnce(status);
    expect(await run()).toMatchObject(HELLO);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(heads[1]!.headers.authorization).toBe('Bearer sk-test');
  });

  it.each([400, 401, 402, 403, 404, 422])('with %i is not repeated', async (status) => {
    handler = fail(status, '{"error":{"message":"no"}}');
    expect((await failure(run())).message).toBe(`${status} no`);
    expect(bodies).toHaveLength(1);
  });

  it('is repeated or not as the endpoint says', async () => {
    handler = failOnce(400, '', { ...SOON, 'x-should-retry': 'true' });
    expect(await run()).toMatchObject(HELLO);
    bodies = [];
    handler = failOnce(500, '', { ...SOON, 'x-should-retry': 'false' });
    await failure(run());
    expect(bodies).toHaveLength(1);
  });

  it('is repeated when the connection breaks', async () => {
    handler = (res, attempt, req) =>
      attempt === 1 ? void res.destroy() : say('hello')(res, attempt, req);
    expect(await run()).toMatchObject(HELLO);
  });

  it('gives up after two repeats, and the injected fetch sees all of them', async () => {
    handler = fail(503, '{"error":{"message":"busy"}}');
    const fetch = vi.fn(globalThis.fetch);
    expect((await failure(run({}, { fetch }))).message).toBe('503 busy');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([url, init]) => [url, init!.method, init!.body])).toEqual(
      bodies.map((body) => [`${origin}/v1/chat/completions`, 'POST', body]),
    );
  });

  it.each([
    [
      'the message of the endpoint',
      402,
      '{"error":{"message":"Insufficient Balance"}}',
      /^402 Insufficient Balance$/,
    ],
    ['a message without a wrapper', 400, '{"message":"bad model"}', /^400 bad model$/],
    ['JSON without a message', 400, '{"detail":"x"}', /^400 \{"detail":"x"\}$/],
    ['a body that is not JSON', 404, '<h1>nope</h1>', /^404 <h1>nope<\/h1>$/],
    ['an empty body', 401, '', /^401 status code \(no body\)$/],
  ])('says so with %s', async (_name, status, body, message) => {
    handler = fail(status, body);
    const error = await failure(run());
    expect(error.message).toMatch(message);
    expect(error).toMatchObject({ status });
  });
});

describe('without an answer', () => {
  /** Runs all timers, so that backoff and timeouts take no time. */
  const settle = async (result: Promise<unknown>) => {
    const settled = failure(result);
    await vi.runAllTimersAsync();
    return settled;
  };
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => void vi.useRealTimers());

  /** Rejects as fetch does once its signal is aborted, and never answers. */
  const silent = () =>
    vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const { signal } = init!;
          signal!.addEventListener('abort', () => reject(signal!.reason));
        }),
    );

  it('says that the connection failed', async () => {
    const cause = new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') });
    const fetch = vi.fn(async () => Promise.reject(cause));
    const error = await settle(run({}, { fetch }));
    expect(error.message).toBe('Connection error.');
    expect(error.cause).toBe(cause);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('times out after the given time, on each of three attempts', async () => {
    const fetch = silent();
    const started = Date.now();
    const error = await settle(run({}, { fetch, timeout: 5_000 }));
    expect(error.message).toBe('Request timed out.');
    expect(fetch).toHaveBeenCalledTimes(3);
    // Three timeouts, and a backoff of about 0.5 s and 1 s.
    expect(Date.now() - started).toBeGreaterThanOrEqual(15_000 + 1_125);
    expect(Date.now() - started).toBeLessThanOrEqual(15_000 + 1_500);
  });

  it('waits ten minutes by default', async () => {
    const fetch = silent();
    const settled = failure(run({}, { fetch }));
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    await vi.runAllTimersAsync();
    await settled;
  });

  it('does not limit the time an answer may take once it has begun', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => void (stream = controller),
    });
    const result = run({}, { fetch: async () => new Response(body), timeout: 1_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    stream.enqueue(Buffer.from(text('hello') + end()));
    stream.close();
    expect(await result).toMatchObject(HELLO);
  });

  it.each([
    ['retry-after', '7', 7_000],
    ['retry-after', () => new Date(Date.now() + 9_000).toUTCString(), 9_000],
    ['retry-after-ms', '250', 250],
  ])('waits as long as %s: %s asks', async (name, value, expected) => {
    vi.setSystemTime(1_800_000_000_000);
    const headers = { [name]: typeof value === 'string' ? value : value() };
    let answered = 0;
    const fetch = vi.fn(async () =>
      answered++ ? new Response(text('hello') + end()) : new Response('', { status: 429, headers }),
    );
    const result = run({}, { fetch });
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject(HELLO);
  });

  it('ignores a request to wait for more than a minute', async () => {
    const headers = { 'retry-after': '61' };
    const fetch = vi.fn(async () => new Response('', { status: 429, headers }));
    const started = Date.now();
    await settle(run({}, { fetch }));
    expect(Date.now() - started).toBeLessThanOrEqual(1_500);
  });

  it('sends nothing when it was cancelled before', async () => {
    const fetch = silent();
    const error = await settle(run({ signal: AbortSignal.abort() }, { fetch }));
    expect(error.message).toBe('Request was aborted.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops when it is cancelled while waiting for an answer', async () => {
    const fetch = silent();
    const controller = new AbortController();
    const settled = failure(run({ signal: controller.signal }, { fetch }));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    expect((await settled).message).toBe('Request was aborted.');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, () => Promise<Response>]>([
    ['a failure', async () => new Response('', { status: 500, headers: { 'retry-after': '60' } })],
    ['a broken connection', async () => Promise.reject(new TypeError('fetch failed'))],
  ])('ends the pause after %s at once when it is cancelled', async (_name, answer) => {
    const fetch = vi.fn(answer);
    const controller = new AbortController();
    const settled = failure(run({ signal: controller.signal }, { fetch }));
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    // No timer runs from here on.
    expect((await settled).message).toBe('Request was aborted.');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not begin a pause when it is cancelled just before', async () => {
    const controller = new AbortController();
    const body = new ReadableStream({ cancel: () => controller.abort() });
    const fetch = vi.fn(async () => new Response(body, { status: 500 }));
    const error = await failure(run({ signal: controller.signal }, { fetch }));
    expect(error.message).toBe('Request was aborted.');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves nothing behind on the signal after a pause', async () => {
    const { signal } = new AbortController();
    let answered = 0;
    const fetch = async () =>
      answered++ ? new Response(text('hello') + end()) : new Response('', { status: 500 });
    const result = run({ signal }, { fetch });
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject(HELLO);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });
});

it('closes the connection when the turn is cancelled during the answer', async () => {
  let closed!: Promise<unknown>;
  handler = (res) => {
    closed = new Promise((resolve) => res.on('close', resolve));
    res.writeHead(200, SSE).write(text('hel'));
  };
  const controller = new AbortController();
  const deltas: string[] = [];
  const result = await run({
    signal: controller.signal,
    handlers: {
      onTextDelta: (delta) => {
        deltas.push(delta);
        controller.abort();
      },
    },
  });
  expect(deltas).toEqual(['hel']);
  // The agent loop looks at the signal; an unfinished answer is never a success.
  expect(result.stopReason).toBe('error');
  await closed;
  expect(bodies).toHaveLength(1);
});

it.each(['sk-secret\nsecond line', 'sk-\rsecret', 'sk-\0secret'])(
  'does not repeat a key that cannot be sent (%j)',
  async (apiKey) => {
    const error = await failure(run({}, { apiKey }));
    expect(error.message).toContain('The API key contains a line break');
    expect(`${error.stack}${String(error.cause)}`).not.toContain('secret');
    expect(heads).toEqual([]);
  },
);

it.each(['sk-test\r\n', '\nsk-test', 'sk-test\n\u00a0'])('trims the key %j', async (apiKey) => {
  expect(await run({}, { apiKey })).toMatchObject(HELLO);
  expect(heads[0]!.headers.authorization).toBe('Bearer sk-test');
});

it('is repeated even when the broken answer cannot be cancelled', async () => {
  let calls = 0;
  const flaky: typeof fetch = async (...args) => {
    if (++calls > 1) return fetch(...args);
    const body = new ReadableStream({ cancel: () => Promise.reject(new TypeError('terminated')) });
    return new Response(body, { status: 500, headers: SOON });
  };
  expect(await run({}, { fetch: flaky })).toMatchObject(HELLO);
});

it('refuses to hold a key in a browser or webview', () => {
  vi.stubGlobal('window', { document: {} });
  vi.stubGlobal('document', {});
  expect(() => new DeepSeekProvider({ apiKey: 'sk-test' })).toThrow(/browser/);
});
