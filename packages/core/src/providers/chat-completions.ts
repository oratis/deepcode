// The one request DeepCode sends to an OpenAI-compatible endpoint: a streamed
// chat completion.
//
// The SDK's `OpenAI` class pulls every API it knows into the bundle, about
// 150 KB, and the editor's app-server has a fixed size budget. Only the SDK's
// stream decoder and error classes are used here, from the paths the package
// exports. The request loop is our own and behaves like the SDK's, except that
// cancelling also ends the pause before a repeat: chat-completions.test.ts runs
// both and compares them.

import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from 'openai/core/error';
import { Stream } from 'openai/core/streaming';
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
import { VERSION } from 'openai/version';

export interface ChatEndpoint {
  apiKey: string;
  baseURL: string;
  /** Sees every request, repeats included. */
  fetch?: typeof globalThis.fetch;
  /** Milliseconds until the response headers; ten minutes by default. */
  timeout?: number;
}

const MAX_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** A server that asks for a longer pause than this gets the usual one. */
const MAX_PAUSE_MS = 60_000;

/** Resolves once the answer begins. Nothing is repeated after that. */
export async function streamChatCompletion(
  endpoint: ChatEndpoint,
  body: ChatCompletionCreateParamsStreaming,
  signal?: AbortSignal,
): Promise<Stream<ChatCompletionChunk>> {
  const { apiKey, baseURL, fetch = globalThis.fetch, timeout = DEFAULT_TIMEOUT_MS } = endpoint;
  const url = new URL(`${baseURL.replace(/\/$/, '')}/chat/completions`).toString();
  const payload = JSON.stringify(body);

  for (let retries = 0; ; retries++) {
    const headers = requestHeaders(apiKey, retries);
    if (signal?.aborted) throw userAbort(signal);

    // The stream aborts this controller when its reader leaves early, and looks
    // at its signal to tell a cancelled answer from a broken one.
    const controller = new AbortController();
    if (signal) {
      const either = AbortSignal.any([controller.signal, signal]);
      Object.defineProperty(controller, 'signal', { value: either });
    }
    const timer = setTimeout(() => controller.abort(), timeout);
    let response: Response | undefined;
    let failure: unknown;
    try {
      response = await fetch(url, {
        signal: controller.signal,
        method: 'POST',
        headers,
        body: payload,
      });
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
    }

    if (response?.ok) return Stream.fromSSEResponse(response, controller);
    if (!response && signal?.aborted) throw userAbort(signal);
    if (retries === MAX_RETRIES || (response && !shouldRetry(response)))
      throw response ? await statusError(response) : connectionError(failure);
    // A connection that has just broken cannot be cancelled, and is repeated all the same.
    await response?.body?.cancel().catch(() => undefined);
    await sleep(pauseBefore(retries, response?.headers), signal);
  }
}

function requestHeaders(apiKey: string, retries: number): Headers {
  // `Headers` refuses these too, in an error that repeats the whole key. It trims
  // the ends itself, so a key file that ends in a newline works.
  if (/[\0\r\n]/.test(apiKey.trim()))
    throw new Error(
      'The API key contains a line break or a NUL character. Check where it comes from.',
    );
  const { arch, env, platform, version } = process;
  const os = { darwin: 'MacOS', linux: 'Linux', win32: 'Windows' }[platform as string];
  const headers = new Headers({
    accept: 'application/json',
    'user-agent': `OpenAI/JS ${VERSION}`,
    'x-stainless-retry-count': String(retries),
    'x-stainless-lang': 'js',
    'x-stainless-package-version': VERSION,
    'x-stainless-os': os ?? `Other:${platform}`,
    'x-stainless-arch': /^(arm|arm64|x64)$/.test(arch) ? arch : `other:${arch}`,
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': version,
    authorization: `Bearer ${apiKey}`,
  });
  // The SDK reads these from the environment, whatever the endpoint is.
  const organization = env.OPENAI_ORG_ID?.trim();
  if (organization) headers.set('openai-organization', organization);
  const project = env.OPENAI_PROJECT_ID?.trim();
  if (project) headers.set('openai-project', project);
  for (const line of env.OPENAI_CUSTOM_HEADERS?.trim().split('\n') ?? []) {
    const colon = line.indexOf(':');
    if (colon >= 0) headers.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  headers.set('content-type', 'application/json');
  return headers;
}

/** 402 is left out on purpose: payments/model.ts relies on it to never pay twice. */
function shouldRetry({ headers, status }: Response): boolean {
  const advice = headers.get('x-should-retry');
  if (advice === 'true' || advice === 'false') return advice === 'true';
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** As long as the server asks, or about 0.5 s and then 1 s. */
function pauseBefore(retries: number, headers?: Headers): number {
  const after = headers?.get('retry-after') ?? '';
  const asked = [
    parseFloat(headers?.get('retry-after-ms') ?? ''),
    parseFloat(after) * 1000,
    Date.parse(after) - Date.now(),
  ].find((ms) => !Number.isNaN(ms));
  if (asked !== undefined && asked >= 0 && asked <= MAX_PAUSE_MS) return asked;
  return 500 * 2 ** retries * (1 - Math.random() * 0.25);
}

/** Also ends when the request is cancelled; the caller looks at the signal. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
    if (signal?.aborted) done();
  });
}

function userAbort(signal: AbortSignal): Error {
  return Object.assign(new APIUserAbortError(), { cause: signal.reason as unknown });
}

function connectionError(thrown: unknown): Error {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const cause = error.cause as { code?: string } | undefined;
  if (error.name !== 'AbortError' && !/timed? ?out/i.test(`${error}${cause ?? ''}`))
    return new APIConnectionError({ message: undefined, cause: error });
  const message =
    cause?.code === 'UND_ERR_HEADERS_TIMEOUT'
      ? 'Request timed out. Node.js fetch timed out waiting for response headers; ' +
        'configure a matching undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK timeout.'
      : undefined;
  return Object.assign(new APIConnectionTimeoutError({ message }), { cause: error });
}

async function statusError(response: Response): Promise<Error> {
  const text = await response.text().catch((error: Error) => error.message);
  let body: { error?: unknown } | undefined;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the text is the message.
  }
  const wrapped = body && typeof body === 'object' && body.error == null ? { error: body } : body;
  return APIError.generate(response.status, wrapped, body ? undefined : text, response.headers);
}
