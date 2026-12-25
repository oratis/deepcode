// The page and its server, with a pretend wallet. No extension, no key and no
// chain: the "wallet" returns the signature printed in the x402 specification.

import { createContext, runInContext } from 'node:vm';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { PAYER, SPEC_SIGNATURE } from '../../test/payments-fixture.js';
import { PAYMENT_ASSETS } from './assets.js';
import { signWithOkxWallet, type OkxSignOptions } from './okx-wallet.js';

const asset = PAYMENT_ASSETS.find((row) => row.network === 'eip155:196' && row.symbol === 'USDT0')!;
const summary = 'Pay 0.01 USDT0 on X Layer (REAL MONEY) to 0xabc';
const units = '10000';
const toSign = { typedData: { primaryType: 'TransferWithAuthorization' } };

/** Starts signing, and resolves once the page can be opened. */
async function start(more: Partial<OkxSignOptions> = {}) {
  let result!: Promise<{ signature: string }>;
  const prepare = vi.fn(() => ({ ...toSign, inTime: () => true }));
  const url = await new Promise<string>((resolve) => {
    result = signWithOkxWallet({
      payer: PAYER,
      asset,
      summary,
      units,
      prepare,
      open: resolve,
      ...more,
    });
    // Handled by each test; this only keeps an early failure from being "unhandled".
    result.catch(() => undefined);
  });
  const { origin } = new URL(url);
  const post = (action: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(new URL(action, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { result, prepare, url, origin, post };
}

describe('the server for OKX Wallet', () => {
  it('serves the page, hands out typed data and returns the signature', async () => {
    const { result, prepare, url, post } = await start();
    expect(new URL(url).hostname).toBe('127.0.0.1');
    const page = await fetch(url);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    const text = await page.text();
    expect(text).toContain(summary);
    expect(text).toContain('as 10000');
    expect(prepare).not.toHaveBeenCalled();

    const first = (await (await post('start')).json()) as { attempt: number };
    expect(first).toEqual({ attempt: 1, typedData: { primaryType: 'TransferWithAuthorization' } });
    expect((await post('signature', { attempt: 1, signature: SPEC_SIGNATURE })).status).toBe(204);
    expect(await result).toMatchObject({ ...toSign, signature: SPEC_SIGNATURE });
    await vi.waitFor(() => expect(fetch(url)).rejects.toThrow());
  });

  it('accepts a signature that counts its recovery id from 0', async () => {
    const { result, post } = await start();
    await post('start');
    const signature = SPEC_SIGNATURE.slice(0, -2) + '01';
    await post('signature', { attempt: 1, signature });
    expect(await result).toMatchObject({ ...toSign, signature: SPEC_SIGNATURE });
  });

  it('takes a signature for the latest typed data only, and a usable one', async () => {
    const { result, post } = await start();
    const send = async (body: object) => {
      const answer = await post('signature', body);
      return [answer.status, ((await answer.json()) as { message: string }).message];
    };
    const signature = SPEC_SIGNATURE;
    expect(await send({ signature })).toEqual([400, expect.stringContaining('out of date')]);
    expect(await send({ attempt: 0, signature })).toEqual([400, expect.any(String)]);
    await post('start');
    await post('start');
    expect(await send({ attempt: 1, signature })).toEqual([400, expect.any(String)]);
    for (const bad of [undefined, 7, '0x', `0x${'00'.repeat(65)}`])
      expect(await send({ attempt: 2, signature: bad })).toEqual([
        400,
        expect.stringContaining('not a usable signature'),
      ]);
    await post('signature', { attempt: 2, signature });
    expect(await result).toMatchObject({ signature });
  });

  it('asks again when the signature came too late to be used', async () => {
    let late = true;
    const { result, post } = await start({ prepare: () => ({ ...toSign, inTime: () => !late }) });
    await post('start');
    const answer = await post('signature', { attempt: 1, signature: SPEC_SIGNATURE });
    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain('Signing took longer than the seller allows');
    late = false;
    await post('start');
    await post('signature', { attempt: 2, signature: SPEC_SIGNATURE });
    expect(await result).toMatchObject({ signature: SPEC_SIGNATURE });
  });

  it('does nothing more for a connection that outlives the signing', async () => {
    const { result, prepare, url, origin, post } = await start();
    const { port } = new URL(origin);
    // Open before the end, and used after it.
    const socket = connect(Number(port), '127.0.0.1');
    await once(socket, 'connect');
    await post('start');
    await post('signature', { attempt: 1, signature: SPEC_SIGNATURE });
    await result;
    const path = `${new URL(url).pathname}start`;
    socket.write(
      `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
    );
    const [answer] = (await once(socket, 'data')) as [Buffer];
    expect(answer.toString()).toMatch(/^HTTP\/1\.1 400 .*no longer waiting/s);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('answers nobody but its own page', async () => {
    const { result, prepare, url, origin, post } = await start();
    const token = new URL(url).pathname;
    expect(token).toMatch(/^\/[0-9a-f]{64}\/$/);
    const other = `/${'0'.repeat(64)}/`;
    expect((await fetch(origin)).status).toBe(404);
    expect((await fetch(origin + other)).status).toBe(404);
    // Another web page, or a form on one, that somehow learned the address.
    expect((await post('start', {}, { origin: 'https://evil.example' })).status).toBe(404);
    expect((await post('start', {}, { origin: 'null' })).status).toBe(404);
    expect((await post('start', {}, { 'content-type': 'text/plain' })).status).toBe(404);
    // A name of theirs that points here.
    const rebound = await new Promise<number | undefined>((resolve, reject) => {
      const { port } = new URL(origin);
      httpRequest(
        { host: '127.0.0.1', port, path: token, headers: { host: `evil.example:${port}` } },
        (res) => resolve(res.resume().statusCode),
      )
        .on('error', reject)
        .end();
    });
    expect(rebound).toBe(404);
    expect((await post('start', 'x'.repeat(5000))).status).toBe(400);
    expect((await post('start', 'not json')).status).toBe(400);
    expect((await post('nonsense')).status).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
    await post('cancel');
    await expect(result).rejects.toThrow('you did not sign it in OKX Wallet');
  });

  it('ends when the turn is cancelled, when nobody signs, and without a browser', async () => {
    const controller = new AbortController();
    const cancelled = await start({ signal: controller.signal });
    controller.abort();
    await expect(cancelled.result).rejects.toThrow('signing was cancelled');
    await vi.waitFor(() => expect(fetch(cancelled.url)).rejects.toThrow());

    const forgotten = await start({ timeoutMs: 50 });
    await expect(forgotten.result).rejects.toThrow('nobody signed in OKX Wallet within');

    const prepare = () => ({ ...toSign, inTime: () => true });
    const options = { payer: PAYER, asset, summary, units, prepare };
    await expect(
      signWithOkxWallet({ ...options, open: (_url, failed) => failed() }),
    ).rejects.toThrow('no browser could be opened');
    await expect(signWithOkxWallet({ ...options, signal: AbortSignal.abort() })).rejects.toThrow(
      'signing was cancelled',
    );
  });
});

type Rpc = (request: { method: string; params?: unknown[] }) => Promise<unknown>;

/** Runs the script of the page the way a browser would, with just enough of one. */
async function openPage(url: string, wallet: { request: Rpc } | undefined, announce = false) {
  const html = await (await fetch(url)).text();
  const script = /<script nonce="[0-9a-f]+">([\s\S]*)<\/script>/.exec(html)![1]!;
  const data = /data-payment="([^"]*)"/.exec(html)![1]!;
  const payment = data.replace(/&#(\d+);/g, (_all, code: string) =>
    String.fromCharCode(Number(code)),
  );
  const element = () => ({
    disabled: false,
    textContent: '',
    dataset: { payment },
    click: async () => undefined as unknown,
    addEventListener(_type: string, listener: () => Promise<unknown>) {
      this.click = listener;
    },
  });
  const elements = {
    payment: element(),
    sign: element(),
    cancel: element(),
    status: element(),
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const window = {
    okxwallet: announce ? undefined : wallet,
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    dispatchEvent: ({ type }: Event) => {
      if (type !== 'eip6963:requestProvider' || !announce) return;
      const announced = (rdns: string, provider: unknown) =>
        listeners.get('eip6963:announceProvider')!({ detail: { info: { rdns }, provider } });
      announced('com.okex.wallet', wallet);
      announced('io.metamask', { request: () => Promise.reject(new Error('wrong wallet')) });
    },
  };
  const { origin } = new URL(url);
  const context = {
    window,
    Event,
    document: { getElementById: (id: keyof typeof elements) => elements[id] },
    fetch: (action: string, init: RequestInit) =>
      fetch(new URL(action, url), { ...init, headers: { ...init.headers, origin } }),
  };
  runInContext(script, createContext(context));
  return elements;
}

function pretendWallet(answers: Partial<Record<string, (params: unknown[]) => unknown>> = {}) {
  const request = vi.fn<Rpc>(async ({ method, params = [] }) => {
    const answer = answers[method];
    if (answer) return answer(params);
    if (method === 'eth_requestAccounts') return [PAYER.toLowerCase()];
    if (method === 'eth_signTypedData_v4') return SPEC_SIGNATURE;
    return null;
  });
  return { request, methods: () => request.mock.calls.map(([call]) => call.method) };
}
const fail =
  (code: number, message = 'no') =>
  () => {
    throw Object.assign(new Error(message), { code });
  };

describe('the page for OKX Wallet', () => {
  it.each([false, true])('asks the wallet to sign (announced: %s)', async (announce) => {
    const { result, url } = await start();
    const wallet = pretendWallet();
    const page = await openPage(url, wallet, announce);
    expect(wallet.request).not.toHaveBeenCalled();
    await page.sign.click();
    expect(await result).toMatchObject({ ...toSign, signature: SPEC_SIGNATURE });
    expect(page.status.textContent).toContain('Signed');
    expect(wallet.request.mock.calls.map(([call]) => call)).toEqual([
      { method: 'eth_requestAccounts' },
      { method: 'wallet_switchEthereumChain', params: [{ chainId: '0xc4' }] },
      {
        method: 'eth_signTypedData_v4',
        params: [PAYER, '{"primaryType":"TransferWithAuthorization"}'],
      },
    ]);
  });

  it('adds a network that the wallet does not have, and then selects it', async () => {
    const { result, url } = await start();
    let added = false;
    const wallet = pretendWallet({
      wallet_switchEthereumChain: () => (added ? null : fail(4902)()),
      wallet_addEthereumChain: () => ((added = true), null),
    });
    await (await openPage(url, wallet)).sign.click();
    await result;
    expect(wallet.methods()).toEqual([
      'eth_requestAccounts',
      'wallet_switchEthereumChain',
      'wallet_addEthereumChain',
      'wallet_switchEthereumChain',
      'eth_signTypedData_v4',
    ]);
    expect(wallet.request).toHaveBeenCalledWith({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: '0xc4',
          chainName: 'X Layer',
          rpcUrls: ['https://rpc.xlayer.tech'],
          blockExplorerUrls: ['https://www.okx.com/web3/explorer/xlayer'],
          nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
        },
      ],
    });
  });

  it('knows the payer in the XKO form, and refuses another account', async () => {
    const { result, prepare, url } = await start();
    let account = `XKO${'ab'.repeat(20)}`;
    const wallet = pretendWallet({ eth_requestAccounts: () => [account] });
    const page = await openPage(url, wallet);
    await page.sign.click();
    expect(page.status.textContent).toContain(`Switch it to ${PAYER}`);
    expect(prepare).not.toHaveBeenCalled();
    expect(wallet.methods()).toEqual(['eth_requestAccounts']);
    account = PAYER.replace('0x', 'XKO');
    await page.sign.click();
    expect(await result).toMatchObject({ ...toSign, signature: SPEC_SIGNATURE });
  });

  it('can be used again after a no in the wallet, with new typed data', async () => {
    const { result, prepare, url } = await start();
    let no = true;
    const wallet = pretendWallet({
      eth_signTypedData_v4: () => (no ? fail(4001)() : SPEC_SIGNATURE),
    });
    const page = await openPage(url, wallet);
    await page.sign.click();
    expect(page.status.textContent).toContain('You declined in OKX Wallet');
    expect(page.sign.disabled).toBe(false);
    no = false;
    await page.sign.click();
    expect(await result).toMatchObject({ ...toSign, signature: SPEC_SIGNATURE });
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('says what is wrong without a wallet, and can give up', async () => {
    const { result, url } = await start();
    const page = await openPage(url, undefined);
    await page.sign.click();
    expect(page.status.textContent).toContain('OKX Wallet was not found');
    await page.cancel.click();
    expect(page.status.textContent).toContain('Nothing was signed');
    await expect(result).rejects.toThrow('you did not sign it');
    // DeepCode has moved on, and the page finds out.
    await vi.waitFor(async () => {
      await page.cancel.click();
      expect(page.status.textContent).toContain('no longer waiting');
    });
  });

  it('does not claim to know what became of a payment signed in another tab', async () => {
    const { result, url } = await start();
    const forgotten = await openPage(url, pretendWallet());
    await (await openPage(url, pretendWallet())).sign.click();
    await result;
    await forgotten.cancel.click();
    expect(forgotten.status.textContent).toContain('no longer waiting');
    expect(forgotten.status.textContent).not.toMatch(/nothing was s/i);
  });
});
