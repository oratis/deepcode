// Money is BigInt atomic units everywhere. Nothing here goes through `number`:
// 0.1 + 0.2 is not a rounding quirk when it decides whether a limit was reached.

import { USDC_DECIMALS } from './assets.js';

const UINT256_MAX = (1n << 256n) - 1n;

/**
 * A quote's `amount`: a plain decimal integer in atomic units.
 *
 * `BigInt()` alone is too generous — it reads `0x10`, `" 5 "` and `""`.
 */
export function parseAtomic(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value))
    return undefined;
  const atomic = BigInt(value);
  return atomic <= UINT256_MAX ? atomic : undefined;
}

/** A limit from settings, such as `"0.05"`. Undefined when it is not one. */
export function parseUsdc(value: unknown): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(0|[1-9][0-9]{0,11})(?:\.([0-9]{1,6}))?$/.exec(value);
  if (!match) return undefined;
  return BigInt(match[1]!) * 10n ** BigInt(USDC_DECIMALS) + BigInt((match[2] ?? '').padEnd(6, '0'));
}

/** Exact, never rounded: `10000n` is `0.01`, `1n` is `0.000001`. */
export function formatUsdc(atomic: bigint): string {
  const digits = atomic.toString().padStart(USDC_DECIMALS + 1, '0');
  const whole = digits.slice(0, -USDC_DECIMALS);
  const fraction = digits.slice(-USDC_DECIMALS).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
