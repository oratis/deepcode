import { describe, expect, it } from 'vitest';
import { compareAttention, isBlocking, type AttentionItem } from './attention.js';
import { decodeProtocolRequest } from './codec.js';

const base = { threadId: 't', turnId: 'u', cwd: '/w' };
const status = (
  id: string,
  kind: 'failed' | 'finished' | 'running',
  since: string,
): AttentionItem => ({ ...base, id, kind, since });
const approval = (id: string, since: string): AttentionItem => ({
  ...base,
  id,
  kind: 'approval',
  since,
  requestId: id,
  toolName: 'Bash',
  reason: 'r',
});
const question = (id: string, since: string): AttentionItem => ({
  ...base,
  id,
  kind: 'question',
  since,
  requestId: id,
  question: 'q',
  options: [],
});

describe('attention queue contract', () => {
  it('orders needs-you, failed, finished, running, then by the useful end of time', () => {
    const items = [
      status('run-new', 'running', '2026-12-22T05:00:00Z'),
      status('done-old', 'finished', '2026-12-22T01:00:00Z'),
      status('fail-old', 'failed', '2026-12-22T01:00:00Z'),
      question('ask-new', '2026-12-22T04:00:00Z'),
      status('run-old', 'running', '2026-12-22T01:00:00Z'),
      status('fail-new', 'failed', '2026-12-22T03:00:00Z'),
      approval('ok-old', '2026-12-22T02:00:00Z'),
      status('done-new', 'finished', '2026-12-22T02:00:00Z'),
    ];
    expect(items.sort(compareAttention).map((item) => item.id)).toEqual([
      'ok-old',
      'ask-new',
      'fail-new',
      'fail-old',
      'done-new',
      'done-old',
      'run-old',
      'run-new',
    ]);
  });

  it('breaks ties by id so the list does not jump between reads', () => {
    const at = '2026-12-22T01:00:00Z';
    expect([approval('b', at), question('a', at)].sort(compareAttention).map((i) => i.id)).toEqual([
      'a',
      'b',
    ]);
  });

  it('treats only approvals and questions as blocking', () => {
    const at = '2026-12-22T01:00:00Z';
    expect([approval('a', at), question('q', at)].every(isBlocking)).toBe(true);
    expect(
      (['failed', 'finished', 'running'] as const).some((k) => isBlocking(status(k, k, at))),
    ).toBe(false);
  });

  it('accepts the new methods over the wire', () => {
    for (const method of [
      'workspaces/list',
      'workspaces/create',
      'workspaces/status',
      'workspaces/archive',
      'attention/list',
      'attention/ack',
    ])
      expect(decodeProtocolRequest(JSON.stringify({ id: 1, method }))).toMatchObject({ method });
  });
});
