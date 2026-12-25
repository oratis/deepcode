import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProtocolRuntime, type ModelUsage, type ThreadSnapshot } from '@deepcode/protocol';
import { afterEach, describe, expect, it } from 'vitest';

import { CanonicalThreadStore } from './store.js';
import { usageSummary } from './usage-summary.js';

const flash: ModelUsage = {
  model: 'deepseek-flash',
  inputTokens: 1_000_000,
  cacheReadTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};
// Noon in UTC is outside the hours at which prices double, and the 2nd is a Saturday anyway.
const turn = (id: string, startedAt: string, models?: ModelUsage[]) => ({
  id,
  threadId: 't',
  status: 'completed' as const,
  startedAt,
  items: [],
  ...(models ? { usage: { models, contextTokens: 0 } } : {}),
});
const thread = (id: string, cwd: string, turns: ThreadSnapshot['turns']): ThreadSnapshot => ({
  id,
  cwd,
  createdAt: '',
  updatedAt: '',
  turns,
});

describe('usageSummary', () => {
  it('adds up by day, folder and model, newest day first', () => {
    const { rows, unrecordedTurns } = usageSummary([
      thread('a', '/one', [
        turn('1', '2027-01-01T12:00:00Z', [flash]),
        turn('2', '2027-01-02T12:00:00Z', [flash, { ...flash, model: 'glm-5' }]),
        turn('3', '2027-01-02T12:30:00Z', [flash]),
        turn('4', '2027-01-02T12:45:00Z'),
        { ...turn('5', '2027-01-02T12:50:00Z'), status: 'in_progress' },
      ]),
      thread('b', '/two', [turn('6', '2027-01-02T12:00:00Z', [flash])]),
    ]);
    expect(
      rows.map((row) => [row.day, row.cwd, row.model, row.turns, row.inputTokens, row.costYuan]),
    ).toEqual([
      ['2027-01-02', '/one', 'deepseek-flash', 2, 2_000_000, 2],
      ['2027-01-02', '/one', 'glm-5', 1, 1_000_000, null],
      ['2027-01-02', '/two', 'deepseek-flash', 1, 1_000_000, 1],
      ['2027-01-01', '/one', 'deepseek-flash', 1, 1_000_000, 1],
    ]);
    // The running turn is neither recorded nor missing yet.
    expect(unrecordedTurns).toBe(1);
  });

  it('counts the turns a fork repeats once', () => {
    const paid = turn('1', '2027-01-02T12:00:00Z', [flash]);
    const { rows } = usageSummary([
      thread('a', '/one', [paid]),
      thread('fork', '/one', [paid, turn('2', '2027-01-02T13:00:00Z', [flash])]),
    ]);
    expect(rows).toMatchObject([{ turns: 2, costYuan: 2 }]);
  });
});

describe('the store behind it', () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('keeps usage on disk, in forks, and after a session is archived but not deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deepcode-usage-'));
    roots.push(root);
    const open = () => new CanonicalThreadStore(join(root, 'threads-v1'), join(root, 'sessions'));
    const runtime = new ProtocolRuntime({ store: open() });
    const { id } = await runtime.startThread('/one');
    const started = await runtime.startTurn(id, { text: 'hello' });
    const usage = { models: [flash], contextTokens: 7 };
    await runtime.completeTurn(id, started.id, usage);
    const fork = await runtime.forkThread(id);

    expect((await open().load(id))?.turns[0]?.usage).toEqual(usage);
    // Its thread is still named, so a client can tell what the fork itself spent.
    expect((await open().load(fork.id))?.turns[0]).toMatchObject({ threadId: id, usage });

    const turns = async () => usageSummary(await open().recorded()).rows[0]?.turns;
    await runtime.archiveThread(id);
    await runtime.deleteThread(fork.id);
    expect(await open().list()).toEqual([]);
    expect(await turns()).toBe(1);
  });
});
