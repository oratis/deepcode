// The host for browsers, over real HTTP, with the client that the page uses.

import { request as httpRequest } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ProtocolClient,
  WebConnection,
  type ProtocolEvent,
  type ThreadSnapshot,
  type TurnSnapshot,
  type WebConnectionOptions,
} from '@deepcode/protocol';

import { AttentionQueue } from './attention.js';
import { AppServer, type TurnExecutionArgs, type TurnExecutionResult } from './server.js';
import { WebHost, type WebHostOptions } from './web-host.js';

const closing: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

async function serve(
  execute: (args: TurnExecutionArgs) => Promise<TurnExecutionResult> = async () => ({}),
  options: Partial<WebHostOptions> = {},
) {
  const server = new AppServer({
    executor: { steerable: true, execute },
    attention: AttentionQueue,
    onEvent: (event) => host.publish(event),
  });
  const host: WebHost = new WebHost({
    ...{ handle: (request) => server.handle(request), cwd: '/project', heartbeatMs: 20 },
    ...options,
  });
  const url = await host.listen();
  closing.push(async () => {
    await host.drain();
    await server.shutdown();
    await host.close();
  });
  return { host, server, url };
}

async function join(
  { url, host }: { url: string; host: WebHost },
  options: Partial<WebConnectionOptions> = {},
) {
  const connection = new WebConnection({ url, token: host.token, ...options });
  const client = new ProtocolClient(connection);
  const events: ProtocolEvent[] = [];
  client.subscribe((event) => events.push(event));
  const initialized = await client.connect();
  closing.push(() => client.close());
  return { client, connection, events, initialized };
}
type Joined = Awaited<ReturnType<typeof join>>;

const newThread = ({ client }: Joined) =>
  client.request<ThreadSnapshot>('thread/start', { cwd: '/project' });
const say = ({ client }: Joined, threadId: string, text = 'go') =>
  client.request<TurnSnapshot>('turn/start', { threadId, input: { text } });
const types = ({ events }: Joined) => events.map(({ type }) => type);

/** A raw call, as somebody else would make it. */
function call(
  url: string,
  path: string,
  { method = 'GET', headers = {}, body = '' } = {},
): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(new URL(path, url), { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk: Buffer) => (text += chunk.toString()));
      response.on('end', () =>
        resolve({ status: response.statusCode!, text, headers: response.headers }),
      );
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

/** Waits for the answer of a person. */
const asks = async ({ requestApproval, signal }: TurnExecutionArgs) => {
  const decision = await requestApproval('Bash', 'npm test');
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  return { items: [{ type: 'approval' as const, payload: { decision } }] };
};

