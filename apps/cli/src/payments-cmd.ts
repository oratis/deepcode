// `deepcode payments [status|history]` — what may be spent and what was.
// Docs: docs/web3-payments.md
//
// Read-only. It shows the signer's path but not its arguments, which may name a
// password file, and nothing here could show a signature: none is ever stored.

import {
  formatUsdc,
  loadSettings,
  paymentAsset,
  PaymentLedger,
  resolvePaymentPolicy,
  type PaymentEntry,
  type PaymentState,
} from '@deepcode/core';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import type { Writable } from 'node:stream';

export interface PaymentsCmdDeps {
  cwd: string;
  /** DeepCode data directory. */
  directory: string;
  output: Writable;
  errOutput: Writable;
  json?: boolean;
}

const STATES: Record<PaymentState, string> = {
  reserved: 'interrupted before sending; still counts toward the limit',
  signed: 'signed; outcome unknown, may be spent',
  settled: 'paid, according to the server',
  failed: 'the server says it was not paid; may still be spent',
  unconfirmed: 'sent; the server did not confirm it, may be spent',
  released: 'not sent; nothing was spent',
};

export async function runPaymentsCommand(args: string[], deps: PaymentsCmdDeps): Promise<number> {
  const [sub = 'status', count = '20', ...rest] = args;
  try {
    if (sub === 'status' && args.length <= 1) return await status(deps);
    if (sub === 'history' && /^[1-9]\d{0,5}$/.test(count) && rest.length === 0)
      return await history(Number(count), deps);
  } catch (error) {
    deps.errOutput.write(`Cannot read payments: ${(error as Error).message}\n`);
    return 1;
  }
  deps.errOutput.write(
    'Usage: deepcode payments <subcommand> [--json]\n\n' +
      '  status             Settings, limits and what is used of them (default)\n' +
      '  history [count]    The latest payments (default 20)\n',
  );
  return 2;
}

async function status({ cwd, directory, output, json }: PaymentsCmdDeps): Promise<number> {
  // The user layer only, as when paying: see runtimePayments().
  const config = (await loadSettings({ cwd, directory })).layers.user?.payments;
  const enabled = config?.enabled === true;
  const resolved = resolvePaymentPolicy(config);
  const policy = resolved.ok ? resolved.policy : undefined;
  const problems = resolved.ok || !enabled ? [] : [...resolved.problems];
  const program = policy && 'file' in policy.signer ? policy.signer.file : undefined;
  if (program)
    await access(program, constants.X_OK).catch(() =>
      problems.push(`${program} is not an executable file`),
    );
  const ledger = new PaymentLedger(directory);
  const used = await ledger.used();
  const unsettled = (await ledger.entries()).filter(
    ({ state }) => state !== 'settled' && state !== 'released',
  ).length;
  const left = policy && policy.maxPerDay > used ? policy.maxPerDay - used : 0n;

  if (json) {
    const report = {
      enabled,
      ready: enabled && problems.length === 0,
      problems,
      networks: policy?.assets.map(({ network, networkName, testnet, symbol }) => ({
        network,
        name: networkName,
        testnet,
        token: symbol,
      })),
      payer: policy?.payer,
      signer: policy && (program ?? 'okx'),
      maxPerPayment: policy && formatUsdc(policy.maxPerPayment),
      maxPerDay: policy && formatUsdc(policy.maxPerDay),
      maxPerSession: policy?.maxPerSession && formatUsdc(policy.maxPerSession),
      usedLast24Hours: formatUsdc(used),
      remaining: policy && formatUsdc(left),
      unsettled,
      ledger: ledger.path,
    };
    output.write(JSON.stringify(report, null, 2) + '\n');
    return 0;
  }

  const lines = [
    `Payments: ${!enabled ? 'off' : problems.length > 0 ? 'on, but not usable' : 'on'}`,
    ...problems.map((problem) => `  ! ${problem}`),
  ];
  if (policy) {
    const networks = policy.assets.map(
      ({ networkName, testnet, symbol }) =>
        `${symbol} on ${networkName} (${testnet ? 'testnet' : 'REAL MONEY'})`,
    );
    lines.push(
      `  pays with : ${networks.join(', ')}`,
      `  payer     : ${policy.payer}`,
      `  signer    : ${program ?? 'OKX Wallet, in your browser'}`,
      `  limits    : ${formatUsdc(policy.maxPerPayment)} USD per payment, ` +
        `${formatUsdc(policy.maxPerDay)} USD per 24 hours`,
      `  models    : ${
        !program
          ? 'never paid for (OKX Wallet asks about every signature)'
          : policy.maxPerSession
            ? `${formatUsdc(policy.maxPerSession)} USD per session, after one approval`
            : 'never paid for (payments.maxPerSession is not set)'
      }`,
    );
  }
  lines.push(
    `  used      : ${formatUsdc(used)} USD in the last 24 hours` +
      (policy ? `, ${formatUsdc(left)} left` : ''),
  );
  if (unsettled > 0)
    lines.push(`  unsettled : ${unsettled} payment(s) without a confirmation; see history`);
  lines.push(`  ledger    : ${ledger.path}`);
  output.write(lines.join('\n') + '\n');
  return 0;
}

async function history(
  count: number,
  { directory, output, json }: PaymentsCmdDeps,
): Promise<number> {
  const entries = await new PaymentLedger(directory).entries();
  const shown = entries.slice(-count);
  if (json) {
    output.write(JSON.stringify(shown.map(describe), null, 2) + '\n');
    return 0;
  }
  if (shown.length === 0) output.write('No payments yet.\n');
  for (const entry of shown) {
    const { at, amount, token, network, payTo, resource, state, transaction } = describe(entry);
    output.write(
      `${at}  ${amount} ${token}  ${network}  ${state}\n` +
        `  for : ${resource}\n` +
        `  to  : ${payTo}\n` +
        (transaction ? `  tx  : ${transaction}\n` : '') +
        `  ${STATES[entry.state]}\n`,
    );
  }
  if (entries.length > shown.length)
    output.write(`\n(${entries.length - shown.length} older payments not shown)\n`);
  return 0;
}

function describe(entry: PaymentEntry) {
  const { id, at, state, network, payer, payTo, channel, resource, transaction, reason } = entry;
  const asset = paymentAsset(network, entry.asset);
  return {
    id,
    at,
    state,
    amount: formatUsdc(BigInt(entry.amount)),
    token: asset?.symbol ?? entry.asset,
    network: asset?.networkName ?? network,
    payer,
    payTo,
    channel,
    resource,
    expires: new Date(entry.expires * 1000).toISOString(),
    transaction,
    reason,
  };
}
