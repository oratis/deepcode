// What the rest of the runtime knows about payments: names and types, and none
// of the code that pays. Keep it that way. A host that does not pay, such as the
// editor bundle with its size budget, then carries nothing more than this file.
//
// `runtimePayments()` in ./index.ts is the way from here to the broker, and only
// a host that pays imports it.

/** The name approvals, permission rules, hooks and capabilities know this by. */
export const PAYMENT_ACTION = 'payment.send';

export const MCP_PAYMENT_META = 'x402/payment';
export const MCP_RECEIPT_META = 'x402/payment-response';

export type PaymentRequest =
  | {
      channel: 'http';
      /** The URL that answered 402, after redirects. */
      url: string;
      /** Value of its `PAYMENT-REQUIRED` header. */
      quote: string | null;
    }
  | {
      channel: 'mcp';
      server: string;
      tool: string;
      args: Record<string, unknown>;
      /** Absent for a stdio server, which is a local program the user configured. */
      endpoint?: string;
      quote: unknown;
    };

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
}

/** What a tool sees. */
export interface ToolPayments {
  /** The bill in an MCP tool result, or undefined when it is not one. */
  mcpQuote(result: McpToolResult): unknown;
  authorize(request: PaymentRequest, signal?: AbortSignal): Promise<PaymentDecision>;
}

export interface PaymentApproval {
  /** Complete on its own: some clients show nothing else. Holds no server text. */
  reason: string;
  input: Record<string, unknown>;
}

/** What the execution service sees. */
export interface PaymentPort extends ToolPayments {
  /** A warning when the call was cut off after a signature had been handed out. */
  openPaymentWarning(): string | undefined;
}

export interface PaymentPortOptions {
  sessionId?: string;
  /** Undefined means a person said yes to exactly this payment. */
  approve: (request: PaymentApproval, signal?: AbortSignal) => Promise<string | undefined>;
}

/**
 * What a host hands to the runtime; `runtimePayments()` makes one. Absent means
 * a 402 is an ordinary error. The approval is not part of it: the execution
 * service passes that in, and refuses a payment it did not see approved.
 */
export interface RuntimePayments {
  open(options: PaymentPortOptions): PaymentPort;
}
