import type { ProtocolClientConnection } from './client.js';
import type { ProtocolEvent } from './types.js';

export interface WebConnectionOptions {
  /** The address of the host, as `deepcode web` prints it, without what follows `#`. */
  url: string;
  /** What follows `#token=` in that address. */
  token?: string;
  /** From an earlier connection that wants to stay the same client. */
  secret?: string;
  /** Called with the secret of a new client. */
  onSecret?: (secret: string) => void;
  /** False while the line is down and the connection tries again on its own. */
  onOnline?: (online: boolean) => void;
  /** Events were lost: read again whatever is on screen. */
  onGap?: () => void;
  fetch?: typeof fetch;
  /** The host sends something at least every 15 s. */
  silenceMs?: number;
}

/** The host does not know this client, or not any more. */
export class UnauthorizedError extends Error {
  constructor() {
    super('The host does not accept this address any more. Open the one it printed last.');
    this.name = 'UnauthorizedError';
  }
}

const RETRY_MS = [250, 500, 1_000, 2_000, 5_000];

/**
 * Connects a `ProtocolClient` to `deepcode web`, in a browser or in Node.
 *
 * When the line drops it comes back by itself and gets the events it missed.
 */
export class WebConnection implements ProtocolClientConnection {
  private secret?: string;
  private cursor?: number;
  private readonly closing = new AbortController();

  constructor(private readonly options: WebConnectionOptions) {
    this.secret = options.secret;
  }

  /** Which client this is. It changes if the host has forgotten the one before. */
  get client(): string | undefined {
    return this.secret?.split('.')[0];
  }

  async open(
    onMessage: (message: string) => void,
    onDisconnect: (error: Error) => void,
  ): Promise<void> {
    this.receive = onMessage;
    const first = await this.subscribe();
    void this.follow(first).catch(onDisconnect);
  }

  async send(message: string): Promise<void> {
    const response = await this.call('api/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: message,
    });
    this.receive(await response.text());
  }

  async close(): Promise<void> {
    this.closing.abort();
  }

  private receive: (message: string) => void = () => undefined;

  private async join(): Promise<void> {
    if (!this.options.token) throw new UnauthorizedError();
    const response = await this.fetch('api/clients', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.options.token}` },
    });
    this.secret = ((await response.json()) as { secret: string }).secret;
    this.options.onSecret?.(this.secret);
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.secret) await this.join();
    const attempt = (): Promise<Response> =>
      this.fetch(path, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${this.secret}` },
      });
    try {
      return await attempt();
    } catch (error) {
      // The host drops clients that stay away for long.
      if (!(error instanceof UnauthorizedError) || !this.options.token) throw error;
      await this.join();
      return attempt();
    }
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    const send = this.options.fetch ?? fetch;
    const response = await send(new URL(path, this.options.url), {
      signal: this.closing.signal,
      ...init,
    });
    if (response.ok) return response;
    if (response.status === 401) throw new UnauthorizedError();
    throw new Error(`The host answered ${response.status}`);
  }

  private async subscribe(): Promise<Stream> {
    const quiet = new AbortController();
    const signal = AbortSignal.any([this.closing.signal, quiet.signal]);
    const after = this.cursor === undefined ? '' : `?after=${this.cursor}`;
    const response = await this.call(`api/events${after}`, { signal });
    this.options.onOnline?.(true);
    return { body: response.body!, stop: () => quiet.abort() };
  }

  private async follow(stream: Stream): Promise<void> {
    for (let failures = 0; ;) {
      try {
        await this.read(stream, () => (failures = 0));
      } catch {
        // Whatever it was, the next attempt says whether the host is there.
      }
      if (this.closing.signal.aborted) return;
      this.options.onOnline?.(false);
      for (;;) {
        await pause(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!, this.closing.signal);
        if (this.closing.signal.aborted) return;
        try {
          stream = await this.subscribe();
          break;
        } catch (error) {
          if (error instanceof UnauthorizedError) throw error;
        }
      }
    }
  }

  private async read({ body, stop }: Stream, alive: () => void): Promise<void> {
    const decoder = new TextDecoder();
    const reader = body.getReader();
    let rest = '';
    let silence: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      clearTimeout(silence);
      silence = setTimeout(stop, this.options.silenceMs ?? 40_000);
    };
    try {
      for (;;) {
        wait();
        const { value, done } = await reader.read();
        if (done) return;
        alive();
        const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
        rest = lines.pop()!;
        for (const line of lines) if (line) this.take(line);
      }
    } finally {
      clearTimeout(silence);
      stop();
    }
  }

  private take(line: string): void {
    const { seq, event, gap } = JSON.parse(line) as {
      seq?: number;
      event?: ProtocolEvent;
      gap?: true;
    };
    if (gap) this.options.onGap?.();
    if (seq === undefined) return;
    this.cursor = seq;
    this.receive(JSON.stringify({ method: 'event', params: event }));
  }
}

interface Stream {
  body: ReadableStream<Uint8Array>;
  stop: () => void;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}
