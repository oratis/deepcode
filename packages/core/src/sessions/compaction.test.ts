// A long session: what is written for each turn, what a journal can do without,
// and that nothing which only one record has is ever dropped.

import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../types.js';
import { superseded } from './compaction.js';
import { SessionJournal, projectJournal, type JournalEvent, type JournalInput } from './journal.js';
import { SessionManager, recoverToolResults } from './manager.js';
import { RequestRecorder, rebuildRequest, recordedSteps } from './requests.js';
import { threadEvent, withItems, type RecordedThread } from './thread-record.js';

let root: string;
let manager: SessionManager;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dc-compact-'));
  manager = new SessionManager({ root: join(root, 'sessions') });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const says = (role: 'user' | 'assistant', text: string): StoredMessage => ({
  role,
  content: [{ type: 'text', text }],
});
const turn = (id: string, status = 'completed', items: unknown[] = []) => ({ id, status, items });
const thread = (turns: RecordedThread['turns'], more = {}): RecordedThread => ({
  id: 's',
  cwd: '/work',
  turns,
  ...more,
});
const events = (inputs: JournalInput[]): JournalEvent[] =>
  inputs.map((input, index) => ({
    ...input,
    schemaVersion: 2,
    seq: index + 1,
    eventId: `e${index + 1}`,
    sessionId: 's',
    runEpoch: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    payloadVersion: 1,
  }));
const whole = (...ids: string[]): JournalInput => ({
  type: 'thread.snapshot',
  payload: { thread: thread(ids.map((id) => turn(id))) },
});
const checkpoint = (...texts: string[]): JournalInput => ({
  type: 'context.checkpoint',
  payload: { messages: texts.map((text) => says('user', text)) },
});
const message = (type: string, text: string, more = {}): JournalInput => ({
  type,
  payload: { message: says('user', text), ...more },
});
/** The numbers of the events that can go. */
const gone = (...inputs: JournalInput[]) =>
  [...superseded(events(inputs))].map(({ seq }) => seq).sort((a, b) => a - b);

describe('what a journal can do without', () => {
  it('is a thread of which a later record has every turn', () => {
    expect(gone(whole(), whole('a'), whole('a', 'b'))).toEqual([1, 2]);
  });

  it('is not the last record of a turn that was rewound', () => {
    // c and d went, and later another turn came.
    expect(gone(whole('a', 'c'), whole('a', 'c', 'd'), whole('a'), whole('a', 'e'))).toEqual([
      1, 3,
    ]);
  });

  it('is what a turn added, once the turn is on record as a whole', () => {
    const added = (id: string): JournalInput => ({
      type: 'extension.thread.items',
      payload: { thread: {}, turn: { id }, keep: 0, items: [] },
    });
    expect(gone(whole('a'), added('a'), added('a'), whole('a'), added('b'))).toEqual([1, 2, 3]);
    expect(gone(whole('a'), added('a'))).toEqual([]);
  });

  it('is a checkpoint, unless it is the last one with a message', () => {
    expect(gone(checkpoint('a'), checkpoint('a', 'b'), checkpoint('a', 'b', 'c'))).toEqual([1, 2]);
    // Summed up: "a" and "b" are nowhere else.
    expect(gone(checkpoint('a'), checkpoint('a', 'b'), checkpoint('sum'))).toEqual([1]);
    expect(
      gone(
        message('message.observed', 'a'),
        message('message.appended', 'b'),
        checkpoint('a', 'b'),
        checkpoint('sum'),
      ),
    ).toEqual([3]);
  });

  it('is a copy for the model that a checkpoint took the place of, never the original', () => {
    const copy = message('message.appended', 'a', { copied: true });
    expect(gone(message('message.observed', 'a'), copy, checkpoint('sum'))).toEqual([2]);
    expect(gone(copy, checkpoint('sum'))).toEqual([]);
    expect(gone(message('message.observed', 'a'), copy)).toEqual([]);
  });

  it('is nothing that says what happened', () => {
    const facts = [
      'turn.started',
      'tool.intent',
      'tool.result',
      'approval.decided',
      'turn.finished',
    ]
      .concat(['input.accepted', 'extension.request', 'artifact.registered', 'session.archived'])
      .map((type) => ({ type, payload: {} }));
    expect(
      gone(...facts, whole('a'), checkpoint('a'), ...facts, whole('a'), checkpoint('a')),
    ).toEqual([10, 11]);
  });
});

