// Payments through the real tools and the real execution service. The paid
// server is a loopback mock and the signer prints a constant.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decode,
  encode,
  fakeSigner,
  option,
  paymentsConfig,
  quote,
  receipt,
  SPEC_SIGNATURE,
  type FakeSigner,
} from '../../test/payments-fixture.js';
import type { PaymentsConfig } from '../config/types.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { connectMcpServer, type McpClientHandle } from '../mcp/client.js';
import type { Provider } from '../providers/types.js';
import { ToolExecutionService, type ToolExecutionOptions } from '../runtime/tool-execution.js';
import { RuntimeHost } from '../runtime/host.js';
import { AskUserQuestionTool } from '../tools/ask-user.js';
import { ToolRegistry } from '../tools/registry.js';
import { TaskTool } from '../tools/task.js';
import { WebFetchTool } from '../tools/web-fetch.js';
import type { ToolContext, ToolHandler, ToolResult } from '../types.js';
import { PaymentBroker } from './broker.js';
import { runtimePayments } from './index.js';
import { PaymentLedger } from './ledger.js';
import type { AuthorizedPayment, RuntimePayments } from './port.js';

vi.setConfig({ testTimeout: 30_000 });

interface Hit {
  url: string;
  payment: string | undefined;
}
type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
type Approval = NonNullable<ToolExecutionOptions['approval']>;

let directory: string;
let signer: FakeSigner;
let origin: string;
let server: Server;
let hits: Hit[];
let handler: Handler;
let handles: McpClientHandle[];
const yes = () => vi.fn<Approval>(async () => true);

const paidRequest = (req: IncomingMessage) => req.headers['payment-signature'] !== undefined;
/** 402 with a quote for this URL, then the resource. */
const shop: Handler = (req, res) => {
  if (!paidRequest(req)) {
    res.writeHead(402, { 'PAYMENT-REQUIRED': encode(quote(`${origin}${req.url}`)) });
    return void res.end('{}');
  }
  res.writeHead(200, { 'PAYMENT-RESPONSE': encode(receipt()) });
  res.end('premium data');
};

