// What a paired device may do: see the sessions of this host that are at work or
// wait, answer them, and stop them. Nothing else, whatever the page would send.
// Decision: docs/adr/0026-remote-approval.md

import { PAYMENT_ACTION } from '@deepcode/core';
import {
  isBlocking,
  type AttentionItem,
  type ProtocolEvent,
  type ProtocolRequest,
} from '@deepcode/protocol';

import { requiredId, requiredString } from './request-params.js';

/** What a device hears of: the turns that run, and that something waits. */
const HEARD = new Set<ProtocolEvent['type']>([
  'attention.changed',
  'thread.owner',
  'turn.started',
  'turn.steered',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'item.delta',
  'item.completed',
  'reasoning.delta',
  'tool.started',
  'tool.completed',
]);
export const isForDevice = (type: ProtocolEvent['type']): boolean => HEARD.has(type);

/** Without the rule that "always" would write: a device can't. */
export function forDevice(item: AttentionItem): AttentionItem {
  if (item.kind !== 'approval') return item;
  const { rule: _, ...rest } = item;
  return rest;
}

export class NotAllowedError extends Error {
  readonly code = 'not_allowed';
}

/** An answer of a device, for whoever keeps a record of them. */
export interface RemoteAnswer {
  threadId: string;
  what: 'allowed' | 'denied' | 'answered' | 'stopped';
  /** What was allowed or denied. */
  toolName?: string;
}

export interface Allowed {
  /**
   * Has only what is listed here, not all that the device sent. Absent for a
   * session that the device can't see: to it there is no such thread.
   */
  request?: ProtocolRequest;
  answer?: RemoteAnswer;
}

const NOTHING_ELSE = 'This device can answer and stop what runs, and nothing else.';
const ABOUT_A_SESSION = new Set<ProtocolRequest['method']>([
  'thread/read',
  'turn/interrupt',
  'approval/respond',
  'user-input/respond',
]);

/**
 * @param items What `attention/list` has right now.
 * @param known Sessions that it read while they were in there. It may see how
 *   those end, also when a window has looked at that already.
 * @throws NotAllowedError for everything else.
 */
export function allowedForDevice(
  { id, method, params }: ProtocolRequest,
  items: readonly AttentionItem[],
  known: ReadonlySet<string> = new Set(),
): Allowed {
  if (method === 'initialize') return { request: { id, method, params } };
  if (method === 'attention/list') return { request: { id, method, params: {} } };
  if (!ABOUT_A_SESSION.has(method)) throw new NotAllowedError(NOTHING_ELSE);

  const threadId = requiredId(params, 'threadId');
  const there = items.filter((item) => item.threadId === threadId);
  if (method === 'thread/read')
    return there.length || known.has(threadId)
      ? { request: { id, method, params: { threadId } } }
      : {};

  if (method === 'turn/interrupt') {
    const turnId = requiredId(params, 'turnId');
    if (
      there.some((item) => item.turnId === turnId && (item.kind === 'running' || isBlocking(item)))
    )
      return {
        request: { id, method, params: { threadId, turnId } },
        answer: { threadId, what: 'stopped' },
      };
  }
  if (method === 'approval/respond' || method === 'user-input/respond') {
    const requestId = requiredId(params, 'requestId');
    const asked = there.find((item) => 'requestId' in item && item.requestId === requestId);
    if (!asked) throw new NotAllowedError('This was answered already.');
    const { turnId } = asked;
    if (method === 'user-input/respond' && asked.kind === 'question') {
      const answer = requiredString(params, 'answer');
      return {
        request: { id, method, params: { threadId, turnId, requestId, answer } },
        answer: { threadId, what: 'answered' },
      };
    }
    if (method === 'approval/respond' && asked.kind === 'approval') {
      const { toolName } = asked;
      const { decision } = params;
      // "Always" writes a rule for the time after this. That is for the computer itself.
      if (decision !== 'allow' && decision !== 'deny')
        throw new NotAllowedError('This device can allow something once, or deny it.');
      if (decision === 'allow' && toolName === PAYMENT_ACTION)
        throw new NotAllowedError('A payment can only be allowed on the computer itself.');
      return {
        request: { id, method, params: { threadId, turnId, requestId, decision } },
        answer: { threadId, what: decision === 'allow' ? 'allowed' : 'denied', toolName },
      };
    }
  }
  throw new NotAllowedError(NOTHING_ELSE);
}
