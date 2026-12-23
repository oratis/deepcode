// Paying for resources that answer HTTP 402, with x402 and USDC.
// This file leads to all of the code that pays; ./port.ts leads to none of it.
// Plan: docs/WEB3_PAYMENTS_PLAN.md · Docs: docs/web3-payments.md

import type { LoadedSettings } from '../config/loader.js';
import { PaymentBroker } from './broker.js';
import { payForHttp } from './http.js';
import { payForMcp } from './mcp.js';
import { payForModel } from './model.js';
import type { RuntimePayments } from './port.js';

export { formatUsdc, parseUsdc } from './amount.js';
export {
  DEFAULT_PAYMENT_NETWORKS,
  PAYMENT_ASSETS,
  paymentAsset,
  type PaymentAsset,
} from './assets.js';
export {
  PaymentLedger,
  paymentLedgerPath,
  type PaymentEntry,
  type PaymentState,
} from './ledger.js';
export { resolvePaymentPolicy, type PaymentPolicy } from './policy.js';
export { PAYMENT_ACTION, type RuntimePayments } from './port.js';

/**
 * Take payment settings from the user's own file and nowhere else. The loader
 * already drops project values; reading the user layer directly also leaves out
 * `--settings`, which a project's scripts can pass.
 */
export function runtimePayments(
  loaded: Pick<LoadedSettings, 'layers'>,
  directory: string,
): RuntimePayments | undefined {
  const config = loaded.layers.user?.payments;
  if (config?.enabled !== true) return undefined;
  const settings = structuredClone(config);
  return {
    open: ({ sessionId, approve }) =>
      new PaymentBroker({ config: settings, directory, sessionId, approve }),
    forTools: (port) => ({
      payForHttp: (...call) => payForHttp(port, ...call),
      payForMcp: (...call) => payForMcp(port, ...call),
    }),
    payForModel,
  };
}
