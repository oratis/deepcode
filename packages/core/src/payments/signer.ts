// Runs the user's own signing program. DeepCode never sees a private key.
//
// The program is started directly, not through a shell, and everything that came
// from a server travels as JSON on stdin — so no part of a quote is ever part of
// a command line. It also does not start in the project directory: tools such as
// Foundry read `foundry.toml` and `.env` from there, which would let a repository
// influence how a payment is signed.

import { spawn } from 'node:child_process';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { PaymentAsset } from './assets.js';
import type { TransferAuthorization } from './x402.js';

/** Long enough to confirm on a hardware wallet. */
export const SIGNER_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 4 * 1024;

export interface SignerProgram {
  file: string;
  args: string[];
}

/** The message is ours: it never includes what the program printed. */
export class SignerError extends Error {}

/**
 * Split a command into words. Quotes and backslashes work; nothing else is
 * special, so `$HOME`, `|` and `;` are ordinary characters, as they would be
 * without a shell.
 */
export function parseSignerCommand(
  command: unknown,
  home: string = homedir(),
): SignerProgram | { problem: string } {
  if (typeof command !== 'string' || command.trim() === '') return { problem: 'is missing' };
  if (command.includes('\0')) return { problem: 'contains a NUL character' };
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote === "'") {
      if (char === "'") quote = '';
      else word += char;
    } else if (char === '\\' && i + 1 < command.length) {
      word += command[++i]!;
      started = true;
    } else if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return { problem: 'has an unclosed quote' };
  if (started) words.push(word);
  const [program = '', ...args] = words;
  const file = program.startsWith('~/') ? join(home, program.slice(2)) : program;
  // A bare name would be looked up in PATH, and a relative one in the project.
  if (!isAbsolute(file)) return { problem: 'must start with an absolute path (or ~/)' };
  return { file, args };
}

/** EIP-712 for EIP-3009 `transferWithAuthorization`, in `eth_signTypedData_v4` form. */
export function transferTypedData(asset: PaymentAsset, message: TransferAuthorization) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    domain: {
      name: asset.domainName,
      version: asset.domainVersion,
      chainId: asset.chainId,
      verifyingContract: asset.address,
    },
    message,
  };
}

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * One 65-byte ECDSA signature and nothing else on stdout. The range checks are
 * the ones USDC makes on chain; failing them here costs nothing, while failing
 * them there leaves a payment that looks sent and never settles.
 */
export function parseSignature(output: string): string {
  const signature = output.trim();
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature))
    throw new SignerError('the signer did not print a 65-byte signature');
  const r = BigInt(signature.slice(0, 66));
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130), 16);
  if (r === 0n || r >= CURVE_ORDER || s === 0n || s > CURVE_ORDER / 2n || (v !== 27 && v !== 28))
    throw new SignerError('the signer printed 65 bytes that are not a usable signature');
  return signature;
}

function signerEnv(home: string): NodeJS.ProcessEnv {
  let user = '';
  try {
    user = userInfo().username;
  } catch {
    /* no passwd entry, as in some containers */
  }
  return {
    HOME: home,
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'C.UTF-8',
    TMPDIR: tmpdir(),
    ...(user ? { USER: user, LOGNAME: user } : {}),
  };
}

export interface SignOptions {
  program: SignerProgram;
  typedData: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  home?: string;
}

export function signTypedData(options: SignOptions): Promise<string> {
  const { program, signal } = options;
  const home = options.home ?? homedir();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SignerError('signing was cancelled'));
    const posix = process.platform !== 'win32';
    const child = spawn(program.file, program.args, {
      cwd: home,
      env: signerEnv(home),
      shell: false,
      // Its own process group, so that a timeout also stops what it started.
      detached: posix,
      // stderr is dropped on purpose: wallet tools can print sensitive details.
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    let settled = false;
    const kill = () => {
      try {
        if (posix && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const finish = (error: SignerError | undefined, signature?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) {
        kill();
        child.stdout.destroy();
        reject(error);
      } else resolve(signature!);
    };
    const cancel = () => finish(new SignerError('signing was cancelled'));
    const ms = options.timeoutMs ?? SIGNER_TIMEOUT_MS;
    const timer = setTimeout(
      () => finish(new SignerError(`the signer did not answer within ${Math.round(ms / 1000)} s`)),
      ms,
    );
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', () => finish(new SignerError('the signer program could not be started')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > MAX_OUTPUT_BYTES)
        finish(new SignerError('the signer printed too much output'));
    });
    child.on('close', (code) => {
      if (code !== 0)
        return finish(new SignerError(`the signer failed (exit code ${code ?? 'none'})`));
      try {
        finish(undefined, parseSignature(output));
      } catch (error) {
        finish(error as SignerError);
      }
    });
    // A program that exits without reading stdin is judged by its exit code.
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(options.typedData));
  });
}
