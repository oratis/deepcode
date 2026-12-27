import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import {
  decodeProtocolRequest,
  type AttentionListResult,
  type InitializeResult,
  type ProtocolEvent,
  type ProtocolRequest,
  type ProtocolResponse,
} from '@deepcode/protocol';

import { EventLog } from './event-log.js';
import { RequestOrder } from './request-order.js';
import { requiredId } from './request-params.js';
import { NotOwnerError, TurnOwners } from './turn-owners.js';
import {
  allowedForDevice,
  forDevice,
  isForDevice,
  NotAllowedError,
  type Allowed,
  type RemoteAnswer,
} from './web-approver.js';
import type { Device, WebDevices } from './web-devices.js';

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
  /** Lets devices in that are paired. Without it only this computer gets in. */
  remote?: {
    devices: WebDevices;
    /**
     * The name, with its port if that isn't 443, under which a tunnel of the
     * user brings devices here over HTTPS.
     */
    name: string;
    onPaired?: (device: Device) => void;
    onAnswer?: (device: Device, answer: RemoteAnswer) => void;
  };
}

interface Client {
  id: string;
  secret: Buffer;
  streams: Set<ServerResponse>;
  seen: number;
  /** A device with the few rights that {@link allowedForDevice} gives. */
  device?: Device;
  /** It hears of nothing that was over when it came. */
  since?: number;
  /** What it read. */
  threads: Set<string>;
  leaving?: ReturnType<typeof setTimeout>;
}

