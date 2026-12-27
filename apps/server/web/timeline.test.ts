import { describe, expect, it } from 'vitest';

import type { ProtocolEvent, ThreadSnapshot } from '@deepcode/protocol';

import { apply, fromThread, target, type Entry } from './timeline.js';

const at = { threadId: 't', turnId: 'u' };
const play = (...events: Array<Record<string, unknown>>): Entry[] =>
  events.reduce<Entry[]>((entries, event) => apply(entries, event as ProtocolEvent), []);
const stored = (...items: Array<[type: string, payload: Record<string, unknown>]>) =>
  fromThread({
    turns: [{ items: items.map(([type, payload]) => ({ type, payload })) }],
  } as unknown as ThreadSnapshot);

describe('a message', () => {
  it('of another session says so', () => {
    const from = { threadId: 'a', turnId: 'b', title: 'Client', root: 'b', hop: 1 };
    const payload = { text: 'What now?', from };
    const entry = { kind: 'user', text: 'What now?', from };
    expect(stored(['user_message', payload])).toEqual([entry]);
    expect(
      play({ type: 'turn.started', turn: { items: [{ type: 'user_message', payload }] } }),
    ).toEqual([entry]);
    // Damaged: better the user's than nobody's.
    expect(stored(['user_message', { text: 'Hi', from: { threadId: 7 } }])).toEqual([
      { kind: 'user', text: 'Hi' },
    ]);
  });
});

describe('a running turn', () => {
  it('joins what is written, and closes the call that a result is for', () => {
    const input = { command: 'npm test' };
    const entries = play(
      {
        type: 'turn.started',
        turn: { items: [{ type: 'user_message', payload: { text: 'go' } }] },
      },
      { type: 'reasoning.delta', ...at, delta: 'hm' },
      { type: 'item.delta', ...at, delta: 'I ' },
      { type: 'item.delta', ...at, delta: 'look.' },
      { type: 'tool.started', ...at, itemId: 'a', name: 'Bash', input },
      { type: 'tool.started', ...at, itemId: 'b', name: 'Bash', input },
      { type: 'tool.completed', ...at, itemId: 'a', result: { content: 'ok' } },
      { type: 'turn.steered', ...at, text: 'and lint' },
      { type: 'usage.updated', ...at },
      { type: 'item.delta', ...at, delta: 'Done.' },
    );
    expect(entries).toEqual([
      { kind: 'user', text: 'go' },
      { kind: 'thinking', text: 'hm' },
      { kind: 'assistant', text: 'I look.' },
      { kind: 'tool', id: 'a', name: 'Bash', input, result: { content: 'ok' } },
      { kind: 'tool', id: 'b', name: 'Bash', input },
      { kind: 'user', text: 'and lint' },
      { kind: 'assistant', text: 'Done.' },
    ]);
  });

  it('shows what it does not know as it is', () => {
    const event = { type: 'video.started', ...at, url: 'x' };
    expect(play(event)).toEqual([{ kind: 'other', label: 'video.started', value: event }]);
    const result = { content: 'late' };
    expect(play({ type: 'tool.completed', ...at, itemId: 'gone', result })).toEqual([
      { kind: 'other', label: 'tool_result', value: result },
    ]);
  });
});

describe('a session from disk', () => {
  it('has its messages, calls, notes and errors', () => {
    expect(
      stored(
        ['user_message', { text: 'go' }],
        [
          'assistant_message',
          {
            message: {
              content: [
                { type: 'thinking', thinking: 'hm' },
                { type: 'text', text: 'Look.' },
                { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'a.ts' } },
              ],
            },
          },
        ],
        [
          'tool_result',
          {
            message: {
              content: [
                {
                  ...{ type: 'tool_result', tool_use_id: 'a', is_error: true },
                  content: [{ type: 'text', text: 'no' }, { type: 'image' }],
                },
              ],
            },
          },
        ],
        ['compaction', {}],
        ['error', { message: 'broke' }],
        ['approval', { toolName: 'Bash' }],
        ['assistant_message', { message: { content: [{ type: 'audio' }] } }],
      ),
    ).toEqual([
      { kind: 'user', text: 'go' },
      { kind: 'assistant', text: 'Look.' },
      {
        ...{ kind: 'tool', id: 'a', name: 'Read', input: { file_path: 'a.ts' } },
        result: { content: 'no\n[image]', isError: true },
      },
      { kind: 'note', note: 'summary' },
      { kind: 'error', text: 'broke' },
      { kind: 'other', label: 'approval', value: { toolName: 'Bash' } },
      { kind: 'other', label: 'audio', value: { type: 'audio' } },
    ]);
  });
});

it('has the card of a result live and from disk, as plain text', () => {
  const card = { title: 'Coverage', rows: [{ label: 'lines', value: '91%', status: 'ok' }] };
  const sent = { ...card, html: '<b>', rows: [{ ...card.rows[0], link: 'x' }, 'nonsense'] };
  const call = { id: 'a', name: 'plugin__cov__report', input: {} };
  const result = { type: 'tool_result', tool_use_id: 'a', content: 'text' };
  const expected = [{ kind: 'tool', ...call, result: { content: 'text', isError: false, card } }];
  expect(
    play(
      { type: 'tool.started', ...at, itemId: 'a', name: call.name, input: {} },
      {
        ...{ type: 'tool.completed', ...at, itemId: 'a' },
        result: { content: 'text', isError: false, data: { card: sent } },
      },
    ),
  ).toEqual(expected);
  const message = (block: object) => ({ message: { content: [block] } });
  expect(
    stored(
      ['assistant_message', message({ type: 'tool_use', ...call })],
      ['tool_result', message({ ...result, card: sent })],
    ),
  ).toEqual(expected);
});

it('names the argument that says most', () => {
  expect(target({ description: 'Tests', command: 'npm test\nnpm run lint' })).toBe('npm test');
  expect(target({ content: 'x' })).toBe('');
});
