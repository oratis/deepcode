// Gets a signature from the OKX Wallet browser extension.
// Docs: docs/web3-payments.md
//
// An extension only talks to pages in the user's own browser, so this serves one
// on the loopback address for as long as one payment waits. DeepCode still never
// sees a key: the wallet shows what it is about to sign and asks by itself.
//
// The address of the page holds a random token. Without it another program or
// another web page gets a 404, and nothing but this page may send a signature.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openBrowser } from '../mcp/oauth.js';
import type { PaymentAsset } from './assets.js';
import { okxPage } from './okx-page.js';
import { parseSignature, SignerError } from './signer.js';

/** Long enough to unlock the wallet, or to switch account in it. */
export const OKX_TIMEOUT_MS = 3 * 60_000;
const MAX_BODY_BYTES = 4 * 1024;

/** What the wallet is asked to sign. */
export interface ToSign {
  typedData: unknown;
  /** Whether a signature can still be used now. */
  inTime: () => boolean;
}

export interface OkxSignOptions<T extends ToSign = ToSign> {
  payer: string;
  asset: PaymentAsset;
  /** Our own words, for the page. */
  summary: string;
  /** The amount in the smallest unit, which is how a wallet may show it. */
  units: string;
  /**
   * Called when the user is ready to sign, and again if they try again, so that
   * the time they need to get there does not use up the validity.
   */
  prepare: () => T;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Tests only. */
  open?: (url: string, failed: () => void) => void;
}

/** For the answer to the page. */
class BadRequest extends Error {}

/** Resolves with the signature and what it is for: the latest from `prepare`. */
export function signWithOkxWallet<T extends ToSign>(
  options: OkxSignOptions<T>,
): Promise<T & { signature: string }> {
  const { prepare, signal } = options;
  const token = randomBytes(32).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SignerError('signing was cancelled'));
    let origin = '';
    let attempt = 0;
    let toSign: T | undefined;
    let settled = false;

    const finish = (result: (T & { signature: string }) | SignerError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      server.close();
      // The page may still be reading the last answer.
      setTimeout(() => server.closeAllConnections(), 1000).unref();
      if (result instanceof SignerError) reject(result);
      else resolve(result);
    };
    const cancel = () => finish(new SignerError('signing was cancelled'));

    /** What the page asks for. Returns the answer, or undefined for "done". */
    const act = (action: string, body: Record<string, unknown>): unknown => {
      // Connections that were open stay so for a moment. Too late for them.
      if (settled) throw new BadRequest('DeepCode is no longer waiting for this signature.');
      switch (action) {
        case 'start':
          toSign = prepare();
          return { attempt: ++attempt, typedData: toSign.typedData };
        case 'signature': {
          // An older one is for typed data that has been replaced since.
          if (!toSign || body.attempt !== attempt)
            throw new BadRequest('That signature is out of date. Please sign again.');
          let signature: string;
          try {
            signature = parseSignature(withRecoveryId(body.signature));
          } catch {
            throw new BadRequest('OKX Wallet returned something that is not a usable signature.');
          }
          if (!toSign.inTime())
            throw new BadRequest(
              'Signing took longer than the seller allows, so that signature was not used. Please sign again.',
            );
          return finish({ ...toSign, signature });
        }
        case 'cancel':
          return finish(new SignerError('you did not sign it in OKX Wallet'));
        default:
          throw new BadRequest('Unknown request.');
      }
    };

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const path = `/${token}/`;
      // A page elsewhere that points its own name at this address still says that name.
      if (`http://${req.headers.host}` !== origin || !req.url?.startsWith(path))
        return send(res, 404);
      const action = req.url.slice(path.length);
      if (req.method === 'GET' && action === '')
        return send(res, 200, okxPage(options, nonce), nonce);
      if (
        req.method !== 'POST' ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(res, 404);
      try {
        const answer = act(action, await readJson(req));
        return answer === undefined ? send(res, 204) : send(res, 200, answer as object);
      } catch (error) {
        if (!(error instanceof BadRequest)) throw error;
        return send(res, 400, { message: error.message });
      }
    };

    const server = createServer((req, res) => {
      handle(req, res).catch(() => res.destroy());
    });
    const ms = options.timeoutMs ?? OKX_TIMEOUT_MS;
    const timer = setTimeout(
      () =>
        finish(new SignerError(`nobody signed in OKX Wallet within ${Math.round(ms / 1000)} s`)),
      ms,
    );
    signal?.addEventListener('abort', cancel, { once: true });
    server.on('error', () =>
      finish(new SignerError('the page for OKX Wallet could not be served')),
    );
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (settled) return;
      const failed = () => finish(new SignerError('no browser could be opened for OKX Wallet'));
      (options.open ?? openBrowser)(`${origin}/${token}/`, failed);
    });
  });
}

/** Some wallets count from 0 where the token contract expects 27. */
function withRecoveryId(signature: unknown): string {
  if (typeof signature !== 'string') return '';
  return signature.replace(
    /^(0x[0-9a-f]{128})0([01])$/i,
    (_all, rs: string, v: string) => rs + (v === '0' ? '1b' : '1c'),
  );
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BadRequest('The request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  } catch {
    /* answered below */
  }
  throw new BadRequest('The request is not JSON.');
}

function send(res: ServerResponse, status: number, body?: string | object, nonce?: string): void {
  const html = typeof body === 'string';
  res.writeHead(status, {
    ...(body === undefined
      ? {}
      : { 'content-type': html ? 'text/html; charset=utf-8' : 'application/json' }),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` +
      (nonce
        ? `; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'`
        : ''),
    connection: 'close',
  });
  res.end(body === undefined ? undefined : html ? body : JSON.stringify(body));
}