const HOST = '127.0.0.1';
const MAX_BODY = 4 * 1024 * 1024;
const MAX_CLIENTS = 32;
/** Of one device. An older one goes for a new one. */
const MAX_DEVICE_CLIENTS = 4;
/** How often a device that only listens is checked. Its requests always are. */
const CHECK_MS = 3_000;
/** What a tunnel or proxy adds. A browser on this computer comes without. */
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip'];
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
 *
 * Other devices come through a tunnel of the user, under a name they told us.
 * They need a secret of their own, and can only answer and stop.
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
    const elsewhere = this.checkOrigin(request);
    const url = new URL(request.url ?? '/', this.address);
    const route = `${request.method} ${url.pathname}`;
    if (route === 'POST /api/clients') {
      const secret = bearer(request);
      if (same(secret, digest(this.token))) {
        // That one can do everything, and is not meant to travel.
        if (elsewhere) throw new HttpError(403, 'Pair this device first');
        return json(response, 201, this.join());
      }
      const device = await this.options.remote?.devices.find(secret);
      if (!device) throw new HttpError(401, 'Wrong token');
      return json(response, 201, this.join(device));
    }
    if (route === 'POST /api/devices' && this.options.remote) {
      const { devices, onPaired } = this.options.remote;
      // From somebody who has shown nothing yet.
      const name = deviceName(await body(request, 1_000));
      const paired = await devices.pair(bearer(request), name);
      if (!paired) throw new HttpError(401, 'This code is not good any more');
      onPaired?.(paired.device);
      return json(response, 201, { secret: paired.secret });
    }
    if (route === 'POST /api/request') {
      const client = await this.clientOf(request);
      if (this.closing) throw new HttpError(503, 'DeepCode is closing');
      return json(response, 200, await this.request(client, await body(request)));
    }
    if (route === 'GET /api/events')
      return this.stream(await this.clientOf(request), url.searchParams.get('after'), response);
    if (route === 'GET /favicon.ico') return void response.writeHead(204).end();
    const page = request.method === 'GET' && this.options.page ? PAGE[url.pathname] : undefined;
    if (!page) throw new HttpError(404, 'Not found');
    response.setHeader('content-type', page[1]);
    response.end(await readFile(join(this.options.page!, page[0])));
  }

  /** Whether it comes from elsewhere, as far as one can see. */
  private checkOrigin({ headers }: IncomingMessage): boolean {
    const { port } = this.server.address() as AddressInfo;
    const name = (headers.host ?? '').toLowerCase();
    const named = name === this.options.remote?.name;
    if (!named && ![`${HOST}:${port}`, `localhost:${port}`].includes(name))
      throw new HttpError(421, 'Unknown host name');
    const own = `${named ? 'https' : 'http'}://${name}`;
    if (headers.origin !== undefined && headers.origin.toLowerCase() !== own)
      throw new HttpError(403, 'Not allowed from another site');
    return named || FORWARDED.some((header) => headers[header] !== undefined);
  }

  private join(device?: Device): { client: string; secret: string } {
    const bySeen = [...this.clients.values()].sort((a, b) => a.seen - b.seen);
    const own = bySeen.filter((client) => device && client.device?.id === device.id);
    if (own.length >= MAX_DEVICE_CLIENTS) this.drop(own[0]!);
    else if (this.clients.size >= MAX_CLIENTS) {
      // A device doesn't push a window of this computer out.
      const idle = bySeen.find((one) => !one.streams.size && (!device || one.device));
      if (!idle) throw new HttpError(503, 'Too many windows are open');
      this.drop(idle);
    }
    const id = randomUUID();
    const secret = `${id}.${randomBytes(32).toString('base64url')}`;
    this.clients.set(id, {
      ...{ id, secret: digest(secret), streams: new Set(), seen: Date.now() },
      threads: new Set(),
      ...(device && { device, since: this.log.last }),
    });
    return { client: id, secret };
  }

  private async clientOf(request: IncomingMessage): Promise<Client> {
    const secret = bearer(request);
    const client = this.clients.get(secret.slice(0, secret.indexOf('.')));
    if (!client || !same(secret, client.secret)) throw new HttpError(401, 'Unknown client');
    if (await this.unpaired(client)) throw new HttpError(401, 'Unknown client');
    client.seen = Date.now();
    return client;
  }

  /** Then the client is gone, with what it was still reading. */
  private async unpaired(client: Client): Promise<boolean> {
    if (!client.device) return false;
    // If that can't be found out, it is not.
    const paired = await this.options.remote?.devices.paired(client.device.id).catch(() => false);
    if (paired) return false;
    this.drop(client);
    return true;
  }

  private drop(client: Client): void {
    this.clients.delete(client.id);
    this.leave(client);
    for (const stream of client.streams) stream.end();
  }

  private async request(client: Client, raw: string): Promise<ProtocolResponse> {
    let request: ProtocolRequest;
    try {
      request = decodeProtocolRequest(raw);
    } catch (error) {
      return { id: null, error: { code: 'parse_error', message: reason(error) } };
    }
    if (client.device) return this.answerFor(client.device, client, request);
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
    return this.introduce(client, request, response);
  }

  /**
   * It answers for the window that the turn belongs to, and doesn't take the
   * turn over: that window goes on, and sees what was decided.
   */
  private async answerFor(
    device: Device,
    client: Client,
    request: ProtocolRequest,
  ): Promise<ProtocolResponse> {
    return this.order.run(request, async () => {
      const list = await this.options.handle({ id: 0, method: 'attention/list', params: {} });
      const items = (list.result as AttentionListResult | undefined)?.items ?? [];
      let allowed: Allowed;
      try {
        allowed = allowedForDevice(request, items, client.threads);
      } catch (error) {
        const code = error instanceof NotAllowedError ? error.code : 'invalid_request';
        return { id: request.id, error: { code, message: reason(error) } };
      }
      if (request.method === 'attention/list') {
        const { revision } = list.result as AttentionListResult;
        return { id: request.id, result: { revision, items: items.map(forDevice) } };
      }
      if (!allowed.request) return { id: request.id, result: null };
      const response = await this.options.handle(allowed.request);
      if (request.method === 'thread/read') client.threads.add(String(request.params.threadId));
      if (allowed.answer && !response.error)
        this.options.remote?.onAnswer?.(device, allowed.answer);
      return this.introduce(client, request, response);
    });
  }

  private introduce(
    client: Client,
    request: ProtocolRequest,
    response: ProtocolResponse,
  ): ProtocolResponse {
    if (request.method !== 'initialize' || !response.result) return response;
    const result = response.result as InitializeResult;
    const role = client.device && ('approver' as const);
    return {
      ...response,
      result: {
        ...result,
        capabilities: { ...result.capabilities, owners: true },
        host: {
          ...{ client: client.id, owners: this.owners.list() },
          cwd: role ? '' : this.options.cwd,
          ...(role && { role }),
        },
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
        const { seq, type, line, turnId } = log.at(next++)!;
        if (client.device && !isForDevice(type)) continue;
        if (past && seq <= past.until && !(turnId && past.running.has(turnId))) continue;
        response.write(`${line}\n`);
      }
    };
    const lose = (): void => {
      response.write('{"gap":true}\n');
      begin();
    };
    if (next! > log.last + 1 || (after !== null && next! <= (client.since ?? 0))) lose();
    const stop = log.follow(send);
    const beat = setInterval(() => {
      if (!response.writableNeedDrain) response.write('\n');
    }, this.options.heartbeatMs ?? 15_000);
    const check = client.device && setInterval(() => void this.unpaired(client), CHECK_MS);
    response.on('drain', send);
    client.streams.add(response);
    clearTimeout(client.leaving);
    response.on('close', () => {
      stop();
      clearInterval(beat);
      clearInterval(check);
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

async function body(request: IncomingMessage, limit = MAX_BODY): Promise<string> {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? ''))
    throw new HttpError(415, 'Send JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'The request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** What it calls itself; nothing depends on it. */
function deviceName(raw: string): string {
  try {
    const { name } = JSON.parse(raw) as { name?: unknown };
    return typeof name === 'string' ? name : '';
  } catch {
    throw new HttpError(400, 'Send JSON');
  }
}

const bearer = ({ headers }: IncomingMessage): string =>
  /^Bearer (\S+)$/.exec(headers.authorization ?? '')?.[1] ?? '';

const digest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

const same = (secret: string, expected: Buffer): boolean =>
  timingSafeEqual(digest(secret), expected);

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
