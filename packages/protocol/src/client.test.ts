import { describe, expect, it, vi } from 'vitest';

import { ProtocolClient, type ProtocolClientConnection } from './client.js';
import type { ProtocolRequest } from './types.js';

class FakeConnection implements ProtocolClientConnection {
  onMessage?: (message: string) => void;
  onDisconnect?: (error: Error) => void;
  opened = 0;
  closed = 0;
  requests: ProtocolRequest[] = [];

  async open(onMessage: (message: string) => void, onDisconnect: (error: Error) => void) {
    this.opened++;
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect;
  }

  async send(raw: string) {
    const request = JSON.parse(raw) as ProtocolRequest;
    this.requests.push(request);
    queueMicrotask(() => {
      this.onMessage?.(
        JSON.stringify({
          id: request.id,
          result:
            request.method === 'initialize'
              ? {
                  protocolVersion: 1,
                  capabilities: {
                    threadResume: true,
                    turnInterrupt: true,
                    completedItemPersistence: true,
                    transientDeltas: true,
                    structuredToolEvents: true,
                    interactiveRequests: true,
                    reviewActions: true,
                    configDiagnostics: true,
                  },
                }
              : { ok: true },
        }),
      );
    });
  }

  async close() {
    this.closed++;
  }
}

describe('ProtocolClient', () => {
  it('opens once, negotiates v1, and correlates requests', async () => {
    const connection = new FakeConnection();
    const client = new ProtocolClient(connection);

    await expect(client.connect()).resolves.toEqual(
      expect.objectContaining({ protocolVersion: 1 }),
    );
    await client.connect();
    await expect(client.request('thread/read', { threadId: 'thread-1' })).resolves.toEqual({
      ok: true,
    });

    expect(connection.opened).toBe(1);
    expect(connection.requests.map((request) => request.method)).toEqual([
      'initialize',
      'thread/read',
    ]);
    await client.close();
    expect(connection.closed).toBe(1);
  });

  it('fans protocol events out to subscribers', async () => {
    const connection = new FakeConnection();
    const client = new ProtocolClient(connection);
    const subscriber = vi.fn();
    client.subscribe(subscriber);
    await client.connect();

    connection.onMessage?.(
      JSON.stringify({
        method: 'event',
        params: {
          type: 'item.delta',
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'item-1',
          delta: 'hello',
        },
      }),
    );

    expect(subscriber).toHaveBeenCalledWith(expect.objectContaining({ type: 'item.delta' }));
  });

  it('rejects pending requests on disconnect and can reconnect', async () => {
    const connection = new FakeConnection();
    const client = new ProtocolClient(connection, 1_000);
    await client.connect();
    connection.send = async (raw) => {
      connection.requests.push(JSON.parse(raw) as ProtocolRequest);
    };

    const pending = client.request('thread/read', { threadId: 'thread-1' });
    connection.onDisconnect?.(new Error('sidecar exited'));
    await expect(pending).rejects.toThrow('sidecar exited');

    connection.send = FakeConnection.prototype.send.bind(connection);
    await expect(client.connect()).resolves.toEqual(
      expect.objectContaining({ protocolVersion: 1 }),
    );
    expect(connection.opened).toBe(2);
  });

  it('says that the server is gone, once, and why', async () => {
    const connection = new FakeConnection();
    const client = new ProtocolClient(connection);
    const gone = vi.fn();
    const forget = client.subscribeDisconnect(gone);
    await client.connect();
    connection.onDisconnect?.(new Error('it crashed'));
    connection.onDisconnect?.(new Error('and again'));
    expect(gone.mock.calls).toEqual([[new Error('it crashed')]]);
    await client.connect();
    forget();
    await client.close();
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('waits for a checkout or removal as long as it takes, but not for a lost server', async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const client = new ProtocolClient(connection);
      await client.connect();
      connection.send = async (raw) => void connection.requests.push(JSON.parse(raw));
      const archive = client.request('workspaces/archive', { workspaceId: 'w' });
      const { id } = connection.requests.at(-1)!;
      const create = client.request('workspaces/create', { source: '/repo' });
      create.catch(() => undefined);
      const read = client.request('thread/read', { threadId: 't' });
      const timedOut = expect(read).rejects.toThrow('timed out: thread/read');

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await timedOut;
      connection.onMessage?.(JSON.stringify({ id, result: { branch: 'task/x' } }));
      await expect(archive).resolves.toEqual({ branch: 'task/x' });
      connection.onDisconnect?.(new Error('sidecar exited'));
      await expect(create).rejects.toThrow('sidecar exited');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not take a reply meant for the window before a reload', async () => {
    const connection = new FakeConnection();
    const before = new ProtocolClient(connection);
    await before.connect();
    connection.send = async (raw) => void connection.requests.push(JSON.parse(raw));
    void before.request('thread/read', { threadId: 'old' }).catch(() => undefined);
    const late = connection.requests.at(-1)!;

    // The same server goes on; only the client is new and counts from the start.
    connection.send = FakeConnection.prototype.send.bind(connection);
    const after = new ProtocolClient(connection);
    await after.connect();
    connection.send = async (raw) => void connection.requests.push(JSON.parse(raw));
    const reading = after.request('thread/read', { threadId: 'new' });
    const { id } = connection.requests.at(-1)!;
    connection.onMessage?.(JSON.stringify({ id: late.id, result: 'old' }));
    connection.onMessage?.(JSON.stringify({ id, result: 'new' }));
    await expect(reading).resolves.toBe('new');
    expect(Number.isSafeInteger(id)).toBe(true);
  });
});