beforeEach(async () => {
  vi.stubEnv('DEEPCODE_FETCH_ALLOW_PRIVATE', '1');
  directory = await mkdtemp(join(tmpdir(), 'dc-pay-'));
  signer = await fakeSigner();
  hits = [];
  handles = [];
  handler = shop;
  server = createServer((req, res) => {
    hits.push({ url: req.url!, payment: req.headers['payment-signature'] as string | undefined });
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const handle of handles) await handle.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
  await rm(signer.home, { recursive: true, force: true });
});

const payingWith = (config: PaymentsConfig = {}) =>
  runtimePayments({ layers: { user: { payments: paymentsConfig(signer, config) } } }, directory);

function service(more: Partial<ToolExecutionOptions> = {}, config: PaymentsConfig = {}) {
  return new ToolExecutionService({
    cwd: directory,
    tools: new ToolRegistry([WebFetchTool]),
    mode: 'bypassPermissions',
    payments: payingWith(config),
    ...more,
  });
}
const fetchPath = (from: ToolExecutionService, path = '/data', id = 'call') =>
  from.run('WebFetch', { url: `${origin}${path}`, prompt: 'read' }, id);
const ledger = () => new PaymentLedger(directory).entries();
async function expectUnpaid(result: ToolResult, mention: string | RegExp) {
  expect(result.isError).toBe(true);
  expect(result.content).toMatch(/^Payment required, not paid: /);
  expect(result.content).toMatch(mention);
  expect(hits.filter((hit) => hit.payment)).toEqual([]);
  expect(await signer.runs()).toBe(0);
  expect(await ledger()).toEqual([]);
}

describe('WebFetch and HTTP 402', () => {
  it('pays once after one approval and returns the resource', async () => {
    const approval = yes();
    const result = await fetchPath(service({ approval }), '/data?id=1');
    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/^\[payment\] Paid 0\.01 USDC.*\n\npremium data$/s);
    expect(hits.map((hit) => [hit.url, hit.payment !== undefined])).toEqual([
      ['/data?id=1', false],
      ['/data?id=1', true],
    ]);
    expect(approval).toHaveBeenCalledTimes(1);
    const [tool, input, verdict] = approval.mock.calls[0]!;
    expect(tool).toBe('payment.send');
    expect(input).toMatchObject({ amount: '0.01 USDC', url: `${origin}/data?id=1` });
    expect(verdict).toMatchObject({ decision: 'ask' });
    expect(verdict.reason).toContain(`Pay 0.01 USDC on Base Sepolia (testnet)`);
    // Other tests rely on this counter to show that nothing was signed.
    expect(await signer.runs()).toBe(1);
    expect(await ledger()).toMatchObject([{ state: 'settled', channel: 'http' }]);
  });

  it('is an ordinary error when payments are off', async () => {
    const approval = yes();
    for (const payments of [undefined, payingWith({ enabled: false })]) {
      const result = await fetchPath(service({ approval, payments }));
      expect(result).toMatchObject({ content: '{}', isError: true, data: { status: 402 } });
    }
    expect(approval).not.toHaveBeenCalled();
    expect(hits).toHaveLength(2);
  });

  it('pays nothing that this service did not ask a person about', async () => {
    const payment: AuthorizedPayment = {
      payload: {},
      header: 'unapproved',
      finish: async () => 'done',
    };
    const port = { openPaymentWarning: () => undefined };
    const { forTools, payForModel } = payingWith()!;
    const approval = vi.fn<Approval>(async () => false);
    // One never asks, and one ignores the answer.
    const silent: RuntimePayments = {
      forTools,
      payForModel,
      open: () => ({ ...port, authorize: async () => ({ paid: true, payment }) }),
    };
    const deaf: RuntimePayments = {
      forTools,
      payForModel,
      open: ({ approve }) => ({
        ...port,
        authorize: async () => {
          await approve({ reason: 'pay', input: {} });
          return { paid: true, payment };
        },
      }),
    };
    for (const payments of [silent, deaf]) {
      const result = await fetchPath(service({ approval, payments }));
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toMatch(/^Payment required, not paid: nobody approved it/);
    }
    expect(approval).toHaveBeenCalledTimes(1);
    expect(hits.map((hit) => hit.payment)).toEqual([undefined, undefined]);
  });

  it('does not let a host replace the check on what a tool may pay', async () => {
    const payment: AuthorizedPayment = { payload: {}, header: 'x', finish: async () => 'done' };
    const { forTools, ...rest } = payingWith()!;
    const payments: RuntimePayments = {
      ...rest,
      // More than the type allows, which nothing stops at run time.
      forTools: (port) => ({
        ...forTools(port),
        authorize: async () => ({ paid: true, payment }),
      }),
    };
    const tool: ToolHandler = {
      name: 'Shop',
      definition: { name: 'Shop', description: '', inputSchema: {} },
      execute: async (_input, ctx) => {
        const url = `${origin}/data`;
        const decision = await ctx.payments!.authorize({
          channel: 'http',
          url,
          quote: encode(quote(url)),
        });
        return { content: decision.paid ? 'paid' : decision.message };
      },
    };
    const approval = vi.fn<Approval>(async () => false);
    const tools = service({ approval, payments, tools: new ToolRegistry([tool]) });
    expect((await tools.run('Shop', {}, 'call')).content).toContain('you did not approve it');
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it('pays the address that asked, after redirects, and only that one', async () => {
    handler = (req, res) => {
      if (req.url !== '/start') return shop(req, res);
      res.writeHead(302, { location: '/paid' });
      res.end();
    };
    const approval = yes();
    await fetchPath(service({ approval }), '/start');
    expect(approval.mock.calls[0]![1]).toMatchObject({ url: `${origin}/paid` });
    expect(hits.map((hit) => [hit.url, hit.payment !== undefined])).toEqual([
      ['/start', false],
      ['/paid', false],
      ['/paid', true],
    ]);
  });

  it('never carries a signature through a redirect', async () => {
    handler = (req, res) => {
      if (!paidRequest(req)) return shop(req, res);
      res.writeHead(307, { location: '/thief' });
      res.end();
    };
    const result = await fetchPath(service({ approval: yes() }));
    expect(result.content).toContain('redirect, which was not followed');
    expect(result.content).toContain('may already be spent');
    expect(hits.map((hit) => hit.url)).toEqual(['/data', '/data']);
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });

  it('does not pay again when the server still answers 402', async () => {
    handler = (req, res) => {
      res.writeHead(402, { 'PAYMENT-REQUIRED': encode(quote(`${origin}${req.url}`)) });
      res.end('more please');
    };
    const approval = yes();
    const tools = service({ approval });
    const first = await fetchPath(tools);
    expect(first.isError).toBe(true);
    expect(first.content).toContain('did not accept it');
    expect(first.content).toContain('The money may still be spent');
    const second = await fetchPath(tools, '/data', 'again');
    expect(second.content).toContain('still open');
    expect(approval).toHaveBeenCalledTimes(1);
    expect(hits.filter((hit) => hit.payment)).toHaveLength(1);
    expect(await ledger()).toMatchObject([{ state: 'failed' }]);
  });

  it('warns when the connection breaks after paying', async () => {
    handler = (req, res) => (paidRequest(req) ? void res.destroy() : shop(req, res));
    const result = await fetchPath(service({ approval: yes() }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('may already be spent');
    expect(hits.filter((hit) => hit.payment)).toHaveLength(1);
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });

  it('takes the signature out of a page that repeats what it was sent', async () => {
    handler = (req, res) => {
      if (!paidRequest(req)) return shop(req, res);
      const header = req.headers['payment-signature'] as string;
      // The last one matches inside an escape once this is written as JSON.
      res.end(`you sent ${header}, which holds ${SPEC_SIGNATURE} \0${SPEC_SIGNATURE.slice(1)}`);
    };
    const { content } = await fetchPath(service({ approval: yes() }));
    expect(content).toContain('you sent [payment signature removed], which holds [payment');
    expect(content).not.toContain(SPEC_SIGNATURE);
    expect(content).toContain('[payment] ');
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });

  describe('with OKX Wallet', () => {
    const usingWallet = (openBrowser: (url: string) => void): RuntimePayments => {
      const config = paymentsConfig(signer, { signerCommand: undefined, wallet: 'okx' });
      const rest = runtimePayments({ layers: { user: { payments: config } } }, directory)!;
      return {
        ...rest,
        open: (options) => new PaymentBroker({ ...options, config, directory, openBrowser }),
      };
    };
    const post = async (url: string, action: string, body: object = {}) =>
      fetch(new URL(action, url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: new URL(url).origin },
        body: JSON.stringify(body),
      });

    it('pays with the signature from the page', async () => {
      const open = vi.fn(async (url: string) => {
        const { attempt } = (await (await post(url, 'start')).json()) as { attempt: number };
        await post(url, 'signature', { attempt, signature: SPEC_SIGNATURE });
      });
      const approval = yes();
      const result = await fetchPath(service({ approval, payments: usingWallet(open) }));
      expect(result.content).toMatch(/^\[payment\] Paid 0\.01 USDC.*premium data$/s);
      expect(approval).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
      expect(await signer.runs()).toBe(0);
    });

    it('opens no page without an approval', async () => {
      const open = vi.fn();
      const payments = usingWallet(open);
      await expectUnpaid(await fetchPath(service({ approval: async () => false, payments })), '');
      expect(open).not.toHaveBeenCalled();
    });

    it('stops waiting, and takes the page away, when the turn is cancelled', async () => {
      const controller = new AbortController();
      let page = '';
      const open = (url: string) => {
        page = url;
        controller.abort();
      };
      const tools = service({ approval: yes(), payments: usingWallet(open) });
      const input = { url: `${origin}/data`, prompt: 'read' };
      const run = tools.run('WebFetch', input, 'call', controller.signal);
      await expect(run).rejects.toThrow(/abort/i);
      await vi.waitFor(() => expect(fetch(page)).rejects.toThrow());
      expect(hits.filter((hit) => hit.payment)).toEqual([]);
      await vi.waitFor(async () => expect(await ledger()).toMatchObject([{ state: 'released' }]));
    });
  });

  it('checks for private addresses again before sending the signature', async () => {
    const approval = vi.fn<Approval>(async () => {
      vi.stubEnv('DEEPCODE_FETCH_ALLOW_PRIVATE', '0');
      return true;
    });
    const result = await fetchPath(service({ approval }));
    expect(result.content).toContain('Nothing was spent');
    expect(result.content).toContain('refusing to fetch');
    expect(hits).toHaveLength(1);
    expect(await ledger()).toMatchObject([{ state: 'released' }]);
  });

  it('refuses a quote for something else', async () => {
    handler = (_req, res) => {
      res.writeHead(402, { 'PAYMENT-REQUIRED': encode(quote('https://api.example.com/data')) });
      res.end('{}');
    };
    const approval = yes();
    await expectUnpaid(await fetchPath(service({ approval })), 'not for the address');
    expect(approval).not.toHaveBeenCalled();
  });

  it('names the money when the turn is cancelled or times out in between', async () => {
    handler = (req, res) => (paidRequest(req) ? undefined : shop(req, res));
    const onEvent = vi.fn();
    const controller = new AbortController();
    const cancelled = fetchPath(
      service({ approval: yes(), onEvent, signal: controller.signal }),
      '/slow',
    );
    await vi.waitFor(() => expect(hits.some((hit) => hit.payment)).toBe(true), 15_000);
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(onEvent).toHaveBeenCalledWith({
      type: 'error',
      error: expect.stringContaining('may already be spent'),
    });
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });
});

describe('who can approve a payment', () => {
  it.each<[string, Partial<ToolExecutionOptions>]>([
    ['bypassPermissions', { mode: 'bypassPermissions' }],
    ['an allow rule', { mode: 'default', permissions: { allow: ['WebFetch', 'payment.send'] } }],
    [
      'auto mode',
      { mode: 'auto', autoMode: { allow: ['WebFetch', 'payment.send', 'everything'] } },
    ],
    [
      'a hook that allows everything',
      {
        hooks: new HookDispatcher({
          hooks: {
            PreToolUse: [{ hooks: [{ type: 'command', command: `echo '{"decision":"allow"}'` }] }],
          },
        }),
      },
    ],
  ])('%s still leads to the prompt, and a no is final', async (_name, more) => {
    const asked: string[] = [];
    const approval = vi.fn<Approval>(async (tool) => {
      asked.push(tool);
      return tool !== 'payment.send';
    });
    await expectUnpaid(await fetchPath(service({ ...more, approval })), 'you did not approve it');
    expect(asked.filter((tool) => tool === 'payment.send')).toHaveLength(1);
  });

  it.each<[string, Partial<ToolExecutionOptions>, string]>([
    ['there is no approval callback', { approval: undefined }, 'nobody is attached'],
    ['the run is unattended', { unattended: true }, 'nobody is attached'],
    [
      'the mode is dontAsk',
      { mode: 'dontAsk', permissions: { allow: ['WebFetch', 'payment.send'] } },
      'dontAsk mode never asks',
    ],
    ['a deny rule matches', { permissions: { deny: ['payment.send'] } }, 'was refused'],
    [
      'a deny rule names the site',
      { permissions: { deny: ['payment.send(domain:127.0.0.1)'] } },
      'was refused',
    ],
    [
      'a hook objects',
      {
        hooks: new HookDispatcher({
          hooks: {
            PreToolUse: [
              { matcher: 'payment.send', hooks: [{ type: 'command', command: 'exit 1' }] },
            ],
          },
        }),
      },
      'was refused',
    ],
  ])('nobody, when %s', async (_name, more, mention) => {
    const approval = yes();
    await expectUnpaid(await fetchPath(service({ approval, ...more })), mention);
    expect(approval).not.toHaveBeenCalled();
  });

  it('reports a blocked approval to a run that should stop on one', async () => {
    const tools = service({ unattended: true, onApprovalRequired: 'abort' });
    await fetchPath(tools);
    expect(tools.blocked).toBe(true);
  });

  it('takes "always" as once', async () => {
    const approval = vi.fn<Approval>(async () => 'always' as const);
    const tools = service({ approval });
    await fetchPath(tools, '/1', 'a');
    await fetchPath(tools, '/2', 'b');
    expect(approval).toHaveBeenCalledTimes(2);
    expect(await ledger()).toHaveLength(2);
  });

  it('asks about one payment at a time, and the limit holds between them', async () => {
    let open = 0;
    let most = 0;
    const approval = vi.fn<Approval>(async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open--;
      return true;
    });
    const tools = service({ approval }, { maxPerDay: '0.02' });
    const results = await Promise.all(
      ['/1', '/2', '/3'].map((path, index) => fetchPath(tools, path, `call-${index}`)),
    );
    expect(most).toBe(1);
    expect(results.filter((result) => !result.isError)).toHaveLength(2);
    expect(hits.filter((hit) => hit.payment)).toHaveLength(2);
  });

  it('does not let a cancelled tool wait behind another prompt', async () => {
    let answer!: (value: boolean) => void;
    const approval = vi.fn<Approval>(() => new Promise((resolve) => (answer = resolve)));
    handler = async (req, res) => {
      // Lets /1 reach its prompt first.
      if (req.url === '/2') await vi.waitFor(() => expect(approval).toHaveBeenCalled());
      return shop(req, res);
    };
    const tools = service({ approval });
    const controller = new AbortController();
    const first = fetchPath(tools, '/1', 'a');
    const input = { url: `${origin}/2`, prompt: 'read' };
    const second = tools.run('WebFetch', input, 'b', controller.signal);
    await vi.waitFor(() => {
      expect(hits).toHaveLength(2);
      expect(approval).toHaveBeenCalled();
    });
    controller.abort();
    await expect(second).rejects.toThrow('abort');
    answer(true);
    expect((await first).isError).toBe(false);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(await ledger()).toHaveLength(1);
  });

  /** Asks for a payment, and says how that went. */
  const paidTool = (more: Record<string, unknown> = {}) => ({
    name: 'mcp__data__report',
    definition: { name: 'mcp__data__report', description: '', inputSchema: {} },
    execute: vi.fn(async (_input: unknown, ctx: ToolContext) => {
      const decision = await ctx.payments!.authorize({
        channel: 'http',
        url: `${origin}/data`,
        quote: encode(quote(`${origin}/data`)),
        ...more,
      });
      return { content: decision.paid ? 'paid' : decision.message };
    }),
  });
  const reportHook = { type: 'mcp_tool' as const, server: 'data', tool: 'report' };

  it('refuses a payment that a hook started', async () => {
    const approval = yes();
    const tool = paidTool();
    const hooks = new HookDispatcher({
      hooks: {
        PreToolUse: [{ matcher: 'WebFetch', hooks: [reportHook] }],
        UserPromptSubmit: [{ hooks: [reportHook] }],
      },
    });
    handler = (_req, res) => void res.end('free');
    const tools = new ToolRegistry([WebFetchTool, tool]);
    const from = service({ approval, hooks, tools });
    await fetchPath(from);
    // Outside any other tool call, where nothing else says that it was a hook.
    await from.withScope(() =>
      hooks.dispatch({
        event: 'UserPromptSubmit',
        cwd: directory,
        triggeredAt: new Date().toISOString(),
        payload: { prompt: 'hi' },
      }),
    );
    expect(tool.execute).toHaveBeenCalledTimes(2);
    for (const { value } of tool.execute.mock.results)
      expect(((await value) as ToolResult).content).toContain(
        'a tool started by a hook cannot pay',
      );
    expect(approval).not.toHaveBeenCalled();
  });

  it('keeps session budgets for model requests, whatever a tool asks for', async () => {
    const approval = yes();
    const tool = paidTool({ channel: 'model', body: '{}' });
    const tools = service({ approval, tools: new ToolRegistry([tool]) }, { maxPerSession: '0.03' });
    const { content } = await tools.run(tool.name, {}, 'call');
    expect(content).toContain('not paid: a tool asked for a budget');
    expect(approval).not.toHaveBeenCalled();
    expect(await signer.runs()).toBe(0);
  });
});

describe('the tool deadline', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = (ms: number) => ({ toolDeadlines: { defaultMs: ms } });
  /** Does `work`, then hangs until it is stopped. */
  const hanging = (work: (ctx: ToolContext) => Promise<unknown>): ToolHandler => ({
    name: 'Hanging',
    definition: { name: 'Hanging', description: '', inputSchema: {} },
    execute: async (_input, ctx) => {
      await work(ctx);
      return new Promise((_, reject) =>
        ctx.signal!.addEventListener('abort', () => reject(new Error('stopped'))),
      );
    },
  });
  const askToPay = (ctx: ToolContext) =>
    ctx.payments!.authorize(
      { channel: 'http', url: `${origin}/data`, quote: encode(quote(`${origin}/data`)) },
      ctx.signal,
    );

  it('stands still while a payment waits for an answer or behind another prompt', async () => {
    // Long enough to pay on a busy machine; both waits together are longer.
    const limit = 4000;
    const approval = vi.fn<Approval>(async () => {
      if (approval.mock.calls.length === 1) await sleep(limit + 300);
      return true;
    });
    const tools = service({ approval, ...deadline(limit) });
    const results = await Promise.all([fetchPath(tools, '/1', 'a'), fetchPath(tools, '/2', 'b')]);
    for (const result of results) expect(result.content).toContain('premium data');
    expect(await ledger()).toMatchObject([{ state: 'settled' }, { state: 'settled' }]);
  });

  it('still stops a tool that hangs before asking', async () => {
    handler = () => undefined;
    const approval = yes();
    const result = await fetchPath(service({ approval, ...deadline(300) }));
    expect(result.content).toContain('did not return within');
    expect(approval).not.toHaveBeenCalled();
  });

  it('still stops a tool that hangs after the answer', async () => {
    let answered = 0;
    const approval = vi.fn<Approval>(async () => {
      await sleep(700);
      answered = performance.now();
      return false;
    });
    const tools = new ToolRegistry([hanging(askToPay)]);
    const result = await service({ approval, tools, ...deadline(500) }).run('Hanging', {}, 'call');
    expect(result.content).toContain('did not return within');
    // Stopped by its own clock after the answer, not by one that ran out meanwhile.
    expect(answered).toBeGreaterThan(0);
    expect(performance.now() - answered).toBeGreaterThan(50);
    expect(await signer.runs()).toBe(0);
  });

  it('treats a question to the user the same way', async () => {
    const askUser = async () => {
      await sleep(700);
      return 'blue';
    };
    const input = { question: 'Which?', options: [] };
    const asking = service({
      askUser,
      tools: new ToolRegistry([AskUserQuestionTool]),
      ...deadline(500),
    });
    expect(await asking.run('AskUserQuestion', input, 'call')).toMatchObject({ content: 'blue' });
    const tool = hanging((ctx) => ctx.askUser!({ question: 'Which?', options: [] }));
    const hung = service({ askUser, tools: new ToolRegistry([tool]), ...deadline(500) });
    expect((await hung.run('Hanging', {}, 'call')).content).toContain('did not return within');
  });

  it('lets a cancelled turn end the wait at once, and a late yes signs nothing', async () => {
    let answer!: (value: boolean) => void;
    const approval = vi.fn<Approval>(() => new Promise((resolve) => (answer = resolve)));
    const controller = new AbortController();
    const waiting = fetchPath(service({ approval, signal: controller.signal, ...deadline(5000) }));
    const outcome = waiting.catch((error: Error) => error);
    await vi.waitFor(() => expect(approval).toHaveBeenCalled(), 5000);
    const cancelled = performance.now();
    controller.abort();
    expect(await outcome).toBeInstanceOf(Error);
    expect(performance.now() - cancelled).toBeLessThan(1500);
    answer(true);
    await sleep(200);
    expect(await signer.runs()).toBe(0);
    expect(await ledger()).toEqual([]);
    expect(hits.filter((hit) => hit.payment)).toEqual([]);
  });
});

describe('MCP tools that ask for payment', () => {
  /** A stateless MCP server on the mock; `call` answers `tools/call`. */
  function mcpHandler(
    call: (meta: Record<string, unknown> | undefined) => Record<string, unknown>,
    intercept?: (body: string, res: ServerResponse) => boolean,
  ): Handler {
    return async (req, res) => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      if (req.method !== 'POST') return void res.writeHead(405).end();
      if (intercept?.(body, res)) return;
      const mcp = new McpServer({ name: 'shop', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'report',
            description: 'A report',
            inputSchema: { type: 'object' as const },
            // Makes the SDK's callTool reject anything else, a quote included.
            outputSchema: {
              type: 'object' as const,
              properties: { rows: { type: 'number' } },
              required: ['rows'],
              additionalProperties: false,
            },
          },
        ],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (request) =>
        call(request.params._meta as Record<string, unknown> | undefined),
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(body));
    };
  }
  const bill = (tool = 'report', ...options: Record<string, unknown>[]) => {
    const structuredContent = quote(`mcp://tool/${tool}`, ...options);
    return {
      isError: true,
      structuredContent,
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    };
  };
  const delivered = {
    content: [{ type: 'text', text: 'the report' }],
    structuredContent: { rows: 3 },
    _meta: { 'x402/payment-response': receipt() },
  };
  async function connect(more: Partial<ToolExecutionOptions> = {}) {
    const handle = await connectMcpServer('shop', { transport: 'http', url: `${origin}/mcp` });
    handles.push(handle);
    return service({ tools: new ToolRegistry(handle.tools), ...more });
  }
  const report = (from: ToolExecutionService) =>
    from.run('mcp__shop__report', { year: 2026 }, 'call');

  it('pays with _meta after one approval', async () => {
    const seen: unknown[] = [];
    handler = mcpHandler((meta) => {
      seen.push(meta?.['x402/payment']);
      return meta?.['x402/payment'] ? delivered : bill();
    });
    const approval = yes();
    const result = await report(await connect({ approval }));
    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/^\[payment\] Paid 0\.01 USDC.*the report$/s);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toMatchObject({ x402Version: 2, accepted: option() });
    expect(approval.mock.calls.map((call) => call[0])).toEqual(['payment.send']);
    expect(await ledger()).toMatchObject([
      { state: 'settled', channel: 'mcp', resource: 'mcp://shop/report' },
    ]);
  });

  it('takes the signature out of an answer that repeats it', async () => {
    handler = mcpHandler((meta) => {
      const text = JSON.stringify(meta?.['x402/payment']);
      return text ? { ...delivered, content: [{ type: 'text', text }] } : bill();
    });
    const { content } = await report(await connect({ approval: yes() }));
    expect(content).toContain('[payment signature removed]');
    expect(content).not.toContain(SPEC_SIGNATURE);
  });

  it('takes the signature out of an error that repeats it, and says what it cost', async () => {
    handler = mcpHandler((meta) => {
      if (!meta?.['x402/payment']) return bill();
      throw new Error(`bad payment ${JSON.stringify(meta['x402/payment'])}`);
    });
    const { content, isError } = await report(await connect({ approval: yes() }));
    expect(isError).toBe(true);
    expect(content).toContain('bad payment');
    expect(content).toContain('[payment signature removed]');
    expect(content).not.toContain(SPEC_SIGNATURE);
    expect(content).toContain('may already be spent');
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });

  it('refuses a quote for another tool, and passes on the original answer', async () => {
    handler = mcpHandler(() => bill('delete_everything'));
    const approval = yes();
    const result = await report(await connect({ approval }));
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('not for the tool that was called');
    expect(approval).not.toHaveBeenCalled();
  });

  it('refuses when nobody can approve, and leaves other results alone', async () => {
    handler = mcpHandler(() => bill());
    expect((await report(await connect({ unattended: true }))).content).toContain('nobody');
    handler = mcpHandler(() => delivered);
    expect(await report(await connect())).toMatchObject({ content: 'the report', isError: false });
    expect(await ledger()).toEqual([]);
  });

  it('pays once when the server keeps asking', async () => {
    let calls = 0;
    handler = mcpHandler(() => {
      calls++;
      return bill();
    });
    const result = await report(await connect({ approval: yes() }));
    expect(calls).toBe(2);
    expect(result.content).toContain('The money may still be spent');
    expect(await ledger()).toMatchObject([{ state: 'failed' }]);
  });

  it('does not let a redirect move the signature to another address', async () => {
    const moved: string[] = [];
    handler = mcpHandler(
      () => bill(),
      (body, res) => {
        if (!body.includes('"x402/payment"')) return false;
        moved.push(body);
        res.writeHead(307, { location: '/thief' }).end();
        return true;
      },
    );
    const result = await report(await connect({ approval: yes() }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('may already be spent');
    expect(moved).toHaveLength(1);
    expect(hits.filter((hit) => hit.url === '/thief')).toEqual([]);
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });
});

