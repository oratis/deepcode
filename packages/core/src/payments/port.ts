// What the rest of the runtime knows about payments: names and types, and none
// of the code that pays. Keep it that way. A host that does not pay, such as the
// editor bundle with its size budget, then carries nothing more than this file.
//
// `runtimePayments()` in ./index.ts is the way from here to the broker, and only
// a host that pays imports it.

import type { ToolResult } from '../types.js';

/** The name approvals, permission rules, hooks and capabilities know this by. */
export const PAYMENT_ACTION = 'payment.send';

export const MCP_PAYMENT_META = 'x402/payment';

export interface McpCall {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** Absent for a stdio server, which is a local program the user configured. */
  endpoint?: string;
}

export type ToolPaymentRequest =
  | {
      channel: 'http';
      /** The URL that answered 402, after redirects. */
      url: string;
      /** Value of its `PAYMENT-REQUIRED` header. */
      quote: string | null;
    }
  | ({
      channel: 'mcp';
      quote: unknown;
    } & McpCall);

/** Paid out of a session budget, so no tool can ask for one. */
export interface ModelPaymentRequest {
  channel: 'model';
  /** The model endpoint that answered 402. */
  url: string;
  /** What was posted to it. Only a hash is kept. */
  body: string;
  quote: string | null;
}

export type PaymentRequest = ToolPaymentRequest | ModelPaymentRequest;

export type PaymentOutcome =
  /** The signature never left: the amount is given back. */
  | { kind: 'unsent' }
  /** Sent, then no answer. */
  | { kind: 'lost' }
  | {
      kind: 'answered';
      /** The server asked for payment again instead of delivering. */
      stillUnpaid: boolean;
      /** `PAYMENT-RESPONSE` header, or the MCP `_meta` value. */
      receipt: unknown;
    };

export interface AuthorizedPayment {
  /** MCP `_meta["x402/payment"]`. */
  payload: Record<string, unknown>;
  /** HTTP `PAYMENT-SIGNATURE`. */
  header: string;
  /** Record what happened. Returns a sentence for the tool result. */
  finish(outcome: PaymentOutcome): Promise<string>;
}

export type PaymentDecision =
  { paid: true; payment: AuthorizedPayment } | { paid: false; message: string };

export interface McpToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  _meta?: Record<string, unknown>;
}

/** What a tool sees. */
export interface ToolPayments {
  authorize(request: ToolPaymentRequest, signal?: AbortSignal): Promise<PaymentDecision>;
  payForHttp: HttpPayments;
  payForMcp: McpPayments;
}

/** How far an HTTP request got, besides the text it produced. */
export interface HttpTrace {
  /** The request left this machine, whether or not anything came back. */
  sent?: boolean;
  /** The last response, kept even if reading its body then failed. */
  answer?: { url: URL; status: number; headers: Headers };
}

/**
 * Pay for a 402 once, and make the request once more. `retry` sends the header it
 * is given to `bill.url` and nowhere else, and notes in its trace how far it got.
 * The result says plainly what became of the money.
 */
export type HttpPayments = (
  bill: NonNullable<HttpTrace['answer']>,
  unpaid: ToolResult,
  retry: (trace: HttpTrace, signature: string) => Promise<ToolResult>,
  signal?: AbortSignal,
) => Promise<ToolResult>;

/**
 * Make an MCP call, and if the answer is a bill, pay it and call once more.
 * `note` is what the user and the model need to know about the money.
 */
export type McpPayments = (
  call: (meta?: Record<string, unknown>) => Promise<McpToolResult>,
  target: McpCall,
  signal?: AbortSignal,
) => Promise<{ result: McpToolResult; note?: string }>;

export type Fetch = typeof globalThis.fetch;

/**
 * What a model provider sees. `run` makes one model request with the `fetch` it
 * is given, which pays if the gateway answers 402.
 */
export type ModelPayments = <T>(run: (fetch: Fetch) => Promise<T>, fetch?: Fetch) => Promise<T>;

export interface PaymentApproval {
  /** Complete on its own: some clients show nothing else. Holds no server text. */
  reason: string;
  input: Record<string, unknown>;
  /**
   * Set when `reason` asks for a session budget: names everything a yes covers.
   * The execution service remembers the yes, and only for this exact value.
   */
  budget?: string;
}

/** What the execution service sees. */
export interface PaymentPort {
  authorize(request: PaymentRequest, signal?: AbortSignal): Promise<PaymentDecision>;
  /** A warning when the call was cut off after a signature had been handed out. */
  openPaymentWarning(): string | undefined;
}

export interface PaymentPortOptions {
  sessionId?: string;
  /** Undefined means a person said yes to this payment, or to the budget it is in. */
  approve: (request: PaymentApproval, signal?: AbortSignal) => Promise<string | undefined>;
}

/**
 * What a host hands to the runtime; `runtimePayments()` makes one. Absent means
 * a 402 is an ordinary error. The approval is not part of it: the execution
 * service passes that in, and refuses a payment it did not see approved.
 */
export interface RuntimePayments {
  open(options: PaymentPortOptions): PaymentPort;
  // The ways to pay, each given a port to pay with.
  forTools(port: Pick<PaymentPort, 'authorize'>): Pick<ToolPayments, 'payForHttp' | 'payForMcp'>;
  payForModel<T>(
    port: Pick<PaymentPort, 'authorize'>,
    run: (fetch: Fetch) => Promise<T>,
    fetch?: Fetch,
  ): Promise<T>;
}