describe('what is written of a thread', () => {
  const before = thread([turn('a'), turn('b', 'in_progress', [1, { x: 2 }])], { updatedAt: '1' });

  it('is what a running turn added', () => {
    const after = thread([turn('a'), turn('b', 'in_progress', [1, { x: 2 }, 3])], {
      updatedAt: '2',
      title: undefined,
    });
    const event = threadEvent(before, after);
    expect(event).toMatchObject({
      type: 'extension.thread.items',
      payload: { keep: 2, items: [3] },
    });
    expect(JSON.stringify(event)).not.toContain('"a"');
    const kept = structuredClone(before);
    expect(withItems(before, event.payload)).toEqual(after);
    expect(before).toEqual(kept);
  });

  it.each([
    ['nothing was there', undefined, before],
    ['the turn ended', before, thread([turn('a'), turn('b', 'completed', [1, { x: 2 }])])],
    ['another turn began', before, thread([...before.turns, turn('c', 'in_progress')])],
    ['an item changed', before, thread([turn('a'), turn('b', 'in_progress', [1, { x: 3 }, 3])])],
    ['an item went', before, thread([turn('a'), turn('b', 'in_progress', [1])])],
    ['an earlier turn changed', before, thread([turn('a', 'failed'), before.turns[1]!])],
  ])('is all of it when %s', (_why, known, after) => {
    expect(threadEvent(known, after)).toEqual({
      type: 'thread.snapshot',
      payload: { thread: after },
    });
  });

  it('is refused when it does not follow what is there', () => {
    const { payload } = threadEvent(
      before,
      thread([turn('a'), turn('b', 'in_progress', [1, { x: 2 }, 3])]),
    );
    for (const other of [undefined, thread([turn('a')]), thread([turn('b', 'in_progress', [1])])])
      expect(() => withItems(other, payload)).toThrow('does not have');
    const broken = events([whole('a'), { type: 'extension.thread.items', payload: { keep: 0 } }]);
    expect(() => projectJournal(broken)).toThrow('Invalid thread projection');
  });
});

/** What the app-server does for a turn with one tool call. */
async function converse(id: string, count: number, from = 0): Promise<void> {
  const text = (n: number) => `${n}: ${'words '.repeat(1500)}`;
  for (let n = from; n < from + count; n++)
    await manager.withWriter(id, async () => {
      const { meta, messages, thread: known } = (await manager.journal(id).projection())!;
      const state = (known ?? thread([], { id })) as unknown as RecordedThread;
      const own = turn(`turn-${n}`, 'in_progress');
      state.turns.push(own);
      const save = () => manager.materialize(meta!, messages, state);
      const recorder = new RequestRecorder(manager.journal(id), own.id);
      await save();
      for (const role of ['user', 'assistant'] as const) {
        const said = says(role, text(n));
        await manager.record(id, [
          { type: 'message.observed', turnId: own.id, payload: { message: said } },
        ]);
        recorder.appended(said);
        messages.push(said);
        own.items.push({ message: said });
        await save();
        if (role === 'user')
          await recorder.asking('p', { model: 'm', systemPrompt: 's', tools: [], messages });
      }
      own.status = 'completed';
      await save();
    });
}
const journalsOf = async (id: string) =>
  (await readdir(manager.journal(id).directory)).filter((name) => name.startsWith('journal-'));
const filesOf = async (id: string) => {
  const { directory } = manager.journal(id);
  const names = await journalsOf(id);
  return { directory, names, bytes: (await stat(join(directory, names[0]!))).size };
};

