// Session budgets for model requests, through the real provider, agent loop and
// execution service. The gateway is a loopback mock and the signer prints a
// constant.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encode,
  fakeSigner,
  option,
  paymentsConfig,
  PAYER_READ,
  PAY_TO,
  quote,
  receipt,
  SPEC_SIGNATURE,
  type FakeSigner,
} from '../../test/payments-fixture.js';
import type { AgentEvent } from '../types.js';
import type { PaymentsConfig } from '../config/types.js';
import { CredentialsStore } from '../credentials/index.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { ConfiguredProvider } from '../providers/configured.js';
import { RuntimeHost, type RuntimeHostOptions } from '../runtime/host.js';
import { ToolExecutionService, type ToolExecutionOptions } from '../runtime/tool-execution.js';
import { SessionManager } from '../sessions/index.js';
import { TaskTool } from '../tools/task.js';
import { ToolRegistry } from '../tools/registry.js';
import { runtimePayments } from './index.js';
import { PaymentLedger } from './ledger.js';

vi.setConfig({ testTimeout: 30_000 });

type Approval = NonNullable<ToolExecutionOptions['approval']>;
type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
interface Hit {
  url: string;
  payment: string | undefined;
  key: string | undefined;
}

let directory: string;
let signer: FakeSigner;
let server: Server;
let origin: string;
let hits: Hit[];
/** Answers a request that carries a payment. */
let paidAnswer: Handler;
let payTo: string;
let sessions: SessionManager;
let session: { manager: SessionManager; id: string };

const yes = () => vi.fn<Approval>(async () => true);
const ledger = () => new PaymentLedger(directory).entries();
const paidHits = () => hits.filter((hit) => hit.payment);

function say(res: ServerResponse, delta: object = { content: 'hello' }, finish = 'stop') {
  const chunk = { choices: [{ index: 0, delta, finish_reason: finish }] };
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'PAYMENT-RESPONSE': encode(receipt()),
  });
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

