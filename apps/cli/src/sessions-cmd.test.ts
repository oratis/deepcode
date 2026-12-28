import { SessionManager, type StoredMessage } from '@deepcode/core';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runSessionsCommand } from './sessions-cmd.js';

let home: string;
let sessionsRoot: string;
let manager: SessionManager;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dc-sessions-cli-'));
  sessionsRoot = join(home, 'sessions');
  manager = new SessionManager({ root: sessionsRoot });
  await mkdir(sessionsRoot);
});
afterEach(() => rm(home, { recursive: true, force: true }));

async function call(args: string[], json = false): Promise<[number, string, string]> {
  const texts = ['', ''];
  const [output, errOutput] = texts.map((_, i) =>
    new PassThrough().on('data', (chunk: Buffer) => (texts[i] += chunk.toString())),
  );
  const code = await runSessionsCommand(args, {
    ...{ sessionsRoot, json },
    ...{ output: output!, errOutput: errOutput! },
  });
  return [code, texts[0]!, texts[1]!];
}

const said = (text: string): StoredMessage => ({ role: 'user', content: [{ type: 'text', text }] });

/** As DeepCode 0.4 wrote it. */
async function old(id: string): Promise<string> {
  const records = [
    { type: 'session_meta', schema_version: 1, id, cwd: '/work', title: 'Fix the build' },
    { type: 'message', schema_version: 1, ...said('why is it red?') },
  ];
  const text = records.map((record) => `${JSON.stringify(record)}\n`).join('');
  await writeFile(join(sessionsRoot, `${id}.v1.jsonl`), text);
  await mkdir(join(sessionsRoot, id));
  await writeFile(join(sessionsRoot, id, 'todos.json'), '[]');
  return text;
}

describe('deepcode sessions', () => {
  it('lists every session with its state, and fails if one cannot be read', async () => {
    const { id } = await manager.create('/work', { title: 'New one' });
    await old('older');
    const [code, text] = await call([]);
    expect(code).toBe(0);
    expect(text).toContain(`${id}  New one\n    ready, 0 messages, `);
    expect(text).toContain('older  Fix the build\n    from an older DeepCode, 1 messages, ');
    expect(text).toContain('2 sessions, 1 ready, 1 from an older DeepCode\n');
    expect(await call(['check'])).toEqual([0, text, '']);

    await writeFile(join(sessionsRoot, 'torn.v1.jsonl'), 'nonsense\n{}\n');
    const [failed, all] = await call([]);
    expect(failed).toBe(1);
    expect(all).toContain('torn  (no title)\n    CANNOT BE READ\n');
    const [, json] = await call([], true);
    expect(JSON.parse(json).sessions).toHaveLength(3);
    expect((await call(['check', id]))[0]).toBe(0);
    expect(await call(['check', 'nobody'])).toEqual([1, '', 'No session nobody\n']);
  });

  it('shows an import first, then does it and compares', async () => {
    const source = await old('older');
    const [code, plan] = await call(['import', 'older', '--dry-run']);
    expect(code).toBe(0);
    expect(plan).toContain('Would import session older\n');
    expect(plan).toContain('1 messages, 1 other files\n');
    expect(plan).toContain('without  turn-lifecycle, approval-history, execution-intents');
    expect(plan).toContain('Nothing was written.\n');
    expect(await readdir(home)).toEqual(['sessions']);

    const [done, report] = await call(['import', 'older']);
    expect(done).toBe(0);
    expect(report).toContain('Read back and compared.');
    expect(report).toContain(/sha256 .*\n/.exec(plan)![0]);
    expect((await manager.load('older'))?.messages).toMatchObject([said('why is it red?')]);
    expect(await readFile(join(sessionsRoot, 'older.v1.jsonl'), 'utf8')).toBe(source);
    expect(await call(['import', 'older'])).toEqual([
      0,
      'Session older is already in the new format.\n',
      '',
    ]);
    expect((await call(['check', 'older']))[1]).toContain('The old files are as they were.');
  });

  it('refuses what it cannot take over, and leaves nothing behind', async () => {
    await old('sdk');
    await mkdir(join(sessionsRoot, 'sdk', 'claude-sdk'));
    const torn = await old('torn');
    await writeFile(join(sessionsRoot, 'torn.v1.jsonl'), torn.replace('"type":"message"', '"type'));
    for (const [id, reason] of [
      ['sdk', 'read-only'],
      ['torn', 'torn'],
      ['nobody', 'No session nobody'],
    ] as const)
      for (const flags of [[], ['--dry-run']]) {
        const [code, output, error] = await call(['import', id, ...flags]);
        expect([code, output]).toEqual([1, '']);
        expect(error).toContain(reason);
        expect(await manager.journal(id).read()).toBeNull();
      }
  });

  it.each([['impotr', 'x'], ['import'], ['import', 'a', 'b'], ['check', '--dry-run']])(
    'explains itself for %s %s',
    async (...args) => {
      const [code, output, error] = await call(args);
      expect([code, output]).toEqual([2, '']);
      expect(error).toContain('Usage:');
    },
  );
});
