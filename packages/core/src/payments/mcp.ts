// MCP tools that answer with an x402 payment request.
// Spec: https://github.com/x402-foundation/x402 (specs/transports-v2/mcp.md)

import { withoutSignature } from './http.js';
import {
  MCP_PAYMENT_META,
  type McpPayments,
  type McpToolResult,
  type PaymentPort,
} from './port.js';
import { mcpQuote } from './x402.js';

const MCP_RECEIPT_META = 'x402/payment-response';

/** `McpPayments`, given the port to pay with. */
export async function payForMcp(
  port: Pick<PaymentPort, 'authorize'>,
  ...[call, target, signal]: Parameters<McpPayments>
): ReturnType<McpPayments> {
  const first = await call();
  const quote = mcpQuote(first);
  if (quote === undefined) return { result: first };
  const decision = await port.authorize({ channel: 'mcp', ...target, quote }, signal);
  if (!decision.paid) return { result: first, note: decision.message };

  const { payment } = decision;
  let result: McpToolResult;
  try {
    result = withoutSignature(await call({ [MCP_PAYMENT_META]: payment.payload }), payment);
  } catch (err) {
    const outcome = await payment.finish({ kind: 'lost' });
    throw new Error(`${(err as Error).message}\n\n${outcome}`, { cause: err });
  }
  const note = await payment.finish({
    kind: 'answered',
    stillUnpaid: mcpQuote(result) !== undefined,
    receipt: result._meta?.[MCP_RECEIPT_META],
  });
  return { result, note };
}
