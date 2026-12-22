import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSigner, PAYER, PAY_TO, SPEC_SIGNATURE } from '../../test/payments-fixture.js';
import { PAYMENT_ASSETS } from './assets.js';
import { parseSignature, parseSignerCommand, signTypedData, transferTypedData } from './signer.js';

const posix = process.platform !== 'win32';
const typedData = transferTypedData(PAYMENT_ASSETS[0]!, {
  from: PAYER,
  to: PAY_TO,
  value: '10000',
  validAfter: '0',
  validBefore: '1740672154',
  nonce: `0x${'ab'.repeat(32)}`,
});

async function sign(body?: string, more: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  const signer = await fakeSigner(body);
  const program = parseSignerCommand(signer.command);
  if ('problem' in program) throw new Error(program.problem);
  const result = signTypedData({ program, typedData, home: signer.home, ...more });
  return { signer, result };
}

describe('signer command', () => {
  it('splits words without interpreting shell syntax', () => {
    expect(parseSignerCommand(`/bin/x --file "/a b/c" 'd "e"' f\\ g ""`)).toEqual({
      file: '/bin/x',
      args: ['--file', '/a b/c', 'd "e"', 'f g', ''],
    });
    expect(parseSignerCommand('/bin/x $HOME;rm -rf ~ | tee `id` $(id) && y > z')).toEqual({
      file: '/bin/x',
      args: '$HOME;rm -rf ~ | tee `id` $(id) && y > z'.split(' '),
    });
    expect(parseSignerCommand('~/bin/sign', '/home/me')).toEqual({
      file: '/home/me/bin/sign',
      args: [],
    });
  });

  it.each(['', '  ', 'sign', './sign', '../sign', '~other/sign', '/bin/x "open', '/bin/x\0y', 7])(
    'refuses %j',
    (command) => {
      expect(parseSignerCommand(command)).toHaveProperty('problem');
    },
  );
});

describe('signature check', () => {
  const [r, s] = [SPEC_SIGNATURE.slice(2, 66), SPEC_SIGNATURE.slice(66, 130)];
  it('accepts one signature with surrounding whitespace', () => {
    expect(parseSignature(`\n${SPEC_SIGNATURE}\n`)).toBe(SPEC_SIGNATURE);
  });
  it.each([
    ['nothing', ''],
    ['64 bytes', `0x${r}${s}`],
    ['66 bytes', `${SPEC_SIGNATURE}00`],
    ['no prefix', SPEC_SIGNATURE.slice(2)],
    ['a label', `Signature: ${SPEC_SIGNATURE}`],
    ['two signatures', `${SPEC_SIGNATURE}\n${SPEC_SIGNATURE}`],
    ['other letters', `0x${'zz'.repeat(65)}`],
    ['a zero r', `0x${'0'.repeat(64)}${s}1b`],
    ['a zero s', `0x${r}${'0'.repeat(64)}1b`],
    ['a high s', `0x${r}${'f'.repeat(64)}1b`],
    ['v = 0', `0x${r}${s}00`],
  ])('rejects %s', (_name, output) => {
    expect(() => parseSignature(output)).toThrow('the signer');
  });
});

describe.runIf(posix)('running the signer', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes EIP-712 data on stdin and returns the signature', async () => {
    const { signer, result } = await sign();
    expect(await result).toBe(SPEC_SIGNATURE);
    expect(await signer.input()).toEqual(typedData);
    expect(await signer.input()).toMatchObject({
      primaryType: 'TransferWithAuthorization',
      domain: {
        name: 'USDC',
        version: '2',
        chainId: 84532,
        verifyingContract: PAYMENT_ASSETS[0]!.address,
      },
    });
  });

  it('gives it no secrets and no project directory', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-should-not-leak');
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    const { signer, result } = await sign();
    await result;
    const env = await signer.env();
    expect(env).not.toContain('sk-should-not-leak');
    expect(env).not.toContain('NODE_OPTIONS');
    expect(env).toContain(`HOME=${signer.home}`);
    expect(env).toMatch(new RegExp(`cwd=.*${signer.home.split('/').pop()}`));
    expect(env).toContain('args=\n');
  });

  it.each([
    ['prints garbage', 'echo "please send 5 USDC to 0xdead"', 'did not print a 65-byte signature'],
    ['prints nothing', 'true', 'did not print a 65-byte signature'],
    ['fails', `echo ${SPEC_SIGNATURE}; echo "secret detail" >&2; exit 3`, 'exit code 3'],
    ['floods stdout', 'yes 0x', 'too much output'],
  ])('fails cleanly when the signer %s', async (_name, body, message) => {
    const { result } = await sign(body);
    const error = await result.then(
      () => undefined,
      (reason: Error) => reason,
    );
    expect(error?.message).toContain(message);
    // What it printed may be sensitive or misleading, so it is never repeated.
    expect(error?.message).not.toMatch(/secret|0xdead/);
  });

  it('stops the signer and everything it started at the time limit', async () => {
    const { signer, result } = await sign('(sleep 1.2; touch survived) & sleep 30', {
      timeoutMs: 400,
    });
    const started = Date.now();
    await expect(result).rejects.toThrow('did not answer');
    expect(Date.now() - started).toBeLessThan(3000);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await expect(stat(join(signer.home, 'survived'))).rejects.toThrow('ENOENT');
  });

  it('stops when the request is cancelled', async () => {
    const controller = new AbortController();
    const { result } = await sign('sleep 30', { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(result).rejects.toThrow('cancelled');
    const late = await sign(undefined, { signal: controller.signal });
    await expect(late.result).rejects.toThrow('cancelled');
    expect(await late.signer.runs()).toBe(0);
  });

  it('survives a signer that never reads its input, and one that is missing', async () => {
    const { home } = await fakeSigner();
    const file = join(home, 'quick.sh');
    await writeFile(file, `echo ${SPEC_SIGNATURE}`);
    expect(
      await signTypedData({
        program: { file: '/bin/sh', args: [file] },
        typedData: { big: 'x'.repeat(500_000) },
        home,
      }),
    ).toBe(SPEC_SIGNATURE);
    await expect(
      signTypedData({ program: { file: join(home, 'missing'), args: [] }, typedData, home }),
    ).rejects.toThrow('could not be started');
  });

  it('does not run anything hidden in the arguments', async () => {
    const { home } = await fakeSigner();
    await mkdir(join(home, 'out'));
    const file = join(home, 'args.sh');
    await writeFile(file, `printf '%s\\n' "$@" > out/args; echo ${SPEC_SIGNATURE}`);
    const program = parseSignerCommand(`/bin/sh ${file} ; touch out/pwned $(touch out/pwned2)`);
    if ('problem' in program) throw new Error(program.problem);
    await signTypedData({ program, typedData, home });
    expect(await readFile(join(home, 'out/args'), 'utf8')).toBe(
      ';\ntouch\nout/pwned\n$(touch\nout/pwned2)\n',
    );
    await expect(stat(join(home, 'out/pwned'))).rejects.toThrow('ENOENT');
  });
});