describe('who gets in', () => {
  it('needs the token to become a client, and then the secret of that client', async () => {
    const { url, host } = await serve();
    const as = (secret: string) => ({ authorization: `Bearer ${secret}` });
    const post = { method: 'POST', headers: {} };
    for (const headers of [{}, as('x'), as(`${host.token}x`), { authorization: host.token }])
      expect(await call(url, 'api/clients', { ...post, headers })).toMatchObject({ status: 401 });
    const { text } = await call(url, 'api/clients', { ...post, headers: as(host.token) });
    const { client, secret } = JSON.parse(text) as { client: string; secret: string };

    const body = JSON.stringify({ id: 1, method: 'initialize', params: {} });
    const json = { 'content-type': 'application/json' };
    // Neither the token, nor the name of a client, nor the secret of nobody.
    for (const wrong of [
      host.token,
      client,
      `${client}.x`,
      `x.${secret.split('.')[1]}`,
      '__proto__.x',
    ])
      for (const [path, init] of [
        ['api/request', { method: 'POST', headers: { ...json, ...as(wrong) }, body }],
        ['api/events', { headers: as(wrong) }],
      ] as const)
        expect(await call(url, path, init)).toMatchObject({ status: 401 });
    const headers = { ...json, ...as(secret) };
    const right = await call(url, 'api/request', { method: 'POST', headers, body });
    expect(JSON.parse(right.text)).toMatchObject({ id: 1, result: { host: { client } } });
  });

  it('refuses other sites, and names that only lead here', async () => {
    const { url, host } = await serve();
    const { port } = new URL(url);
    const authorization = `Bearer ${host.token}`;
    const attempt = (headers: Record<string, string>) =>
      call(url, 'api/clients', { method: 'POST', headers: { authorization, ...headers } });
    expect(await attempt({ host: `evil.example:${port}` })).toMatchObject({ status: 421 });
    expect(await attempt({ host: '127.0.0.1' })).toMatchObject({ status: 421 });
    for (const origin of ['https://evil.example', 'null', `http://localhost:${port}`])
      expect(await attempt({ origin })).toMatchObject({ status: 403 });
    expect(await attempt({ origin: `http://127.0.0.1:${port}` })).toMatchObject({ status: 201 });
    const { headers } = await call(url, 'api/clients', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    });
    expect(Object.keys(headers).filter((name) => name.startsWith('access-control'))).toEqual([]);
    expect(headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('takes JSON of a sensible size only, and hands out no other files', async () => {
    const { url, host } = await serve(undefined, { page: '/etc' });
    let secret = '';
    await join({ url, host }, { onSecret: (value) => (secret = value) });
    const send = (type: string, body: string) =>
      call(url, 'api/request', {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': type },
        body,
      });
    expect(await send('text/plain', '{}')).toMatchObject({ status: 415 });
    expect(await send('application/json', 'x'.repeat(4 * 1024 * 1024 + 1))).toMatchObject({
      status: 413,
    });
    expect(JSON.parse((await send('application/json', '{"id":1,"method":"nope"}')).text)).toEqual({
      id: null,
      error: { code: 'parse_error', message: 'invalid protocol request' },
    });
    for (const path of ['hosts', '../hosts', '%2e%2e/hosts', 'passwd', 'api/nothing'])
      expect(await call(url, path)).toMatchObject({ status: 404 });
  });
});

describe('several windows', () => {
  it('all see a turn, and only the one that started it answers', async () => {
    const at = await serve(asks);
    const [first, second] = [await join(at), await join(at)];
    const { id } = await newThread(first);
    const turn = await say(first, id);
    await expect.poll(() => types(second)).toContain('approval.requested');
    const asked = second.events.find((event) => event.type === 'approval.requested')!;
    const { requestId } = asked as { requestId: string };
    const answer = { threadId: id, turnId: turn.id, requestId, decision: 'allow' };

    await expect(second.client.request('approval/respond', answer)).rejects.toThrow('not_owner');
    const other = { threadId: id, turnId: turn.id, messageId: 'm', text: 'x' };
    await expect(second.client.request('turn/steer', other)).rejects.toThrow('not_owner');
    await expect(say(second, id)).rejects.toThrow('not_owner');
    await expect(second.client.request('thread/delete', { threadId: id })).rejects.toThrow(
      'not_owner',
    );
    // It can look at everything, and work elsewhere.
    await second.client.request('thread/resume', { threadId: id });
    await say(second, (await newThread(second)).id);

    expect(await second.client.request('thread/claim', { threadId: id })).toEqual({
      claimed: true,
    });
    await expect
      .poll(() => first.events.at(-1))
      .toEqual({ type: 'thread.owner', threadId: id, client: second.connection.client });
    await expect(first.client.request('approval/respond', answer)).rejects.toThrow('not_owner');
    await second.client.request('approval/respond', answer);
    await expect.poll(() => types(first)).toContain('turn.completed');

    // Between turns a session is nobody's.
    expect(await first.client.request('thread/claim', { threadId: id })).toEqual({
      claimed: false,
    });
    await say(first, id);
  });

  it('lets any window stop a turn', async () => {
    const at = await serve(asks);
    const [first, second] = [await join(at), await join(at)];
    const { id } = await newThread(first);
    const turn = await say(first, id);
    expect(
      await second.client.request('turn/interrupt', { threadId: id, turnId: turn.id }),
    ).toEqual({ interrupted: true });
  });

  it('gives a session back when its turn could not start', async () => {
    const at = await serve();
    const [first, second] = [await join(at), await join(at)];
    const { id } = await newThread(first);
    await expect(
      first.client.request('turn/start', { threadId: id, input: 'not an object' }),
    ).rejects.toThrow('invalid_request');
    await say(second, id);
  });

  it('keeps the turn of a window that closed, and never answers for it', async () => {
    const at = await serve(asks, { graceMs: 30 });
    const [first, second] = [await join(at), await join(at)];
    const { id } = await newThread(first);
    const turn = await say(first, id);
    await first.client.close();
    await expect
      .poll(() => second.events.at(-1))
      .toEqual({ type: 'thread.owner', threadId: id, client: null });
    const { items } = await second.client.request<{ items: Array<{ requestId: string }> }>(
      'attention/list',
    );
    expect(items).toMatchObject([{ kind: 'approval', threadId: id }]);
    // Whoever answers takes the turn over.
    await second.client.request('approval/respond', {
      ...{ threadId: id, turnId: turn.id, requestId: items[0]!.requestId, decision: 'deny' },
    });
    await expect
      .poll(() => second.events)
      .toContainEqual({ type: 'thread.owner', threadId: id, client: second.connection.client });
  });
});

describe('a line that drops', () => {
  /** Breaks the event stream of one client, as a sleeping computer does. */
  function breakable() {
    const cut = { now: () => undefined as void, refuse: false };
    const over: typeof fetch = async (input, init) => {
      if (!String(input).includes('api/events')) return fetch(input, init);
      if (cut.refuse) throw new TypeError('offline');
      const line = new AbortController();
      cut.now = () => line.abort();
      return fetch(input, {
        ...init,
        signal: AbortSignal.any([init!.signal!, line.signal]),
      });
    };
    return { cut, over };
  }

  it('comes back with every event once, and is still the same window', async () => {
    let write!: TurnExecutionArgs['publishDelta'];
    let finish!: () => void;
    const at = await serve(async ({ publishDelta, signal }) => {
      write = publishDelta;
      await new Promise<void>((resolve) => {
        finish = resolve;
        signal.addEventListener('abort', () => resolve());
      });
      return {};
    });
    const { cut, over } = breakable();
    const online: boolean[] = [];
    const window = await join(at, { fetch: over, onOnline: (now) => online.push(now) });
    const { id } = await newThread(window);
    await say(window, id);
    await vi.waitFor(() => expect(write).toBeDefined());
    write('a', 'one ');
    await expect.poll(() => types(window)).toContain('item.delta');
    cut.refuse = true;
    cut.now();
    await expect.poll(() => online).toEqual([true, false]);
    write('a', 'two ');
    write('a', 'three');
    cut.refuse = false;
    await expect.poll(() => online).toEqual([true, false, true]);
    await expect
      .poll(() => window.events.flatMap((event) => ('delta' in event ? event.delta : [])))
      .toEqual(['one ', 'two ', 'three']);
    finish();
    await expect.poll(() => types(window).at(-1)).toBe('attention.changed');
    expect(types(window).filter((type) => type === 'turn.started')).toHaveLength(1);
    await say(window, id);
  });

  it('shows somebody new what the running turns did, and nothing older', async () => {
    let finish: () => void = () => undefined;
    const at = await serve(async ({ publishDelta, input }) => {
      publishDelta('a', String(input.text));
      await new Promise<void>((resolve) => (finish = resolve));
      return {};
    });
    const first = await join(at);
    const over = await newThread(first);
    await say(first, over.id, 'over');
    await expect.poll(() => types(first)).toContain('item.delta');
    finish();
    await expect.poll(() => types(first)).toContain('turn.completed');
    const { id } = await newThread(first);
    await say(first, id, 'running');
    await expect.poll(() => types(first).filter((type) => type === 'item.delta')).toHaveLength(2);

    const second = await join(at);
    expect(second.initialized.host).toEqual({
      client: second.connection.client,
      cwd: '/project',
      owners: { [id]: first.connection.client },
    });
    await expect
      .poll(() => types(second))
      .toEqual(['turn.started', 'item.completed', 'item.delta']);
    expect(second.events.at(-1)).toMatchObject({ threadId: id, delta: 'running' });
    finish();
  });

  it('says so when events are gone, and goes on with the running turns', async () => {
    let write!: TurnExecutionArgs['publishDelta'];
    const at = await serve(async ({ publishDelta, signal }) => {
      write = publishDelta;
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      return {};
    });
    const { cut, over } = breakable();
    const onGap = vi.fn();
    const window = await join(at, { fetch: over, onGap });
    const { id } = await newThread(window);
    await say(window, id);
    await vi.waitFor(() => expect(write).toBeDefined());
    cut.refuse = true;
    cut.now();
    for (let index = 0; index < 20_100; index++) write('a', `${index}`);
    window.events.length = 0;
    cut.refuse = false;
    await expect
      .poll(() => window.events.at(-1), { timeout: 5_000 })
      .toMatchObject({
        delta: '20099',
      });
    expect(onGap).toHaveBeenCalledTimes(1);
    expect(window.events).toHaveLength(20_000);
  });

  it('ends for good when the host has never heard of it', async () => {
    const at = await serve();
    await expect(join(at, { token: 'x' })).rejects.toThrow('does not accept this address');
  });
});

describe('a window that does not read', () => {
  it('holds up nobody else, and does not keep the host from closing', async () => {
    let write!: TurnExecutionArgs['publishDelta'];
    const at = await serve(async ({ publishDelta, signal }) => {
      write = publishDelta;
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      return {};
    });
    let secret = '';
    const window = await join(at, { onSecret: (value) => (secret = value) });
    const stuck = httpRequest(new URL('api/events', at.url), {
      headers: { authorization: `Bearer ${secret}` },
    });
    stuck.on('response', (response) => response.pause());
    stuck.on('error', () => undefined);
    stuck.end();
    await say(window, (await newThread(window)).id);
    await vi.waitFor(() => expect(write).toBeDefined());
    // More than the host keeps.
    for (let index = 0; index < 400; index++) {
      write('a', 'x'.repeat(50_000));
      await new Promise(setImmediate);
    }
    const read = () => types(window).filter((type) => type === 'item.delta').length;
    await expect.poll(read, { timeout: 5_000 }).toBe(400);
    const started = Date.now();
    await at.host.close();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
