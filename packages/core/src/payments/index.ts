// Paying for resources that answer HTTP 402, with x402 and USDC.
// Plan: docs/WEB3_PAYMENTS_PLAN.md · Docs: docs/web3-payments.md

import type { LoadedSettings } from '../config/loader.js';
import type { PaymentsConfig } from '../config/types.js';

export { formatUsdc, parseUsdc } from './amount.js';
export {
  DEFAULT_PAYMENT_NETWORKS,
  PAYMENT_ASSETS,
  paymentAsset,
  type PaymentAsset,
} from './assets.js';
export {
  PAYMENT_ACTION,
  PaymentBroker,
  type AuthorizedPayment,
  type PaymentApproval,
  type PaymentBrokerOptions,
  type PaymentDecision,
  type PaymentOutcome,
  type PaymentRequest,
  type ToolPayments,
} from './broker.js';
export {
  PaymentLedger,
  paymentLedgerPath,
  type PaymentEntry,
  type PaymentState,
} from './ledger.js';
export { resolvePaymentPolicy, type PaymentPolicy } from './policy.js';
export { mcpQuote, MCP_PAYMENT_META, MCP_RECEIPT_META } from './x402.js';

/** What a host hands to the runtime. Absent means a 402 is an ordinary error. */
export interface RuntimePayments {
  config: PaymentsConfig;
  /** DeepCode data directory, where the payment ledger lives. */
  directory: string;
}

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
  return config?.enabled === true ? { config: structuredClone(config), directory } : undefined;
}
