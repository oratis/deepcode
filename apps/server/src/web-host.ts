import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import {
  decodeProtocolRequest,
  type InitializeResult,
  type ProtocolEvent,
  type ProtocolRequest,
  type ProtocolResponse,
} from '@deepcode/protocol';

import { EventLog } from './event-log.js';
import { RequestOrder } from './request-order.js';
import { requiredId } from './request-params.js';
import { NotOwnerError, TurnOwners } from './turn-owners.js';

export interface WebHostOptions {
  handle: (request: ProtocolRequest) => Promise<ProtocolResponse>;
  /** The folder with the page. Without it only programs can use the host. */
  page?: string;
  /** The folder that new sessions start in unless a client names another. */
  cwd: string;
  /** Default: one that is free. */
  port?: number;
  /** How long a client may be away before its turns wait for whoever answers. */
  graceMs?: number;
  heartbeatMs?: number;
}

interface Client {
  id: string;
  secret: Buffer;
  streams: Set<ServerResponse>;
  seen: number;
  leaving?: ReturnType<typeof setTimeout>;
}

const HOST = '127.0.0.1';
const MAX_BODY = 4 * 1024 * 1024;
const MAX_CLIENTS = 32;
const PAGE: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/main.js': ['main.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The app-server for browsers on this computer.
 *
 * A web page of somebody else can reach a local port too. So every call needs
 * the secret of a client in a header, which another origin can neither read nor
 * send, and the name in `Host` has to be this computer's, which a rebound DNS
 * name is not. Nothing is allowed across origins.
 */
