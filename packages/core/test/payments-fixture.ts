// Shared by the payment tests. Nothing here can move money: the "signer" is a
// shell script that prints a constant, there is no key anywhere, and the
// addresses are the ones from the x402 specification's own examples.

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaymentsConfig } from '../src/config/types.js';

export const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';
/** The same, as it comes out of the settings. */
export const PAYER_READ = PAYER.toLowerCase();
export const PAY_TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
export const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
/** The signature printed in the specification. */
export const SPEC_SIGNATURE =
  '0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c';

export interface FakeSigner {
  home: string;
  command: string;
  /** How often it ran. */
  runs(): Promise<number>;
  /** The JSON it was given last. */
  input(): Promise<Record<string, unknown>>;
  env(): Promise<string>;
}

/** `body` replaces the last line, which prints the signature. */
export async function fakeSigner(body = `echo ${SPEC_SIGNATURE}`): Promise<FakeSigner> {
  const home = await mkdtemp(join(tmpdir(), 'dc-signer-'));
  const script = join(home, 'sign.sh');
  // Absolute paths: a signer runs in the user's home directory, and a test that
  // does not replace it must neither write there nor look like it never ran.
  await writeFile(
    script,
    `cat > "${home}/input.json"\necho run >> "${home}/runs"\n` +
      `{ env; echo "cwd=$(pwd -P)"; echo "args=$*"; } > "${home}/env.txt"\n${body}\n`,
  );
  const read = (name: string) => readFile(join(home, name), 'utf8').catch(() => '');
  return {
    home,
    command: `/bin/sh "${script}"`,
    runs: async () => (await read('runs')).split('\n').filter(Boolean).length,
    input: async () => JSON.parse(await read('input.json')) as Record<string, unknown>,
    env: () => read('env.txt'),
  };
}

export function paymentsConfig(signer: { command: string }, more: PaymentsConfig = {}) {
  return {
    enabled: true,
    payer: PAYER,
    signerCommand: signer.command,
    maxPerPayment: '0.05',
    maxPerDay: '1',
    ...more,
  } satisfies PaymentsConfig;
}

export function option(more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'eip155:84532',
    amount: '10000',
    asset: USDC_SEPOLIA,
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
    ...more,
  };
}

export function quote(url: string, ...options: Record<string, unknown>[]) {
  return {
    x402Version: 2,
    error: 'PAYMENT-SIGNATURE header is required',
    resource: { url, description: 'Premium data', mimeType: 'application/json' },
    accepts: options.length > 0 ? options : [option()],
  };
}

export const encode = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

export const decode = (header: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Record<string, unknown>;

export const receipt = (more: Record<string, unknown> = {}) => ({
  success: true,
  transaction: `0x${'1234567890abcdef'.repeat(4)}`,
  network: 'eip155:84532',
  payer: PAYER,
  ...more,
});