describe('a long session', () => {
  it('grows with what was said, and still has all of it', async () => {
    const { id } = await manager.create('/work');
    await converse(id, 16);
    const { names, bytes } = await filesOf(id);
    // The messages are 0.3 MB. Recording everything each time would be 20 MB.
    expect(names).toHaveLength(1);
    expect(bytes).toBeLessThan(2_500_000);

    const journal = manager.journal(id);
    const events = (await journal.read())!;
    const { messages, thread: state } = projectJournal(events);
    expect(messages).toHaveLength(32);
    expect(state!.turns).toHaveLength(16);
    expect(events.filter(({ type }) => type === 'message.observed')).toHaveLength(32);

    // What the model got, a long time ago and in the end.
    const steps = recordedSteps(events);
    expect(steps).toHaveLength(16);
    for (const index of [0, 8, 15]) {
      const request = await rebuildRequest(journal, steps[index]!.seq);
      expect(request.messages).toEqual(messages.slice(0, 2 * index + 1));
    }
    // Each request names what is new in it, and not all that was said before.
    const requests = events.filter(({ type }) => type === 'extension.request');
    expect(Math.max(...requests.map((event) => JSON.stringify(event).length))).toBeLessThan(1000);
  });

  it('is read by others at any time while it is compacted', async () => {
    const { id } = await manager.create('/work');
    await converse(id, 2);
    const reader = new SessionManager({ root: manager.root });
    let over = false;
    let last = 0;
    const writing = converse(id, 14, 2).finally(() => (over = true));
    const generations = new Set<string>();
    while (!over) {
      const { thread: state } = (await reader.journal(id).projection())!;
      const { length } = (state as unknown as RecordedThread).turns;
      expect(length).toBeGreaterThanOrEqual(last);
      last = length;
      for (const name of await journalsOf(id)) generations.add(name);
    }
    await writing;
    expect(generations.size).toBeGreaterThan(2);
    expect(last).toBeGreaterThan(8);
  });

  it('goes on from the committed file when a compact copy was cut short', async () => {
    const { id } = await manager.create('/work');
    await converse(id, 3);
    const { directory, names } = await filesOf(id);
    // A crash came after the copy and before the manifest that names it.
    await writeFile(join(directory, 'journal-00000000-0000-0000-0000-000000000000.jsonl'), '{"cut');
    await converse(id, 1, 3);
    expect((await manager.load(id))!.messages).toHaveLength(8);
    await converse(id, 8, 4);
    expect((await manager.load(id))!.messages).toHaveLength(24);
    const after = await filesOf(id);
    // Both are gone: what was cut short, and what the compact one replaced.
    expect(after.names).toHaveLength(1);
    expect(after.names).not.toEqual(names);
  });

  it('does not trust what it knows when somebody changed the files', async () => {
    const { id } = await manager.create('/work');
    await converse(id, 1);
    await manager.withWriter(id, async () => {
      await manager.append(id, says('user', 'more'));
      const manifest = join(manager.journal(id).directory, 'manifest.json');
      const own = JSON.parse(await readFile(manifest, 'utf8'));
      await writeFile(manifest, JSON.stringify({ ...own, sha256: 'a'.repeat(64) }));
      await expect(manager.append(id, says('user', 'no'))).rejects.toThrow('checksum');
      await writeFile(manifest, JSON.stringify(own));
      await manager.append(id, says('user', 'yes'));
    });
    expect((await manager.load(id))!.messages.at(-1)).toEqual(says('user', 'yes'));
  });

  it('is read once for all that a turn writes', async () => {
    const { id } = await manager.create('/work');
    const reads = vi.spyOn(SessionJournal.prototype as never, 'committed');
    await converse(id, 1);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('looks again when the file it was sent to is gone', async () => {
    const { id } = await manager.create('/work');
    const journal = manager.journal(id);
    const own = JSON.parse(await readFile(join(journal.directory, 'manifest.json'), 'utf8'));
    const old = { ...own, generation: '00000000-0000-0000-0000-000000000000' };
    // The manifest was read, and then came the compact copy.
    const manifest = vi.spyOn(SessionJournal.prototype as never, 'manifest') as unknown as {
      mockResolvedValueOnce(value: unknown): unknown;
      mockResolvedValue(value: unknown): unknown;
    };
    manifest.mockResolvedValueOnce(old);
    expect(await journal.read()).toHaveLength(1);
    // Without a newer one it is lost, and not just late.
    manifest.mockResolvedValue(old);
    await expect(journal.read()).rejects.toThrow('ENOENT');
  });

  it('leaves nothing behind its end that a crash wrote', async () => {
    const { id } = await manager.create('/work');
    const { directory, names, bytes } = await filesOf(id);
    await appendFile(join(directory, names[0]!), 'x'.repeat(5000));
    await manager.append(id, says('user', 'short'));
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    expect((await filesOf(id)).bytes).toBe(manifest.bytes);
    expect(manifest.bytes).toBeGreaterThan(bytes);
  });

  it('is not written to by who does not know what is required for it', async () => {
    const { id } = await manager.create('/work');
    const journal = manager.journal(id);
    const { directory, names } = await filesOf(id);
    const file = join(directory, names[0]!);
    const [first] = (await journal.read())!;
    const required = { type: 'extension.later', payload: { required: true } };
    const line = JSON.stringify({ ...first, ...required, seq: 2, eventId: 'later' }) + '\n';
    const text = (await readFile(file, 'utf8')) + line;
    await writeFile(file, text);
    const manifest = join(directory, 'manifest.json');
    const own = JSON.parse(await readFile(manifest, 'utf8'));
    const sha256 = createHash('sha256').update(text).digest('hex');
    await writeFile(manifest, JSON.stringify({ ...own, cursor: 2, bytes: text.length, sha256 }));
    expect(await journal.read()).toHaveLength(2);
    await expect(manager.append(id, says('user', 'no'))).rejects.toThrow('required extension');
    await expect(manager.delete(id)).rejects.toThrow('required extension');
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  it('has a request whose message is only in a later record', async () => {
    const { id } = await manager.create('/work');
    const { meta } = (await manager.load(id))!;
    const a = says('user', 'a');
    const large = thread([turn('x', 'completed', ['x'.repeat(200_000)])], { id }) as never;
    await manager.withWriter(id, async () => {
      await manager.materialize(meta, [a]);
      const request = { model: 'm', systemPrompt: 's', tools: [], messages: [a] };
      await new RequestRecorder(manager.journal(id), 't').asking('p', request);
      // The model's history starts anew, with the same message in it.
      await manager.materialize(meta, [says('user', 'sum'), a], large);
      for (let n = 0; n < 3; n++) await manager.materialize(meta, [says('user', 'sum'), a], large);
    });
    const events = (await manager.journal(id).read())!;
    // The copy that the request was made with is gone.
    expect(events.map(({ type }) => type).indexOf('context.checkpoint')).toBeGreaterThan(
      events.findIndex(({ type }) => type === 'extension.request'),
    );
    expect(events.some(({ payload }) => payload.copied)).toBe(false);
    const [step] = recordedSteps(events);
    const { messages } = await rebuildRequest(manager.journal(id), step!.seq);
    expect(messages).toEqual([a]);

    await manager.record(id, [{ type: 'extension.request', payload: { keep: 9, add: [] } }]);
    const { length } = (await manager.journal(id).read())!;
    await expect(rebuildRequest(manager.journal(id), length)).rejects.toThrow('incomplete');
  });

  it('knows the result of a tool although the call was copied after it', async () => {
    const { id } = await manager.create('/work');
    const { meta } = (await manager.load(id))!;
    const call: StoredMessage = {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
    };
    const tool = { turnId: 't', callId: 't1' };
    await manager.record(id, [
      { type: 'message.observed', turnId: 't', payload: { message: call } },
      { type: 'tool.intent', ...tool, payload: { name: 'Bash' } },
      { type: 'tool.result', ...tool, payload: { name: 'Bash', result: { content: 'done' } } },
    ]);
    await manager.materialize(meta, [call]);
    const events = (await manager.journal(id).read())!;
    expect(events.at(-1)).toMatchObject({ type: 'message.appended', payload: { copied: true } });
    expect(recoverToolResults([call], events)!.content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'done', is_error: false },
    ]);
  });

  it('gives out what can be changed without changing the record', async () => {
    const { id } = await manager.create('/work');
    await converse(id, 1);
    await manager.withWriter(id, async () => {
      const first = (await manager.journal(id).projection())!;
      const copy = structuredClone(first);
      (first.thread as unknown as RecordedThread).turns.pop();
      first.messages[0]!.content.pop();
      (await manager.journal(id).read())!.pop();
      expect(await manager.journal(id).projection()).toEqual(copy);
    });
  });
});