export class WebHost {
  /** Opens the host. Whoever has it acts as the user. */
  readonly token = randomBytes(32).toString('base64url');
  private readonly clients = new Map<string, Client>();
  private readonly log = new EventLog();
  private readonly order = new RequestOrder();
  private readonly owners = new TurnOwners((threadId, client) =>
    this.log.append({ type: 'thread.owner', threadId, client }),
  );
  private closing = false;
  private readonly server = createServer((request, response) => {
    this.answer(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (response.headersSent) response.destroy();
      else json(response, status, { error: status === 500 ? 'Internal error' : reason(error) });
      // What is left of a refused body is of no interest.
      request.resume();
    });
  });

  constructor(private readonly options: WebHostOptions) {}

  /** Resolves to the address that opens the page. */
  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port ?? 0, HOST, resolve);
    });
    return this.address;
  }

  get address(): string {
    return `http://${HOST}:${(this.server.address() as AddressInfo).port}/`;
  }

  /** Every event of the app-server goes in here. */
  publish(event: ProtocolEvent): void {
    this.log.append(event);
    this.owners.observe(event);
  }

  /** From now on nothing new starts. Resolves when what had been asked for is done. */
  async drain(): Promise<void> {
    this.closing = true;
    await this.order.settled();
  }

  async close(): Promise<void> {
    for (const { leaving, streams } of this.clients.values()) {
      clearTimeout(leaving);
      for (const stream of streams) stream.end();
    }
    this.clients.clear();
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeIdleConnections();
    // One that stopped reading must not keep the program from ending.
    const late = setTimeout(() => this.server.closeAllConnections(), 1_000);
    await closed;
    clearTimeout(late);
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
    this.checkOrigin(request);
    const url = new URL(request.url ?? '/', this.address);
    const route = `${request.method} ${url.pathname}`;
    if (route === 'POST /api/clients') {
      if (!same(bearer(request), digest(this.token))) throw new HttpError(401, 'Wrong token');
      return json(response, 201, this.join());
    }
    if (route === 'POST /api/request') {
      const client = this.clientOf(request);
      if (this.closing) throw new HttpError(503, 'DeepCode is closing');
      return json(response, 200, await this.request(client, await body(request)));
    }
    if (route === 'GET /api/events')
      return this.stream(this.clientOf(request), url.searchParams.get('after'), response);
    if (route === 'GET /favicon.ico') return void response.writeHead(204).end();
    const page = request.method === 'GET' && this.options.page ? PAGE[url.pathname] : undefined;
    if (!page) throw new HttpError(404, 'Not found');
    response.setHeader('content-type', page[1]);
    response.end(await readFile(join(this.options.page!, page[0])));
  }

  private checkOrigin({ headers }: IncomingMessage): void {
    const { port } = this.server.address() as AddressInfo;
    const names = [`${HOST}:${port}`, `localhost:${port}`];
    if (!names.includes(headers.host ?? '')) throw new HttpError(421, 'Unknown host name');
    if (headers.origin !== undefined && headers.origin !== `http://${headers.host}`)
      throw new HttpError(403, 'Not allowed from another site');
  }

  private join(): { client: string; secret: string } {
    if (this.clients.size >= MAX_CLIENTS) {
      const [oldest] = [...this.clients.values()]
        .filter(({ streams }) => !streams.size)
        .sort((a, b) => a.seen - b.seen);
      if (!oldest) throw new HttpError(503, 'Too many windows are open');
      this.leave(oldest);
      this.clients.delete(oldest.id);
    }
    const id = randomUUID();
    const secret = `${id}.${randomBytes(32).toString('base64url')}`;
    this.clients.set(id, { id, secret: digest(secret), streams: new Set(), seen: Date.now() });
    return { client: id, secret };
  }

  private clientOf(request: IncomingMessage): Client {
    const secret = bearer(request);
    const client = this.clients.get(secret.slice(0, secret.indexOf('.')));
    if (!client || !same(secret, client.secret)) throw new HttpError(401, 'Unknown client');
    client.seen = Date.now();
    return client;
  }

  private async request(client: Client, raw: string): Promise<ProtocolResponse> {
    let request: ProtocolRequest;
    try {
      request = decodeProtocolRequest(raw);
    } catch (error) {
      return { id: null, error: { code: 'parse_error', message: reason(error) } };
    }
    let settled: ((accepted: boolean) => void) | undefined;
    try {
      if (request.method === 'thread/claim') {
        const claimed = this.owners.claim(client.id, requiredId(request.params, 'threadId'));
        return { id: request.id, result: { claimed } };
      }
      settled = this.owners.admit(client.id, request);
    } catch (error) {
      const code = error instanceof NotOwnerError ? error.code : 'invalid_request';
      return { id: request.id, error: { code, message: reason(error) } };
    }
    const response = await this.order.run(request, () => this.options.handle(request));
    settled(!response.error);
    if (request.method !== 'initialize' || !response.result) return response;
    const result = response.result as InitializeResult;
    return {
      ...response,
      result: {
        ...result,
        capabilities: { ...result.capabilities, owners: true },
        host: { client: client.id, cwd: this.options.cwd, owners: this.owners.list() },
      } satisfies InitializeResult,
    };
  }

  /**
   * One line of JSON for each event, an empty one now and then to show that the
   * line is alive, and `{"gap": true}` where events are missing. A client comes
   * back with the number of the last event it got. One that is new gets what the
   * running turns did so far.
   */
  private stream(client: Client, after: string | null, response: ServerResponse): void {
    const { log } = this;
    /** What somebody new does not need: all that is over. */
    let past: { until: number; running: Set<string> } | undefined;
    let next: number;
    const begin = (): void => {
      past = { until: log.last, running: this.owners.turns() };
      next = log.startOf(past.running);
    };
    if (after === null) begin();
    else if (!/^\d{1,15}$/.test(after)) throw new HttpError(400, 'Invalid cursor');
    else next = Number(after) + 1;
    response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
    response.flushHeaders();
    const send = (): void => {
      // A slow reader waits for `drain`. The log keeps its place, or tells it.
      while (next <= log.last && !response.writableNeedDrain && !response.destroyed) {
        if (next < log.first) {
          lose();
          continue;
        }
        const { seq, line, turnId } = log.at(next++)!;
        if (past && seq <= past.until && !(turnId && past.running.has(turnId))) continue;
        response.write(`${line}\n`);
      }
    };
    const lose = (): void => {
      response.write('{"gap":true}\n');
      begin();
    };
    if (next! > log.last + 1) lose();
    const stop = log.follow(send);
    const beat = setInterval(() => {
      if (!response.writableNeedDrain) response.write('\n');
    }, this.options.heartbeatMs ?? 15_000);
    response.on('drain', send);
    client.streams.add(response);
    clearTimeout(client.leaving);
    response.on('close', () => {
      stop();
      clearInterval(beat);
      client.streams.delete(response);
      client.seen = Date.now();
      if (client.streams.size || !this.clients.has(client.id)) return;
      client.leaving = setTimeout(() => this.leave(client), this.options.graceMs ?? 30_000);
      client.leaving.unref();
    });
    response.on('error', () => undefined);
    send();
  }

  private leave(client: Client): void {
    clearTimeout(client.leaving);
    this.owners.release(client.id);
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<string> {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? ''))
    throw new HttpError(415, 'Send JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'The request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const bearer = ({ headers }: IncomingMessage): string =>
  /^Bearer (\S+)$/.exec(headers.authorization ?? '')?.[1] ?? '';

const digest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

const same = (secret: string, expected: Buffer): boolean =>
  timingSafeEqual(digest(secret), expected);

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
