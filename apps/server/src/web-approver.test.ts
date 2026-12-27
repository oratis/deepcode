import {
  PROTOCOL_METHODS,
  type AttentionItem,
  type ProtocolMethod,
  type ProtocolRequest,
} from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';

import { allowedForDevice, NotAllowedError } from './web-approver.js';

const at = { cwd: '/project', since: '2027-01-01T00:00:00.000Z' };
const items: AttentionItem[] = [
  {
    ...{ ...at, id: 'r1', kind: 'approval', threadId: 'one', turnId: 't1', requestId: 'r1' },
    ...{ toolName: 'Bash', reason: 'npm test', rule: 'Bash(npm test)' },
  },
  {
    ...{ ...at, id: 'r2', kind: 'approval', threadId: 'two', turnId: 't2', requestId: 'r2' },
    ...{ toolName: 'payment.send', reason: '1 USDC to somebody' },
  },
  {
    ...{ ...at, id: 'r3', kind: 'question', threadId: 'three', turnId: 't3', requestId: 'r3' },
    ...{ question: 'Which?', options: [] },
  },
  { ...at, id: 'running-t4', kind: 'running', threadId: 'four', turnId: 't4' },
  { ...at, id: 'finished-t5', kind: 'finished', threadId: 'five', turnId: 't5' },
];

const ask = (method: ProtocolMethod, params: Record<string, unknown> = {}) =>
  allowedForDevice({ id: 1, method, params } as ProtocolRequest, items);
const one = { threadId: 'one', turnId: 't1', requestId: 'r1' };

it('has a list of what a device may ask for, and refuses all the rest', () => {
  // Whatever is added to the protocol later is refused until somebody decides.
  const open = PROTOCOL_METHODS.filter((method) => {
    for (const thread of ['one', 'two', 'three', 'four'])
      for (const turnId of ['t1', 't2', 't3', 't4'])
        for (const requestId of ['r1', 'r2', 'r3'])
          try {
            const params = { threadId: thread, turnId, requestId, decision: 'deny', answer: 'x' };
            if (ask(method, params).request) return true;
          } catch (error) {
            expect(error, method).toBeInstanceOf(NotAllowedError);
          }
    return false;
  });
  expect(open.sort()).toEqual([
    'approval/respond',
    'attention/list',
    'initialize',
    'thread/read',
    'turn/interrupt',
    'user-input/respond',
  ]);
});

describe('an approval', () => {
  it('is given once, or denied, with nothing else that the device sent', () => {
    for (const [decision, what] of [
      ['allow', 'allowed'],
      ['deny', 'denied'],
    ])
      expect(ask('approval/respond', { ...one, decision, rule: 'Bash(*)', mode: 'auto' })).toEqual({
        request: { id: 1, method: 'approval/respond', params: { ...one, decision } },
        answer: { threadId: 'one', what, toolName: 'Bash' },
      });
  });

  it('never becomes a rule for the future', () => {
    for (const decision of ['always', undefined, true, ['allow'], 'ALLOW'])
      expect(() => ask('approval/respond', { ...one, decision })).toThrow(NotAllowedError);
  });

  it('of a payment is only denied', () => {
    const payment = { threadId: 'two', turnId: 't2', requestId: 'r2' };
    expect(() => ask('approval/respond', { ...payment, decision: 'allow' })).toThrow('payment');
    expect(ask('approval/respond', { ...payment, decision: 'deny' }).request).toBeDefined();
  });

  it('belongs to the session and to the kind of request that asked for it', () => {
    const decision = 'allow';
    for (const params of [
      { ...one, threadId: 'two', decision },
      { ...one, requestId: 'r2', decision },
      { ...one, requestId: 'gone', decision },
      { threadId: 'three', turnId: 't3', requestId: 'r3', decision },
      { threadId: 'four', turnId: 't4', requestId: 'running-t4', decision },
    ])
      expect(() => ask('approval/respond', params)).toThrow(NotAllowedError);
    expect(() => ask('user-input/respond', { ...one, answer: 'allow' })).toThrow(NotAllowedError);
  });
});

it('sees and stops only what is at work or waits', () => {
  expect(ask('thread/read', { threadId: 'four', cwd: '/' }).request?.params).toEqual({
    threadId: 'four',
  });
  expect(ask('thread/read', { threadId: 'five' }).request).toBeDefined();
  // As if there were no such thread.
  expect(ask('thread/read', { threadId: 'old' })).toEqual({});
  const old = { id: 1, method: 'thread/read', params: { threadId: 'old' } } as ProtocolRequest;
  expect(allowedForDevice(old, items, new Set(['old'])).request).toEqual(old);
  const stop = { threadId: 'four', turnId: 't4' };
  expect(ask('turn/interrupt', stop).answer).toEqual({ threadId: 'four', what: 'stopped' });
  for (const wrong of [
    { ...stop, turnId: 't1' },
    { ...stop, threadId: 'old' },
    { threadId: 'five', turnId: 't5' },
  ])
    expect(() => ask('turn/interrupt', wrong)).toThrow(NotAllowedError);
});
