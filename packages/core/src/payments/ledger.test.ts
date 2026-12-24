import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PAYER, PAY_TO, USDC_SEPOLIA } from '../../test/payments-fixture.js';
import { LIMIT_WINDOW_MS, PaymentLedger, type Reservation } from './ledger.js';
import { withDirectoryLock } from './lock.js';

let directory: string;
let now: number;
let ledger: PaymentLedger;
const limits = { perDay: 100_000n };
const reservation = (more: Partial<Reservation> = {}): Reservation => ({
  network: 'eip155:84532',
  asset: USDC_SEPOLIA,
  amount: '40000',
  payer: PAYER,
  payTo: PAY_TO,
  channel: 'http',
  resource: 'https://api.example.com/data',
  request: 'a'.repeat(64),
  expires: Math.floor(now / 1000) + 60,
  ...more,
});
const other = (n: number) => reservation({ request: String(n).repeat(64) });
async function reserve(value: Reservation): Promise<string> {
  const result = await ledger.reserve(value, limits);
  if ('refusal' in result) throw new Error(result.refusal);
  return result.id;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dc-ledger-'));
  now = Date.parse('2026-06-01T12:00:00Z');
  ledger = new PaymentLedger(directory, () => now);
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe('payment ledger', () => {
  it('counts a reservation at once and gives back only what was never sent', async () => {
    const first = await reserve(other(1));
    expect(await ledger.used()).toBe(40_000n);
    await ledger.update(first, { type: 'released', reason: 'not sent' });
    expect(await ledger.used()).toBe(0n);

    const outcomes = [{ type: 'failed' }, { type: 'unconfirmed' }] as const;
    for (const [index, outcome] of outcomes.entries()) {
      const id = await reserve(other(index + 2));
      await ledger.update(id, { type: 'signed', expires: 1, nonce: '0x1' });
      await ledger.update(id, outcome);
    }
    // Refused by the server and expired, and still counted.
    now += 3_600_000;
    expect(await ledger.used()).toBe(80_000n);
    expect(await ledger.reserve(other(4), limits)).toHaveProperty('refusal');
    now += LIMIT_WINDOW_MS;
    expect(await ledger.used()).toBe(0n);
  });

  it('holds one session to its limit for model requests, however long it lasts', async () => {
    const session = { perDay: 1_000_000n, perSession: 100_000n };
    const model = (request: string, more: Partial<Reservation> = {}) =>
      ledger.reserve(
        reservation({ channel: 'model', sessionId: 'one', request, ...more }),
        session,
      );
    expect(await model('a')).toHaveProperty('id');
    // Neither a tool's payment nor another session's uses it up.
    expect(await model('b', { channel: 'http' })).toHaveProperty('id');
    expect(await model('c', { sessionId: 'two' })).toHaveProperty('id');
    now += 3 * LIMIT_WINDOW_MS;
    const last = await Promise.all([model('d'), model('e'), model('f')]);
    expect(last.filter((result) => 'id' in result)).toHaveLength(1);
    const [refused] = last.filter((result) => 'refusal' in result);
    expect(refused).toMatchObject({ refusal: expect.stringContaining('payments.maxPerSession') });
    expect(await model('g', { amount: '20000' })).toHaveProperty('id');
    expect(await model('h', { amount: '1' })).toHaveProperty('refusal');
  });

  it('allows exactly the daily limit and explains a refusal', async () => {
    await reserve(other(1));
    await reserve(reservation({ amount: '60000', request: 'b' }));
    const result = await ledger.reserve(reservation({ amount: '1', request: 'c' }), limits);
    expect(result).toHaveProperty('refusal');
    expect((result as { refusal: string }).refusal).toContain('0.1 of 0.1 USD');
  });

  it('counts a payment for a day from the last moment it can move money', async () => {
    const late = await reserve(reservation({ expires: now / 1000 + 600 }));
    await ledger.update(late, { type: 'settled' });
    now += LIMIT_WINDOW_MS + 599_000;
    expect(await ledger.used()).toBe(40_000n);
    now += 1_000;
    expect(await ledger.used()).toBe(0n);
  });

  it('refuses a link in place of the file', async () => {
    await reserve(other(1));
    const elsewhere = join(directory, 'elsewhere');
    await writeFile(elsewhere, 'no newline at the end');
    for (const target of ['/dev/null', elsewhere]) {
      await rm(ledger.path);
      await symlink(target, ledger.path);
      await expect(reserve(other(2))).rejects.toThrow();
      await expect(ledger.used()).rejects.toThrow();
    }
    expect(await readFile(elsewhere, 'utf8')).toBe('no newline at the end');
  });

  it.skipIf(process.platform === 'win32')('refuses a pipe instead of waiting for it', async () => {
    await reserve(other(1));
    await rm(ledger.path);
    execFileSync('mkfifo', [ledger.path]);
    await expect(reserve(other(2))).rejects.toThrow();
    await expect(ledger.used()).rejects.toThrow('not a plain file');
  });

  it('does not lose precision above 2^53', async () => {
    const big = { perDay: 9_007_199_254_740_993n };
    const huge = reservation({ amount: '9007199254740992', request: 'x' });
    expect(await ledger.reserve(huge, big)).toHaveProperty('id');
    const one = (request: string) => ledger.reserve(reservation({ amount: '1', request }), big);
    expect(await one('y')).toHaveProperty('id');
    expect(await one('z')).toHaveProperty('refusal');
  });

  it('refuses the same request while an earlier signature for it is alive', async () => {
    const id = await reserve(reservation());
    expect(await ledger.reserve(reservation(), limits)).toHaveProperty('refusal');
    await ledger.update(id, { type: 'signed', expires: now / 1000 + 60, nonce: '0x1' });
    await ledger.update(id, { type: 'failed' });
    expect((await ledger.check(reservation(), limits)).refusal).toContain('still open');
    now += 61_000;
    const later = await ledger.check(reservation(), limits);
    expect(later.refusal).toBeUndefined();
    expect(later.earlier?.id).toBe(id);
    await ledger.update(id, { type: 'settled' });
    expect((await ledger.check(reservation(), limits)).earlier).toBeUndefined();
  });

  it('is private and holds no signature', async () => {
    const id = await reserve(reservation({ sessionId: 's1' }));
    await ledger.update(id, { type: 'signed', expires: 5, nonce: '0xabc' });
    expect((await stat(dirname(ledger.path))).mode & 0o777).toBe(0o700);
    expect((await stat(ledger.path)).mode & 0o777).toBe(0o600);
    expect(await readFile(ledger.path, 'utf8')).not.toMatch(/signature|0x[0-9a-f]{130}/i);
    expect(await ledger.entries()).toMatchObject([
      { id, state: 'signed', expires: 5, nonce: '0xabc', sessionId: 's1' },
    ]);
    expect(await readdir(dirname(ledger.path))).toEqual(['ledger.jsonl']);
  });

  it('drops a last line cut short by a crash and keeps the rest', async () => {
    await reserve(other(1));
    await appendFile(ledger.path, '{"v":1,"type":"reserve","amount":"99');
    expect(await ledger.used()).toBe(40_000n);
    await reserve(other(2));
    expect(await ledger.entries()).toHaveLength(2);
  });

  it.each([
    ['damaged', 'not json'],
    ['from a newer version', '{"v":2,"type":"reserve","id":"x"}'],
    ['of an unknown kind', '{"v":1,"type":"refund","id":"x"}'],
    ['with a negative amount', '{"v":1,"type":"reserve","id":"x","amount":"-5"}'],
    ['for an unknown payment', '{"v":1,"type":"released","id":"x"}'],
  ])('pays nothing when a line is %s', async (_name, line) => {
    await reserve(other(1));
    await appendFile(ledger.path, `${line}\n`);
    await expect(ledger.reserve(other(2), limits)).rejects.toThrow('damaged at line 2');
    await expect(ledger.check(other(2), limits)).rejects.toThrow('damaged');
  });
});

/** Run the real ledger in other processes, compiled the way journal.test.ts does. */
async function compiled(): Promise<string> {
  const out = join(directory, 'compiled');
  for (const name of [
    'payments/ledger',
    'payments/lock',
    'payments/amount',
    'payments/assets',
    'sessions/lease',
    'sessions/storage',
  ]) {
    const source = await readFile(new URL(`../${name}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    });
    await mkdir(dirname(join(out, name)), { recursive: true });
    await writeFile(join(out, `${name}.js`), outputText);
  }
  await writeFile(join(out, 'package.json'), '{"type":"module"}');
  return out;
}
const run = (out: string, script: string) =>
  spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: out,
    stdio: ['ignore', 'pipe', 'inherit'],
  });

describe('across processes', () => {
  it('never lets two of them take the same allowance', { timeout: 30_000 }, async () => {
    const out = await compiled();
    const children = Array.from({ length: 4 }, (_, child) =>
      run(
        out,
        `import { PaymentLedger } from './payments/ledger.js';
         const ledger = new PaymentLedger(${JSON.stringify(directory)});
         const base = ${JSON.stringify(reservation({ amount: '10000' }))};
         const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
           ledger.reserve({ ...base, request: '${child}-' + i }, { perDay: 100000n })));
         process.stdout.write(String(results.filter((r) => 'id' in r).length));`,
      ),
    );
    const counts = await Promise.all(
      children.map(async (child) => {
        let output = '';
        child.stdout.on('data', (chunk) => (output += String(chunk)));
        const [code] = (await once(child, 'close')) as [number];
        expect(code).toBe(0);
        return Number(output);
      }),
    );
    // Twenty attempts at 0.01 against a limit of 0.1.
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(10);
    const real = new PaymentLedger(directory);
    expect(await real.used()).toBe(100_000n);
    expect(await real.entries()).toHaveLength(10);
  });

  it('takes over the lock of a process that was killed', { timeout: 30_000 }, async () => {
    const out = await compiled();
    const root = join(directory, 'payments');
    await mkdir(root, { mode: 0o700 });
    const child = run(
      out,
      `import { withDirectoryLock } from './payments/lock.js';
       await withDirectoryLock(${JSON.stringify(root)}, () => {
         process.stdout.write('held');
         return new Promise(() => setInterval(() => {}, 1000));
       });`,
    );
    await once(child.stdout, 'data');
    await expect(withDirectoryLock(root, async () => 'no', 150)).rejects.toThrow('locked');
    child.kill('SIGKILL');
    await once(child, 'close');
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withDirectoryLock(root, async () => {
          most = Math.max(most, ++inside);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inside--;
        }),
      ),
    );
    expect(most).toBe(1);
  });
});
