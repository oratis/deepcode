// What has been spent, and what may have been.
// Plan: docs/WEB3_PAYMENTS_PLAN.md §4.4
//
// One append-only file for all projects and processes. An amount is reserved
// here before the signer runs and is only given back when we know that no
// signature left this machine. Everything else keeps counting for 24 hours,
// including payments the server calls failed and authorizations that have
// expired: a server that settles and then denies it must not be able to win back
// room under the limit.
//
// This is a spending control, so unlike the change ledger it fails closed: if it
// cannot be read or written, nothing is paid. It never holds a signature.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDirectory, syncDirectory } from '../sessions/lease.js';
import { formatUsdc, parseAtomic } from './amount.js';
import { withDirectoryLock } from './lock.js';

export const LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface Reservation {
  network: string;
  asset: string;
  /** Atomic units. */
  amount: string;
  payer: string;
  payTo: string;
  channel: 'http' | 'mcp' | 'model';
  /** Shown in history. Never includes a query string, which can hold secrets. */
  resource: string;
  /** Hash identifying "the same request". */
  request: string;
  /** Unix seconds by which any signature made for this has expired. */
  expires: number;
  sessionId?: string;
}

export type PaymentState =
  /** Reserved; the signer may have run, but nothing was sent. */
  | 'reserved'
  /** Signed and about to be sent, or sent with the outcome lost. */
  | 'signed'
  | 'settled'
  /** The server says it was not paid. It may be wrong. */
  | 'failed'
  /** Sent, and the server said nothing about settlement. */
  | 'unconfirmed'
  /** Nothing was sent. The only state that does not count. */
  | 'released';

export interface PaymentEntry extends Reservation {
  id: string;
  /** ISO 8601, when it was reserved. */
  at: string;
  state: PaymentState;
  nonce?: string;
  transaction?: string;
  reason?: string;
}

type Update =
  | { type: 'signed'; expires: number; nonce: string }
  | { type: 'settled'; transaction?: string }
  | { type: 'failed'; reason?: string }
  | { type: 'unconfirmed' }
  | { type: 'released'; reason: string };

export interface SpendingLimits {
  perDay: bigint;
  /** For all model payments of the reservation's session, however old. */
  perSession?: bigint;
}

export interface LedgerCheck {
  refusal?: string;
  /** Total of the last 24 hours, before this payment. */
  used: bigint;
  /** Total of this session's model payments, before this one. */
  usedBySession: bigint;
  /** An earlier, never confirmed payment for the same request. */
  earlier?: PaymentEntry;
}

export function paymentLedgerPath(directory: string): string {
  return join(directory, 'payments', 'ledger.jsonl');
}

export class PaymentLedger {
  readonly path: string;
  private readonly root: string;

  constructor(
    directory: string,
    private readonly now: () => number = Date.now,
  ) {
    this.root = join(directory, 'payments');
    this.path = paymentLedgerPath(directory);
  }

  /** Every payment, oldest first. Takes no lock, so it may lag by one append. */
  async entries(): Promise<PaymentEntry[]> {
    return fold(completeLines(await this.read()));
  }

  async used(): Promise<bigint> {
    return usedAt(await this.entries(), this.now());
  }

  /** The same test `reserve` makes, for refusing before anyone is asked. */
  async check(reservation: Reservation, limits: SpendingLimits): Promise<LedgerCheck> {
    return evaluate(await this.entries(), reservation, limits, this.now());
  }

  /** Test and reserve as one step, so two processes cannot both take the last of it. */
  async reserve(
    reservation: Reservation,
    limits: SpendingLimits,
  ): Promise<{ id: string } | { refusal: string }> {
    await privateDirectory(this.root);
    return withDirectoryLock(this.root, async () => {
      const { refusal } = evaluate(await this.repair(), reservation, limits, this.now());
      if (refusal) return { refusal };
      const id = `pay-${randomUUID()}`;
      await this.append({ type: 'reserve', id, ...reservation });
      return { id };
    });
  }

  async update(id: string, update: Update): Promise<void> {
    await withDirectoryLock(this.root, async () => {
      await this.repair();
      await this.append({ id, ...update });
    });
  }

