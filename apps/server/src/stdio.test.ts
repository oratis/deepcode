import { PassThrough, Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { AppServer } from './server.js';
import { ProtocolLineWriter, serveStdio } from './stdio.js';

describe('stdio transport', () => {
  it('continues after malformed input and writes one response per valid request', async () => {
    const input = new PassThrough();
    let output = '';
    const writer = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    const server = new AppServer({ executor: { execute: async () => ({}) } });
    const serving = serveStdio(server, input, writer);

    input.end('not-json\n{"id":1,"method":"initialize","params":{}}\n');
    await serving;

    const messages = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toEqual([
      { id: null, error: { code: 'parse_error', message: expect.any(String) } },
      { id: 1, result: expect.objectContaining({ protocolVersion: 1 }) },
    ]);
  });

  it('honors writable backpressure and drops only excess transient deltas', async () => {
    let output = '';
    let release!: () => void;
    const destination = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        release = callback;
      },
    });
    const writer = new ProtocolLineWriter(destination, 1);
    const durable = writer.enqueue({ id: 1, result: { ok: true } });
    await Promise.resolve();
    await writer.enqueue({
      method: 'event',
      params: {
        type: 'item.delta',
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta: 'drop under pressure',
      },
    });
    release();
    await durable;
    await writer.flush();

    expect(output.trim()).toBe('{"id":1,"result":{"ok":true}}');
  });

  it('interrupts active work when the single owning client disconnects', async () => {
    const input = new PassThrough();
    const output = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    let aborted = false;
    let sequence = 0;
    const server = new AppServer({
      newId: (prefix) => `${prefix}-${++sequence}`,
      executor: {
        execute: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          }),
      },
    });
    const serving = serveStdio(server, input, output);
    input.end(
      '{"id":1,"method":"thread/start","params":{"cwd":"/workspace"}}\n' +
        '{"id":2,"method":"turn/start","params":{"threadId":"thread-1","input":{"text":"wait"}}}\n',
    );

    await serving;
    expect(aborted).toBe(true);
    const read = await server.handle({
      id: 3,
      method: 'thread/read',
      params: { threadId: 'thread-1' },
    });
    expect(read).toEqual({
      id: 3,
      result: expect.objectContaining({
        turns: [expect.objectContaining({ status: 'interrupted' })],
      }),
    });
  });

  it('serves other sessions while an interrupted turn is still ending', async () => {
    const input = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        messages.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
        callback();
      },
    });
    let sequence = 0;
    let cleanedUp!: () => void;
    const cleanup = new Promise<void>((resolve) => (cleanedUp = resolve));
    let aborted = false;
    const server = new AppServer({
      newId: (prefix) => `${prefix}-${++sequence}`,
      executor: {
        execute: async ({ input: { text }, signal }) => {
          if (text !== 'slow to stop') return {};
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
          aborted = true;
          await cleanup;
          throw new DOMException('aborted', 'AbortError');
        },
      },
    });
    const serving = serveStdio(server, input, output);
    const send = (id: number, method: string, params: Record<string, unknown> = {}) =>
      input.write(`${JSON.stringify({ id, method, params })}\n`);
    const reply = (id: number) => messages.find((message) => message.id === id);

    send(1, 'thread/start', { cwd: '/a' });
    send(2, 'thread/start', { cwd: '/b' });
    send(3, 'turn/start', { threadId: 'thread-1', input: { text: 'slow to stop' } });
    await expect.poll(() => reply(3)).toBeDefined();
    const { id: turnId } = reply(3)!.result as { id: string };

    send(4, 'turn/interrupt', { threadId: 'thread-1', turnId });
    send(5, 'turn/start', { threadId: 'thread-1', input: { text: 'next' } });
    send(6, 'turn/start', { threadId: 'thread-2', input: { text: 'other' } });
    await expect.poll(() => reply(6)).toMatchObject({ result: { threadId: 'thread-2' } });
    expect(aborted).toBe(true);
    // The reply still means that the turn is over, and its thread still waits for that.
    expect(reply(4)).toBeUndefined();
    expect(reply(5)).toBeUndefined();

    // Closing the input must not lose the answers that are still to come.
    input.end();
    let closed = false;
    void serving.then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    cleanedUp();
    await serving;
    expect(reply(4)).toEqual({ id: 4, result: { interrupted: true } });
    expect(reply(5)).toMatchObject({ result: { threadId: 'thread-1' } });
    const ids = messages.map((message) => message.id);
    expect(ids.indexOf(4)).toBeLessThan(ids.indexOf(5));
  });

  it('stops the turns when nobody can read the answers any more', async () => {
    const input = new PassThrough();
    let stopped = false;
    const output = new Writable({
      write: (chunk, _encoding, callback) =>
        callback(String(chunk).includes('"id":3') ? new Error('EPIPE') : null),
    });
    output.on('error', () => undefined);
    const server = new AppServer({
      newId: (prefix) => `${prefix}-1`,
      executor: {
        execute: async ({ signal }) => {
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
          stopped = true;
          return {};
        },
      },
    });
    const serving = serveStdio(server, input, output);
    input.write(
      '{"id":1,"method":"thread/start","params":{"cwd":"/a"}}\n' +
        '{"id":2,"method":"turn/start","params":{"threadId":"thread-1","input":{"text":"x"}}}\n' +
        '{"id":3,"method":"thread/list","params":{}}\n' +
        '{"id":4,"method":"thread/list","params":{}}\n',
    );
    // The input stays open.
    await expect(serving).rejects.toThrow();
    expect(stopped).toBe(true);
  });
});