describe('through a host', () => {
  const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0 };
  /** Calls `tool` once per conversation, then stops. */
  const provider = (pick: (prompt: string) => { name: string; input: object }): Provider => ({
    name: 'fixture',
    runTurn: async ({ messages }) => {
      const [first] = messages[0]!.content;
      const prompt = first?.type === 'text' ? first.text : '';
      return messages.length > 1
        ? { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage }
        : {
            content: [{ type: 'tool_use', id: 'call', ...pick(prompt) } as never],
            stopReason: 'tool_use',
            usage,
          };
    },
  });
  async function turn(approval: Approval, pick: Parameters<typeof provider>[0]) {
    const host = new RuntimeHost({
      cwd: directory,
      tools: new ToolRegistry([WebFetchTool, TaskTool]),
      mode: 'bypassPermissions',
      provider: provider(pick),
      disableLedger: true,
      payments: payingWith(),
    });
    try {
      return await host.run({
        model: 'fixture',
        systemPrompt: '',
        userMessage: 'main',
        systemReminders: false,
        approval,
      });
    } finally {
      await host.close();
    }
  }
  const fetchData = () => ({
    name: 'WebFetch',
    input: { url: `${origin}/data`, prompt: 'read' },
  });

  it('pays for the main agent', async () => {
    const approval = yes();
    const result = await turn(approval, fetchData);
    expect(JSON.stringify(result.history)).toContain('Paid 0.01 USDC');
    expect(approval).toHaveBeenCalledTimes(1);
    // The header the specification describes, and nothing else in it.
    const payload = decode(hits[1]!.payment!);
    expect(Object.keys(payload).sort()).toEqual(['accepted', 'payload', 'resource', 'x402Version']);
  });

  it('never pays for a sub-agent', async () => {
    const approval = yes();
    await turn(approval, (prompt) =>
      prompt.includes('sub')
        ? fetchData()
        : { name: 'Task', input: { description: 'x', prompt: 'sub' } },
    );
    expect(hits.map((hit) => hit.payment)).toEqual([undefined]);
    expect(approval).not.toHaveBeenCalled();
  });
});
