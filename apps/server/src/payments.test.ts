// Which app-server pays for HTTP 402, and which one does not even carry the code.
// The model and the paid server are loopback mocks and the signer prints a constant.

import { createServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { runtimePayments } from '@deepcode/core';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runAppServer, type RunAppServerOptions } from './run.js';

vi.setConfig({ testTimeout: 30_000 });

/** From the examples in the x402 specification. */
const PAY_TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';
const SIGNATURE =
  '0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c';

describe('the bundles', () => {
  /** Bytes of each payments module that end up in the bundle of `entry`. */
  async function paymentModules(entry: string) {
    const result = await build({
      entryPoints: [resolve(import.meta.dirname, entry)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      minify: true,
      write: false,
      metafile: true,
      external: ['@anthropic-ai/claude-agent-sdk'],
      define: { 'import.meta.url': 'undefined' },
    });
    const [output] = Object.values(result.metafile.outputs);
    const sizes = Object.entries(output!.inputs).flatMap(([path, { bytesInOutput }]) => {
      const name = /packages\/core\/dist\/payments\/(.+)\.js$/.exec(path)?.[1];
      return name ? [[name, bytesInOutput] as const] : [];
    });
    return { sizes: Object.fromEntries(sizes), code: result.outputFiles[0]!.text };
  }

  // VS Code ships the first; the LSP server starts the second.
  it.each(['editor-entry.ts', 'cli.ts'])('leave everything that pays out of %s', async (entry) => {
    const { sizes, code } = await paymentModules(entry);
    const { port, ...rest } = sizes;
    expect(port).toBeGreaterThan(0);
    // A few constants are left over; the smallest of these modules is over 400 bytes.
    expect(Object.values(rest).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(200);
    expect(sizes).not.toHaveProperty('broker');
    expect(code).not.toContain('TransferWithAuthorization');
  });

  it('put it in the desktop sidecar', async () => {
    const { sizes, code } = await paymentModules('sidecar-entry.ts');
    expect(sizes.broker).toBeGreaterThan(1000);
    expect(code).toContain('TransferWithAuthorization');
  });
});

describe('a turn that meets HTTP 402', () => {
  let home: string;
  let origin: string;
  let server: Server;
  let paid: number;
  let toolResult: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-server-pay-'));
    paid = 0;
    toolResult = '';
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (req.url === '/data') {
          if (req.headers['payment-signature']) {
            paid++;
            return void res.end('premium data');
          }
          const accepts = [
            {
              scheme: 'exact',
              network: 'eip155:84532',
              amount: '10000',
              asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
              payTo: PAY_TO,
              maxTimeoutSeconds: 60,
              extra: { name: 'USDC', version: '2' },
            },
          ];
          const quote = { x402Version: 2, resource: { url: `${origin}/data` }, accepts };
          res.writeHead(402, { 'PAYMENT-REQUIRED': base64(quote) });
          return void res.end('plain 402');
        }
        // The model: read /data once, then stop.
        const last = (
          JSON.parse(body) as { messages: { role: string; content: string }[] }
        ).messages.at(-1)!;
        const [delta, finish] =
          last.role === 'tool'
            ? [{ content: 'done' }, 'stop']
            : [
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call',
                      type: 'function',
                      function: {
                        name: 'WebFetch',
                        arguments: JSON.stringify({ url: `${origin}/data`, prompt: 'read' }),
                      },
                    },
                  ],
                },
                'tool_calls',
              ];
        if (last.role === 'tool') toolResult = last.content;
        const chunk = { choices: [{ index: 0, delta, finish_reason: finish }] };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const signer = join(home, 'sign.sh');
    await writeFile(
      signer,
      `#!/bin/sh\ncat > /dev/null\necho run >> "${home}/runs"\necho ${SIGNATURE}\n`,
    );
    await chmod(signer, 0o700);
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({
        providers: { deepseek: { baseURL: `${origin}/v1`, apiKeyEnv: 'DC_TEST_MODEL_KEY' } },
        payments: {
          enabled: true,
          payer: PAYER,
          signerCommand: signer,
          maxPerPayment: '0.05',
          maxPerDay: '1',
        },
      }),
    );
    vi.stubEnv('DC_TEST_MODEL_KEY', 'test');
    vi.stubEnv('DEEPCODE_FETCH_ALLOW_PRIVATE', '1');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(home, { recursive: true, force: true });
  });

  /** One turn over the protocol. Says yes to every approval and returns them. */
  async function turn(options: Partial<RunAppServerOptions>) {
    const cwd = join(home, 'project');
    await mkdir(cwd);
    const input = new PassThrough();
    const output = new PassThrough();
    const approvals: { toolName?: string; reason?: string }[] = [];
    const waiting = new Map<number, (result: Record<string, unknown>) => void>();
    let completed!: () => void;
    const finished = new Promise<void>((done) => (completed = done));
    let sequence = 0;
    const request = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((done) => {
        waiting.set(++sequence, done);
        input.write(`${JSON.stringify({ id: sequence, method, params })}\n`);
      });
    const lines = createInterface({ input: output });
    lines.on('line', (line) => {
      const message = JSON.parse(line) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: unknown;
        params?: { type: string; threadId: string; turnId: string } & Record<string, unknown>;
      };
      if (message.id !== undefined) {
        expect(message.error).toBeUndefined();
        return waiting.get(message.id)?.(message.result!);
      }
      const event = message.params!;
      if (event.type === 'approval.requested') {
        approvals.push(event);
        const { threadId, turnId, requestId } = event;
        void request('approval/respond', { threadId, turnId, requestId, decision: 'allow' });
      }
      if (/^turn\.(completed|failed|interrupted)$/.test(event.type)) completed();
    });
    const serving = runAppServer({ input, output, home, forceFileCredentials: true, ...options });
    await request('initialize', {});
    const thread = await request('thread/start', { cwd });
    await request('turn/start', {
      threadId: thread.id,
      input: { text: 'read it', mode: 'bypassPermissions' },
    });
    await finished;
    input.end();
    await serving;
    lines.close();
    return approvals;
  }
  const signerRuns = () => readFile(join(home, 'runs'), 'utf8').catch(() => '');

  it('shows a plain error where the host passes no payments, whatever the settings say', async () => {
    expect(await turn({ profileId: 'editor' })).toEqual([]);
    expect(toolResult).toContain('plain 402');
    expect(toolResult).not.toMatch(/payment/i);
    expect(paid).toBe(0);
    expect(await signerRuns()).toBe('');
  });

  it('pays after one approval where the host does', async () => {
    const approvals = await turn({ profileId: 'desktop', payments: runtimePayments });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ toolName: 'payment.send' });
    expect(approvals[0]!.reason).toContain('Pay 0.01 USDC on Base Sepolia (testnet)');
    expect(toolResult).toContain('premium data');
    expect(paid).toBe(1);
    expect(await signerRuns()).toBe('run\n');
  });
});
