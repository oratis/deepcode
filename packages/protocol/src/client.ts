import { encodeProtocolMessage } from './codec.js';
import type { ProtocolArguments, ProtocolMethod, ProtocolResult } from './methods.js';
import {
  PROTOCOL_VERSION,
  type InitializeResult,
  type ProtocolEvent,
  type ProtocolRequest,
  type ProtocolResponse,
} from './types.js';

/** A transport owns one ordered, newline-free protocol message stream. */
export interface ProtocolClientConnection {
  open(onMessage: (message: string) => void, onDisconnect: (error: Error) => void): Promise<void>;
  send(message: string): Promise<void>;
  close(): Promise<void>;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout?: ReturnType<typeof setTimeout>;
}

/**
 * These take as long as Git or GitHub does, and the server limits that itself.
 * Giving up on one would report a failure while the server goes on and
 * succeeds; losing the server still ends the wait.
 */
const UNTIMED: ReadonlySet<ProtocolMethod> = new Set([
  'workspaces/create',
  'workspaces/archive',
  'attempts/start',
  'attempts/keep',
  'goals/stop',
  'changes/commit',
  'changes/push',
  'changes/github',
  'changes/pull-request',
  'changes/check-log',
  'plugins/inspect',
  'plugins/install',
]);

/**
 * Provider- and host-neutral app-server client. Desktop, editors, and tests
 * supply only their connection adapter; request correlation, initialization,
 * disconnect behavior, and event fan-out stay identical across surfaces.
 */
export class ProtocolClient {
  private readonly pending = new Map<number, PendingRequest>();
  private readonly subscribers = new Set<(event: ProtocolEvent) => void>();
  private readonly disconnected = new Set<(error: Error) => void>();
  // A reloaded window is a new client of the same server, which may still answer
  // the old one. Starting anywhere keeps those replies from matching a request.
  private nextId = Math.floor(Math.random() * 2 ** 48);
  private opened = false;
  private initialized?: InitializeResult;
  private connecting?: Promise<InitializeResult>;

  constructor(
    private readonly connection: ProtocolClientConnection,
    private readonly timeoutMs = 30_000,
  ) {}

  async connect(): Promise<InitializeResult> {
    if (this.initialized) return this.initialized;
    if (this.connecting) return this.connecting;
    this.connecting = this.open();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  subscribe(handler: (event: ProtocolEvent) => void): () => void {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }

  /** Called with the reason when the server is gone, or this client was closed. */
  subscribeDisconnect(handler: (error: Error) => void): () => void {
    this.disconnected.add(handler);
    return () => this.disconnected.delete(handler);
  }

  async request<M extends ProtocolMethod>(
    method: M,
    ...[params = {}]: ProtocolArguments<M>
  ): Promise<ProtocolResult<M>> {
    if (!this.opened) throw new Error('app-server client is not connected');
    const id = this.nextId++;
    const request: ProtocolRequest = { id, method, params: { ...params } };
    const response = new Promise<ProtocolResult<M>>((resolve, reject) => {
      const timeout = UNTIMED.has(method)
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`app-server request timed out: ${method}`));
          }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as ProtocolResult<M>),
        reject,
        timeout,
      });
    });
    try {
      await this.connection.send(encodeProtocolMessage(request));
    } catch (error) {
      this.rejectRequest(id, asError(error));
    }
    return response;
  }

  async close(): Promise<void> {
    this.disconnect(new Error('app-server client closed'));
    await this.connection.close();
  }

  private async open(): Promise<InitializeResult> {
    if (!this.opened) {
      await this.connection.open(
        (message) => this.receive(message),
        (error) => this.disconnect(error),
      );
      this.opened = true;
    }
    const initialized = await this.request('initialize');
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      await this.close();
      throw new Error(`Unsupported app-server protocol version: ${initialized.protocolVersion}`);
    }
    this.initialized = initialized;
    return initialized;
  }

  private receive(raw: string): void {
    let message: ProtocolResponse | { method: 'event'; params: ProtocolEvent };
    try {
      message = JSON.parse(raw) as ProtocolResponse | { method: 'event'; params: ProtocolEvent };
    } catch {
      this.disconnect(new Error('app-server emitted invalid JSON'));
      return;
    }
    if ('method' in message) {
      if (message.method === 'event') {
        for (const subscriber of this.subscribers) subscriber(message.params);
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else pending.resolve(message.result);
  }

  private disconnect(error: Error): void {
    const wasOpened = this.opened;
    this.opened = false;
    this.initialized = undefined;
    this.rejectAll(error);
    if (wasOpened) for (const handler of this.disconnected) handler(error);
  }

  private rejectRequest(id: number, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timeout);
    pending.reject(error);
  }

  private rejectAll(error: Error): void {
    for (const id of [...this.pending.keys()]) this.rejectRequest(id, error);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
