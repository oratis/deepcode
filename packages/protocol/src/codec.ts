import type { ProtocolMethod } from './methods.js';
import type { ProtocolNotification, ProtocolRequest, ProtocolResponse } from './types.js';

// Exhaustive against the public contract: adding a method must update the wire
// decoder too, before a server can advertise a capability that stdio rejects.
const protocolMethods = {
  initialize: true,
  'runtime/capabilities': true,
  'config/diagnostics': true,
  'diagnostics/export': true,
  'workspace/diff': true,
  'review/apply': true,
  'review/revert': true,
  'thread/rename': true,
  'session/snapshots': true,
  'thread/start': true,
  'thread/read': true,
  'thread/resume': true,
  'thread/list': true,
  'thread/fork': true,
  'thread/archive': true,
  'thread/delete': true,
  'thread/claim': true,
  'turn/start': true,
  'turn/interrupt': true,
  'turn/steer': true,
  'approval/respond': true,
  'user-input/respond': true,
  'workspaces/list': true,
  'workspaces/create': true,
  'workspaces/status': true,
  'workspaces/archive': true,
  'attempts/start': true,
  'attempts/read': true,
  'attempts/keep': true,
  'goals/read': true,
  'goals/draft': true,
  'goals/start': true,
  'goals/stop': true,
  'goals/close': true,
  'attention/list': true,
  'attention/ack': true,
  'usage/summary': true,
  'changes/status': true,
  'changes/commit': true,
  'changes/push': true,
  'changes/github': true,
  'changes/pull-request': true,
  'changes/check-log': true,
  'rewind/plan': true,
  'rewind/apply': true,
  'rewind/undo': true,
  'jobs/list': true,
  'jobs/output': true,
  'jobs/stop': true,
  'mcp/list': true,
  'mcp/reconnect': true,
  'plugins/list': true,
  'plugins/inspect': true,
  'plugins/install': true,
  'plugins/discard': true,
  'plugins/rollback': true,
  'plugins/uninstall': true,
} satisfies Record<ProtocolMethod, true>;

/** Every method there is, whether or not a server serves it. */
export const PROTOCOL_METHODS = Object.keys(protocolMethods) as readonly ProtocolMethod[];

export function encodeProtocolMessage(
  message: ProtocolRequest | ProtocolResponse | ProtocolNotification,
): string {
  return JSON.stringify(message);
}

export function decodeProtocolRequest(raw: string): ProtocolRequest {
  const value = JSON.parse(raw) as Partial<ProtocolRequest>;
  const validParams =
    value.params === undefined ||
    (typeof value.params === 'object' && value.params !== null && !Array.isArray(value.params));
  if (
    (typeof value.id !== 'string' && typeof value.id !== 'number') ||
    typeof value.method !== 'string' ||
    !Object.hasOwn(protocolMethods, value.method) ||
    !validParams
  ) {
    throw new Error('invalid protocol request');
  }
  return { id: value.id, method: value.method, params: value.params ?? {} } as ProtocolRequest;
}