  /**
   * A link in place of the file could lead to `/dev/null`, where every payment is
   * the first one, or to a file that is not ours to cut short. Opening a pipe
   * would wait for its other end, unless told not to.
   */
  private async open<T>(flags: number, use: (file: FileHandle) => Promise<T>): Promise<T> {
    // Windows has neither flag.
    const { O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
    const file = await open(this.path, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      if (!(await file.stat()).isFile()) throw new Error('the payment ledger is not a plain file');
      return await use(file);
    } finally {
      await file.close();
    }
  }

  private async read(): Promise<string> {
    try {
      return await this.open(constants.O_RDONLY, (file) => file.readFile('utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  /**
   * Under the lock: drop a last line cut short by a crash, which would otherwise
   * run into the next one. Nothing acted on it — each step waits for its line to
   * be on disk before going further.
   */
  private async repair(): Promise<PaymentEntry[]> {
    const raw = await this.read();
    const lines = completeLines(raw);
    if (lines.length !== raw.length)
      await this.open(constants.O_RDWR, (file) => file.truncate(Buffer.byteLength(lines)));
    return fold(lines);
  }

  private async append(record: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify({ v: 1, at: new Date(this.now()).toISOString(), ...record })}\n`;
    const { O_WRONLY, O_APPEND, O_CREAT } = constants;
    await this.open(O_WRONLY | O_APPEND | O_CREAT, async (file) => {
      await file.appendFile(line);
      await file.sync();
    });
    if (record.type === 'reserve') await syncDirectory(this.root);
  }
}

const completeLines = (raw: string): string => raw.slice(0, raw.lastIndexOf('\n') + 1);

/** Strict on purpose: skipping a line we cannot read would undercount spending. */
function fold(lines: string): PaymentEntry[] {
  const entries = new Map<string, PaymentEntry>();
  lines.split('\n').forEach((line, index) => {
    if (line === '') return;
    const damaged = () => new Error(`the payment ledger is damaged at line ${index + 1}`);
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw damaged();
    }
    const { v, type, id } = record;
    if (v !== 1 || typeof id !== 'string') throw damaged();
    if (type === 'reserve') {
      if (
        entries.has(id) ||
        parseAtomic(record.amount) === undefined ||
        typeof record.at !== 'string' ||
        Number.isNaN(Date.parse(record.at)) ||
        typeof record.expires !== 'number' ||
        typeof record.request !== 'string'
      )
        throw damaged();
      const { v: _version, type: _type, ...reservation } = record;
      entries.set(id, { ...(reservation as unknown as PaymentEntry), state: 'reserved' });
      return;
    }
    const entry = entries.get(id);
    if (!entry) throw damaged();
    switch (type) {
      case 'signed':
        if (typeof record.expires !== 'number') throw damaged();
        entry.state = 'signed';
        entry.expires = record.expires;
        if (typeof record.nonce === 'string') entry.nonce = record.nonce;
        return;
      case 'settled':
        entry.state = 'settled';
        if (typeof record.transaction === 'string') entry.transaction = record.transaction;
        return;
      case 'failed':
      case 'released':
        entry.state = type;
        if (typeof record.reason === 'string') entry.reason = record.reason;
        return;
      case 'unconfirmed':
        entry.state = 'unconfirmed';
        return;
      default:
        throw damaged();
    }
  });
  return [...entries.values()];
}

/**
 * A rolling day, so midnight and time zones offer no second allowance. It starts
 * when the signature expires: until then the money can still move.
 */
function usedAt(entries: PaymentEntry[], now: number): bigint {
  return total(
    entries.filter(
      ({ at, expires }) => Math.max(Date.parse(at), expires * 1000) > now - LIMIT_WINDOW_MS,
    ),
  );
}

function total(entries: PaymentEntry[]): bigint {
  return entries
    .filter((entry) => entry.state !== 'released')
    .reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
}

function evaluate(
  entries: PaymentEntry[],
  reservation: Reservation,
  limits: SpendingLimits,
  now: number,
): LedgerCheck {
  const used = usedAt(entries, now);
  const usedBySession = total(
    entries.filter(
      ({ channel, sessionId }) => channel === 'model' && sessionId === reservation.sessionId,
    ),
  );
  const earlier = entries
    .filter((entry) => entry.request === reservation.request)
    .filter((entry) => entry.state !== 'released' && entry.state !== 'settled')
    .at(-1);
  const checked = { used, usedBySession, earlier };
  if (earlier && earlier.expires * 1000 > now)
    return {
      ...checked,
      refusal:
        `a payment for this same request is still open; it can be tried again after ` +
        new Date(earlier.expires * 1000).toISOString(),
    };
  const amount = BigInt(reservation.amount);
  if (used + amount > limits.perDay)
    return {
      ...checked,
      refusal:
        `${formatUsdc(amount)} USD would exceed payments.maxPerDay: ${formatUsdc(used)} of ` +
        `${formatUsdc(limits.perDay)} USD is already used or pending in the last 24 hours`,
    };
  if (limits.perSession !== undefined && usedBySession + amount > limits.perSession)
    return {
      ...checked,
      refusal:
        `${formatUsdc(amount)} USD would exceed payments.maxPerSession: ` +
        `${formatUsdc(usedBySession)} of ${formatUsdc(limits.perSession)} USD is already used ` +
        `or pending for model requests in this session`,
    };
  return checked;
}
