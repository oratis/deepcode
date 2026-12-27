import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** The codes of JSON-RPC, and those that the Agent Client Protocol adds. */
export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  unknownMethod: -32601,
  invalidParams: -32602,
  internal: -32603,
  authRequired: -32000,
  notFound: -32002,
} as const;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export type Params = Record<string, unknown>;

export interface RpcHandler {
  request(method: string, params: Params): Promise<unknown>;
  notify(method: string, params: Params): void;
}

/** JSON-RPC 2.0 with one message a line, in both directions. */
export class RpcConnection {
  private readonly lines: Interface;
  private readonly waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  private sequence = 0;
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    this.lines = createInterface({ input, crlfDelay: Infinity });
    // Nobody reads any more, so nobody is there to work for either.
    output.on('error', () => this.close());
  }

  /** Done when the other side is gone, or after `close()`. */
  async serve(handler: RpcHandler): Promise<void> {
    for await (const line of this.lines) if (line.trim()) this.receive(line, handler);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    for (const { reject } of this.waiting.values()) reject(new Error('The connection was closed.'));
    this.waiting.clear();
  }

  notify(method: string, params: Params): void {
    this.send({ method, params });
  }

  request(method: string, params: Params): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('The connection was closed.'));
      const id = ++this.sequence;
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private send(message: Record<string, unknown>): void {
    if (!this.closed) this.output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private receive(line: string, handler: RpcHandler): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return this.fail(null, new RpcError(RPC.parseError, 'Not valid JSON'));
    }
    if (!isRecord(message))
      return this.fail(null, new RpcError(RPC.invalidRequest, 'Not a JSON-RPC message'));
    const { id, method, params = {} } = message;
    if (method === undefined) return this.answer(message);
    if (typeof method !== 'string' || !isRecord(params)) {
      const error = new RpcError(RPC.invalidRequest, 'Not a JSON-RPC request');
      return this.fail(isId(id) ? id : null, error);
    }
    if (id === undefined) return handler.notify(method, params);
    if (!isId(id)) return this.fail(null, new RpcError(RPC.invalidRequest, 'Invalid id'));
    void handler.request(method, params).then(
      (result) => this.send({ id, result }),
      (error: unknown) => this.fail(id, error),
    );
  }

  private answer({ id, result, error }: Record<string, unknown>): void {
    const waiting = typeof id === 'number' ? this.waiting.get(id) : undefined;
    if (!waiting) return;
    this.waiting.delete(id as number);
    if (error === undefined) return waiting.resolve(result);
    const { message } = isRecord(error) ? error : {};
    waiting.reject(new Error(typeof message === 'string' ? message : 'The request failed.'));
  }

  private fail(id: string | number | null, error: unknown): void {
    const { message } = error as Error;
    this.send({
      id,
      error:
        error instanceof RpcError
          ? { code: error.code, message, ...(error.data && { data: error.data }) }
          : { code: RPC.internal, message: message ?? String(error) },
    });
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}
