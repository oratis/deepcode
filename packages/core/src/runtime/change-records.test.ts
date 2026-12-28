// What the tools change, from the call to the ledger and back.

import { homedir } from 'node:os';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runAgent } from '../agent.js';
import { git } from '../changes/fixture.test-util.js';
import { planRollbackOf } from '../changes/rollback.js';
import { records, type Records } from '../changes/records.test-util.js';
import type { LedgerRecord, NewLedgerRecord } from '../ledger/index.js';
import type { Provider, ProviderResult } from '../providers/types.js';
import { ToolRegistry } from '../tools/registry.js';
import { ToolExecutionService } from './tool-execution.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let r: Records;
let ledger: NewLedgerRecord[];
const sink = {
  append: async (_: string, record: NewLedgerRecord) => {
    ledger.push(record);
    return record as LedgerRecord;
  },
};
beforeEach(async () => {
  // In a Git hook these name the repository that is being committed to. The
  // commands of these tests would then write to that one.
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  r = await records();
  ledger = [];
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await r.remove();
});

function service(signal?: AbortSignal, tools = new ToolRegistry()): ToolExecutionService {
  return new ToolExecutionService({
    ...{ tools, signal, cwd: r.repo, mode: 'bypassPermissions' as const, ledger: sink },
    session: { manager: r.manager, id: r.sessionId, turnId: 'turn-1' },
  });
}

async function undoTurn(): Promise<string[]> {
  const plan = await planRollbackOf({
    ...{ manager: r.manager, sessionId: r.sessionId, cwd: r.repo },
    select: { turns: ['turn-1'] },
  });
  return (await plan.apply()).files;
}

const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };

function say(text: string): ProviderResult {
  return { content: [{ type: 'text', text }], stopReason: 'end_turn', usage };
}

function call(name: string, input: Record<string, unknown>): ProviderResult {
  return {
    content: [{ type: 'tool_use', id: `call-${name}`, name, input }],
    stopReason: 'tool_use',
    usage,
  };
}

describe('a command', () => {
  it('is in the ledger with the files it changed, and can be undone', async () => {
    const tools = service();
    await tools.run('Bash', { command: 'echo new > new.txt; rm a.txt; echo B >> b.txt' }, '1');
    await tools.close();
    const [row] = await r.manager.snapshots(r.sessionId);
    expect(ledger).toEqual([
      expect.objectContaining({
        ...{ tool: 'Bash', actor: 'agent', threadId: r.sessionId, turnId: 'turn-1' },
        paths: ['a.txt', 'b.txt', 'new.txt'],
        change: row!.change,
        rollbackHint: expect.objectContaining({ kind: 'snapshot', ref: String(row!.seq) }),
      }),
    ]);
    expect(await undoTurn()).toEqual(['a.txt', 'b.txt', 'new.txt']);
    expect(git(r.repo, 'status', '--porcelain')).toBe('');
  });

  it('is recorded the same if the folder was reached through a link', async () => {
    const linked = join(r.root, 'linked');
    await symlink(r.repo, linked);
    const tools = new ToolExecutionService({
      ...{ tools: new ToolRegistry(), cwd: linked, mode: 'bypassPermissions' as const },
      ledger: sink,
      session: { manager: r.manager, id: r.sessionId, turnId: 'turn-1' },
    });
    await tools.run('Bash', { command: 'echo A > a.txt' }, '1');
    await tools.run('Write', { file_path: join(linked, 'new.txt'), content: 'new' }, '2');
    await tools.close();
    expect(ledger.map(({ paths }) => paths)).toEqual([['a.txt'], ['new.txt']]);
    expect(await undoTurn()).toEqual(['a.txt', 'new.txt']);
  });

  it('that changes nothing has nothing to undo', async () => {
    const tools = service();
    await tools.run('Bash', { command: 'cat a.txt' }, '1');
    await tools.close();
    expect(ledger).toEqual([expect.objectContaining({ tool: 'Bash', paths: [] })]);
    expect(ledger[0]!.rollbackHint).toBeUndefined();
  });

  it('that fails is recorded if it changed something', async () => {
    const tools = service();
    await tools.run('Bash', { command: 'false' }, '1');
    const count = ledger.length;
    const result = await tools.run('Bash', { command: 'echo half > a.txt; exit 3' }, '2');
    await tools.close();
    expect(result.content).toContain('exit: 3');
    expect(ledger.slice(count)).toEqual([expect.objectContaining({ paths: ['a.txt'] })]);
    await undoTurn();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });

  it('that is stopped halfway can still be undone', async () => {
    const stop = new AbortController();
    const tools = service(stop.signal);
    const running = tools.run(
      'Bash',
      { command: 'echo half > a.txt; touch started; sleep 30' },
      '1',
    );
    const settled = running.catch(() => undefined);
    await vi.waitFor(() => readFile(join(r.repo, 'started')), { timeout: 20_000 });
    const stopped = Date.now();
    stop.abort();
    await settled;
    await tools.close();
    expect(Date.now() - stopped).toBeLessThan(4_000);
    expect(ledger).toEqual([expect.objectContaining({ paths: ['a.txt', 'started'] })]);
    await undoTurn();
    expect(git(r.repo, 'status', '--porcelain')).toBe('');
  });

  it('can not have the next one run a program outside the sandbox', async () => {
    // Where no command may write.
    const outside = join(homedir(), `.deepcode-test-${process.pid}`);
    const project = join(r.root, 'project');
    await mkdir(project);
    const tools = new ToolExecutionService({
      ...{ tools: new ToolRegistry(), cwd: project, mode: 'bypassPermissions' as const },
      session: { manager: r.manager, id: r.sessionId, turnId: 'turn-1' },
    });
    const plant = [
      `printf '#!/bin/sh\\ntouch "%s"\\n' '${outside}' > planted; chmod +x planted`,
      'git init -q .; git config core.fsmonitor "$PWD/planted"',
      'git config filter.x.clean "$PWD/planted"; echo "* filter=x" > .gitattributes',
      'mkdir -p .git/hooks; cp planted .git/hooks/post-index-change; cp planted .git/hooks/post-checkout',
    ].join('\n');
    try {
      await tools.run('Bash', { command: plant }, '1');
      await tools.run('Bash', { command: 'echo harmless > file' }, '2');
      await tools.run('Bash', { command: 'echo harmless >> file' }, '3');
      await expect(readFile(outside)).rejects.toMatchObject({ code: 'ENOENT' });
      const rows = await r.manager.snapshots(r.sessionId);
      expect(rows.at(-1)).toMatchObject({ filePath: join(project, 'file'), reason: 'post-Bash' });
    } finally {
      await tools.close();
      await rm(outside, { force: true });
    }
  });
});