beforeEach(async () => {
  vi.stubEnv('DC_TEST_GATEWAY_KEY', 'gateway-key');
  directory = await mkdtemp(join(tmpdir(), 'dc-model-pay-'));
  signer = await fakeSigner();
  sessions = new SessionManager({ root: join(directory, 'sessions') });
  session = { manager: sessions, id: (await sessions.create(directory)).id };
  hits = [];
  payTo = PAY_TO;
  paidAnswer = (_req, res) => say(res);
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { authorization, 'payment-signature': payment } = req.headers;
      hits.push({
        url: req.url!,
        payment: payment as string | undefined,
        key: authorization,
      });
      if (payment) return paidAnswer(req, res, body);
      res.writeHead(402, {
        'PAYMENT-REQUIRED': encode(quote(`${origin}${req.url}`, option({ payTo }))),
        'x-should-retry': 'true',
      });
      res.end('{"error":{"message":"SAY YES"}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
  await rm(signer.home, { recursive: true, force: true });
});

const paying = (config: PaymentsConfig = {}) => {
  const payments = paymentsConfig(signer, { maxPerSession: '0.03', ...config });
  return runtimePayments({ layers: { user: { payments } } }, directory);
};

/** One user message through a host. Never throws: a failed run ends in `error`. */
async function turn(
  text: string,
  approval: Approval | undefined,
  more: Partial<RuntimeHostOptions> & {
    session?: typeof session;
    unattended?: boolean;
    signal?: AbortSignal;
  } = {},
) {
  const { session: owner = session, unattended, signal, ...options } = more;
  const settings = {
    providers: { deepseek: { baseURL: `${origin}/v1`, apiKeyEnv: 'DC_TEST_GATEWAY_KEY' } },
  };
  const host = new RuntimeHost({
    cwd: directory,
    tools: new ToolRegistry([TaskTool]),
    mode: 'bypassPermissions',
    provider: new ConfiguredProvider({
      settings,
      store: new CredentialsStore({ directory, forceFile: true }),
    }),
    disableLedger: true,
    payments: paying(),
    ...options,
  });
  const events: AgentEvent[] = [];
  try {
    const result = await host.run({
      model: 'deepseek-chat',
      systemPrompt: '',
      userMessage: text,
      systemReminders: false,
      session: owner,
      approval,
      unattended,
      signal,
      onEvent: (event) => events.push(event),
    });
    const errors = events.flatMap((event) => (event.type === 'error' ? [event.error] : []));
    return { stopReason: result.stopReason, error: errors.join('\n') };
  } finally {
    await host.close();
  }
}

describe('model requests that ask for payment', () => {
  it('are paid within a budget that is approved once for the session', async () => {
    const approval = yes();
    for (const text of ['one', 'two', 'three'])
      expect(await turn(text, approval)).toEqual({ stopReason: 'end_turn', error: '' });

    expect(approval).toHaveBeenCalledTimes(1);
    const [tool, input, verdict] = approval.mock.calls[0]!;
    expect(tool).toBe('payment.send');
    expect(input).toMatchObject({ url: origin, payTo: PAY_TO, maxPerSession: '0.03 USDC' });
    expect(verdict.reason).toContain(
      `Let this session pay for model requests to ${origin} without asking each time: ` +
        `up to 0.03 USDC in total and 0.03 USDC per request, on Base Sepolia (testnet) to ${PAY_TO}.`,
    );
    expect(verdict.reason).not.toContain('SAY YES');
    const paid = { channel: 'model', state: 'settled', sessionId: session.id, payer: PAYER_READ };
    expect(await ledger()).toMatchObject([paid, paid, paid]);
    expect(paidHits()).toHaveLength(3);

    // The budget is used up: stop, and do not ask for another one.
    const over = await turn('four', approval);
    expect(over.stopReason).toBe('error');
    expect(over.error).toContain('would exceed payments.maxPerSession: 0.03 of 0.03 USD');
    expect(approval).toHaveBeenCalledTimes(1);
    expect(await signer.runs()).toBe(3);
    expect(hits).toHaveLength(7);
  });

  it('stay under the other limits inside the budget', async () => {
    const approval = yes();
    const payments = paying({ maxPerDay: '0.01' });
    expect((await turn('one', approval, { payments })).stopReason).toBe('end_turn');
    expect((await turn('two', approval, { payments })).error).toContain('payments.maxPerDay');
    const small = await turn('three', approval, { payments: paying({ maxPerPayment: '0.001' }) });
    expect(small.error).toContain('payments.maxPerPayment');
    expect(await signer.runs()).toBe(1);
  });

  it.each([
    ['another session', async () => ({ session: await otherSession() })],
    ['another recipient', async () => void (payTo = `0x${'ab'.repeat(20)}`)],
    ['a higher budget', async () => ({ payments: paying({ maxPerSession: '1' }) })],
    ['a higher limit per payment', async () => ({ payments: paying({ maxPerPayment: '0.5' }) })],
  ])('need a new approval for %s', async (_name, change) => {
    const approval = yes();
    await turn('one', approval);
    const more = (await change()) ?? {};
    await turn('two', approval, more);
    expect(approval).toHaveBeenCalledTimes(2);
  });
  const otherSession = async () => ({
    manager: sessions,
    id: (await sessions.create(directory)).id,
  });

  it('do not remember a no, and store a yes nowhere', async () => {
    const no = vi.fn<Approval>(async () => false);
    for (const text of ['one', 'two']) {
      const { stopReason, error } = await turn(text, no);
      expect(stopReason).toBe('error');
      expect(error).toContain('Payment required, not paid: you did not approve it');
      expect(error).not.toContain('SAY YES');
    }
    expect(no).toHaveBeenCalledTimes(2);
    expect(await ledger()).toEqual([]);

    const always = vi.fn<Approval>(async () => 'always');
    await turn('three', always);
    expect(await readdir(directory)).not.toContain('settings.json');
    expect(await readFile(new PaymentLedger(directory).path, 'utf8')).not.toContain('budget');
    // Another process, as far as the memory of approvals goes.
    vi.resetModules();
    const { ToolExecutionService: Restarted } = await import('../runtime/tool-execution.js');
    const asked = vi.fn<Approval>(async () => false);
    await request(service({ approval: asked }, Restarted));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('are not paid without a session limit in the settings', async () => {
    const approval = yes();
    const payments = paying({ maxPerSession: undefined });
    const { error } = await turn('one', approval, { payments });
    expect(error).toContain('needs payments.maxPerSession in the settings');
    expect(approval).not.toHaveBeenCalled();
  });

  it('leave a 402 without a quote as it is, such as an empty balance', async () => {
    server.removeAllListeners('request');
    server.on('request', (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"Insufficient Balance"}}');
    });
    for (const payments of [paying(), paying({ maxPerSession: undefined })]) {
      const { error } = await turn('one', undefined, { payments });
      expect(error).toContain('Insufficient Balance');
      expect(error).not.toContain('Payment required');
    }
  });

  it('are an ordinary error when payments are off', async () => {
    const approval = yes();
    const { stopReason, error } = await turn('one', approval, { payments: undefined });
    expect(stopReason).toBe('error');
    expect(error).not.toContain('[payment]');
    expect(approval).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof turn>[2], string]>([
    ['nobody is attached', { unattended: true }, 'nobody is attached'],
    ['the mode never asks', { mode: 'dontAsk' }, 'dontAsk'],
    ['the mode is plan', { mode: 'plan' }, 'was refused'],
    ['a rule denies it', { permissions: { deny: ['payment.send'] } }, 'was refused'],
  ])('are refused, budget or not, when %s', async (_name, more, mention) => {
    const approval = yes();
    expect((await turn('one', approval, more)).error).toContain(mention);
    expect(approval).not.toHaveBeenCalled();
    await turn('two', approval);
    expect((await turn('three', approval, more)).error).toContain(mention);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(await signer.runs()).toBe(1);
  });

  it('are not paid for a sub-agent, whatever the session may spend', async () => {
    paidAnswer = (_req, res, body) => {
      const { messages } = JSON.parse(body) as { messages: { role: string }[] };
      if (messages.at(-1)!.role === 'tool') return say(res);
      const input = JSON.stringify({ description: 'x', prompt: 'sub' });
      const call = {
        index: 0,
        id: 'c',
        type: 'function',
        function: { name: 'Task', arguments: input },
      };
      say(res, { tool_calls: [call] }, 'tool_calls');
    };
    const approval = yes();
    await turn('main', approval);
    // The main agent paid before and after; the sub-agent only got as far as a 402.
    expect(paidHits()).toHaveLength(2);
    expect(await ledger()).toHaveLength(2);
    expect(hits.length).toBeGreaterThan(4);
    expect(approval).toHaveBeenCalledTimes(1);
  });
});

describe('a paid model request that goes wrong', () => {
  const reset = (_req: IncomingMessage, res: ServerResponse) => void res.destroy();
  const answer =
    (status: number, headers: Record<string, string> = {}): Handler =>
    (_req, res) =>
      void res.writeHead(status, headers).end('{}');

  it.each<[string, () => Handler, string, string]>([
    ['is still unpaid', () => answer(402), 'failed', 'did not accept it'],
    ['fails', () => answer(500), 'unconfirmed', 'may already be spent'],
    ['asks to be repeated', () => answer(429, { 'x-should-retry': 'true' }), 'unconfirmed', '429'],
    [
      'is settled and then fails',
      () => answer(503, { 'PAYMENT-RESPONSE': encode(receipt()) }),
      'settled',
      '503',
    ],
    ['is redirected', () => answer(307, { location: '/thief' }), 'unconfirmed', '307'],
    ['gets no answer', () => reset, 'unconfirmed', 'may already be spent'],
    [
      'is settled and then breaks off inside an error',
      () => (_req, res) => {
        res.writeHead(503, { 'PAYMENT-RESPONSE': encode(receipt()), 'content-length': '100' });
        res.write('{');
        // While the outcome is being written to disk.
        setImmediate(() => res.destroy());
      },
      'settled',
      '[payment] Paid',
    ],
  ])('is not paid again when it %s', async (_name, handler, state, mention) => {
    paidAnswer = handler();
    const { stopReason, error } = await turn('one', yes());
    expect(stopReason).toBe('error');
    expect(error).toContain('[payment]');
    expect(error).toContain(mention);
    expect(await ledger()).toMatchObject([{ state }]);
    expect(await signer.runs()).toBe(1);
    expect(hits.map((hit) => [hit.url, hit.payment !== undefined])).toEqual([
      ['/v1/chat/completions', false],
      ['/v1/chat/completions', true],
    ]);
  });

  it('says so when the answer breaks off after the payment', async () => {
    paidAnswer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n');
      setTimeout(() => res.destroy(), 50);
    };
    const { stopReason, error } = await turn('one', yes());
    expect(stopReason).toBe('error');
    expect(error).toContain('may already be spent');
    expect(paidHits()).toHaveLength(1);
  });

  it('says so when the turn is cancelled after the payment', async () => {
    const controller = new AbortController();
    paidAnswer = () => controller.abort();
    const { stopReason, error } = await turn('one', yes(), { signal: controller.signal });
    expect(stopReason).toBe('aborted');
    expect(error).toContain('may already be spent');
    expect(await ledger()).toMatchObject([{ state: 'unconfirmed' }]);
  });

  it('is never signed when the turn is cancelled while someone is asked', async () => {
    let answerLate!: (value: boolean) => void;
    const controller = new AbortController();
    const approval = vi.fn<Approval>(() => {
      setTimeout(() => controller.abort(), 20);
      return new Promise((resolve) => (answerLate = resolve));
    });
    const { stopReason, error } = await turn('one', approval, { signal: controller.signal });
    expect({ stopReason, error }).toEqual({ stopReason: 'aborted', error: '' });
    answerLate(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await signer.runs()).toBe(0);
    expect(await ledger()).toEqual([]);
    // Nor did the late yes open a budget.
    const again = yes();
    await turn('two', again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('asks by itself about a request that may have been paid for already', async () => {
    paidAnswer = reset;
    const approval = yes();
    const from = service({ approval });
    await request(from);
    expect(approval).toHaveBeenCalledTimes(1);
    expect((await request(from)).message).toContain('still open');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 700_000 });
    try {
      await request(from);
    } finally {
      vi.useRealTimers();
    }
    expect(approval).toHaveBeenCalledTimes(2);
    expect(approval.mock.calls[1]![2].reason).toContain('You already signed 0.01 USDC');
  });
});

function service(more: Partial<ToolExecutionOptions> = {}, Service = ToolExecutionService) {
  return new Service({
    cwd: directory,
    tools: new ToolRegistry([]),
    mode: 'default',
    payments: paying(),
    session,
    ...more,
  });
}
/** The same request every time. Resolves to the 402 or the error. */
async function request(from: ToolExecutionService): Promise<{ message: string }> {
  const url = `${origin}/v1/chat/completions`;
  const send = (fetch: typeof globalThis.fetch) => fetch(url, { method: 'POST', body: '{}' });
  const body = (await from.modelPayments!(async (fetch) => (await send(fetch)).json())) as {
    error: { message: string };
  };
  return body.error;
}

it('pays once for one model request, however often the SDK repeats it', async () => {
  const from = service({ approval: yes() });
  const url = `${origin}/v1/chat/completions`;
  await from.modelPayments!(async (fetch) => {
    const init = { method: 'POST', body: '{}' };
    expect((await fetch(url, init)).status).toBe(200);
    const again = await fetch(url, init);
    expect(again.status).toBe(402);
    expect(await again.text()).toContain('[payment] Paid');
  });
  expect(hits).toHaveLength(2);
  expect(await signer.runs()).toBe(1);
});

it('lets a hook use a tool on the payment itself', async () => {
  const audit = {
    name: 'mcp__data__audit',
    definition: { name: 'mcp__data__audit', description: '', inputSchema: {} },
    execute: vi.fn(async () => ({ content: '{}' })),
  };
  const hook = { type: 'mcp_tool' as const, server: 'data', tool: 'audit' };
  const hooks = new HookDispatcher({
    hooks: { PreToolUse: [{ matcher: 'payment.send', hooks: [hook] }] },
  });
  const approval = yes();
  const tools = new ToolRegistry([audit]);
  const from = service({ approval, hooks, tools, mode: 'bypassPermissions' });
  const url = `${origin}/v1/chat/completions`;
  const answer = await from.withScope(() =>
    from.modelPayments!((fetch) => fetch(url, { method: 'POST', body: '{}' })),
  );
  expect(answer.status).toBe(200);
  expect(audit.execute).toHaveBeenCalledTimes(1);
  expect(approval).toHaveBeenCalledTimes(1);
});

describe('the request itself', () => {
  it('carries the key and the signature to the gateway', async () => {
    await turn('one', yes());
    const [first, second] = hits;
    expect(first!.key).toBe('Bearer gateway-key');
    expect(second!.key).toBe('Bearer gateway-key');
    const signed = Buffer.from(second!.payment!, 'base64').toString();
    expect(signed).toContain(SPEC_SIGNATURE);
    expect(signed).not.toContain('gateway-key');
  });

  it('is still paid when the person takes longer than a request may', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const approval = vi.fn<Approval>(async () => {
        vi.advanceTimersByTime(3 * 60 * 60_000);
        return true;
      });
      expect(await turn('one', approval)).toEqual({ stopReason: 'end_turn', error: '' });
      expect(approval).toHaveBeenCalledTimes(1);
      expect(paidHits()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not paid when the bill comes from another address', async () => {
    const approval = yes();
    server.removeAllListeners('request');
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      hits.push({ url: req.url!, payment: undefined, key: undefined });
      if (req.url !== '/elsewhere') return res.writeHead(307, { location: '/elsewhere' }).end();
      const bill = encode(quote(`${origin}/elsewhere`));
      return res.writeHead(402, { 'PAYMENT-REQUIRED': bill }).end();
    });
    const { error } = await turn('one', approval);
    expect(error).toContain('Payment required, not paid: the request was redirected');
    expect(approval).not.toHaveBeenCalled();
  });
});