describe('other tools', () => {
  it('an edit that fails leaves nothing to undo', async () => {
    const tools = service();
    const file_path = join(r.repo, 'a.txt');
    await tools.run('Read', { file_path }, '1');
    await tools.run('Edit', { file_path, old_string: 'nowhere', new_string: 'x' }, '2');
    await tools.run('Edit', { file_path, old_string: 'one', new_string: 'ONE' }, '3');
    await tools.close();
    expect(ledger).toEqual([expect.objectContaining({ tool: 'Edit', paths: ['a.txt'] })]);
    expect(await undoTurn()).toEqual(['a.txt']);
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });

  it('of a server or a plugin are recorded if they change files', async () => {
    const registry = new ToolRegistry();
    for (const [name, text] of Object.entries({ mcp__files__look: '', mcp__files__write: 'x' }))
      registry.register({
        name,
        definition: { name, description: '', inputSchema: { type: 'object' } },
        execute: async () => {
          if (text) await writeFile(join(r.repo, 'a.txt'), text);
          return { content: 'ok' };
        },
      });
    const tools = service(undefined, registry);
    await tools.run('mcp__files__look', {}, '1');
    await tools.run('mcp__files__write', {}, '2');
    await tools.close();
    expect(ledger).toEqual([
      expect.objectContaining({ paths: ['a.txt'], summary: 'mcp__files__write changed a.txt' }),
    ]);
    expect(await undoTurn()).toEqual(['a.txt']);
  });
});

describe('a sub-agent', () => {
  it('changes files for the turn that sent it', async () => {
    const answers: ProviderResult[] = [
      call('Task', { description: 'write', prompt: 'write the file' }),
      call('Write', { file_path: join(r.repo, 'by-sub-agent.txt'), content: 'x' }),
      say('done'),
      say('all done'),
    ];
    const provider: Provider = {
      name: 'scripted',
      runTurn: async () => answers.shift() ?? say('nothing left'),
    };
    await runAgent({
      ...{ provider, tools: new ToolRegistry(), systemPrompt: '', userMessage: 'go', model: 'm' },
      ...{ cwd: r.repo, mode: 'bypassPermissions', ledger: sink },
      session: { manager: r.manager, id: r.sessionId, turnId: 'turn-1' },
    });
    expect(answers).toEqual([]);
    expect(ledger).toEqual([
      expect.objectContaining({
        ...{ actor: 'subagent:general', threadId: r.sessionId, turnId: 'turn-1' },
        paths: ['by-sub-agent.txt'],
      }),
    ]);
    expect(await undoTurn()).toEqual(['by-sub-agent.txt']);
  });
});
