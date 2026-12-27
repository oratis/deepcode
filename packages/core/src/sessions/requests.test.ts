// What is on record of the requests to a model, against what the model got.

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runAgent, type RunAgentOptions } from '../agent.js';
import type { ProviderResult, ProviderRunOpts } from '../providers/types.js';
import { ToolRegistry } from '../tools/registry.js';
import { SessionManager } from './manager.js';
import { rebuildRequest, recordedSteps, type ModelRequest } from './requests.js';

const usage = { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cacheReadTokens: 0 };
const say = (text: string): ProviderResult => ({
  content: [{ type: 'text', text }],
  stopReason: 'end_turn',
  usage,
});
const read = (file_path: string, id: string, used = usage): ProviderResult => ({
  content: [
    { type: 'thinking', text: 'hm' },
    { type: 'tool_use', id, name: 'Read', input: { file_path } },
  ],
  stopReason: 'tool_use',
  usage: used,
});

let root: string;
let manager: SessionManager;
let id: string;
/** What the provider was given, one by one. */
let got: ModelRequest[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dc-requests-'));
  manager = new SessionManager({ root: join(root, 'sessions') });
  ({ id } = await manager.create(root));
  got = [];
});
afterEach(() => rm(root, { recursive: true, force: true }));

function run(
  turnId: string,
  answer: (request: ProviderRunOpts) => ProviderResult | Promise<ProviderResult>,
  options: Partial<RunAgentOptions> = {},
) {
  return runAgent({
    provider: {
      name: 'scripted',
      runTurn: async (request) => {
        const { model, systemPrompt, tools, messages, maxTokens, temperature, reasoning } = request;
        // A summary is asked for by the same provider, but is no step.
        if (tools.length > 0)
          got.push(
            structuredClone({
              ...{ model, systemPrompt, tools, messages, maxTokens, temperature, reasoning },
            }),
          );
        return answer(request);
      },
    },
    tools: new ToolRegistry(),
    systemPrompt: 'be useful',
    model: 'some-model',
    cwd: root,
    mode: 'bypassPermissions',
    session: { manager, id, turnId },
    ...options,
  });
}

const journal = () => manager.journal(id);
const steps = async () => recordedSteps((await journal().read())!);
const rebuilt = async () =>
  Promise.all((await steps()).map(({ seq }) => rebuildRequest(journal(), seq)));
const parts = () => readdir(join(journal().directory, 'requests'));

describe('the record of requests', () => {
  it('gives back each request exactly, over several turns', async () => {
    await writeFile(join(root, 'a.txt'), 'content of a');
    const first = await run('t1', () => (got.length === 1 ? read('a.txt', 'c1') : say('one')), {
      userMessage: 'read a',
      temperature: 0.2,
      maxTokens: 4000,
      reasoning: 'high',
    });
    // Another prompt and another model, on top of the same conversation.
    await run('t2', () => say('two'), {
      userMessage: 'thanks',
      history: first.history,
      systemPrompt: 'be brief',
      model: 'other-model',
      allowedTools: ['Read'],
    });
    expect(got).toHaveLength(3);
    expect(await rebuilt()).toEqual(got);
    expect(await steps()).toMatchObject([
      { turnId: 't1', step: 1, provider: 'scripted', model: 'some-model', messages: 1 },
      { turnId: 't1', step: 2, messages: 3, outcome: { stopReason: 'end_turn', usage } },
      { turnId: 't2', step: 1, model: 'other-model', messages: 5 },
    ]);
    // Two prompts and two sets of tools. The messages are in the journal.
    expect(await parts()).toHaveLength(4);
  });

  it('gives it back as it was after old output was cut and a summary written', async () => {
    const page = Array.from({ length: 120 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    for (let i = 0; i < 9; i++) await writeFile(join(root, `${i}.txt`), page);
    await run(
      't1',
      ({ tools }) => {
        if (tools.length === 0) return say('summary of it all');
        const n = got.length;
        if (n > 9) return say('done');
        // Cutting is enough for the first, and not for the second.
        const inputTokens = n === 7 ? 9_000 : n === 9 ? 40_000 : 100;
        return read(`${n - 1}.txt`, `c${n}`, { ...usage, inputTokens });
      },
      { userMessage: 'read them', autoCompact: { contextWindow: 10_000 } },
    );
    const texts = JSON.stringify(got.map(({ messages }) => messages));
    expect(texts).toContain('removed to save context');
    expect(texts).toContain('summary of it all');
    expect(await rebuilt()).toEqual(got);
  });

  it('takes messages that the journal never had', async () => {
    const history = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'from elsewhere' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'yes' }] },
    ];
    await run('t1', () => say('done'), { userMessage: 'go on', history });
    expect(got[0]!.messages).toHaveLength(3);
    expect(await rebuilt()).toEqual(got);
  });

  it.each([
    ['fails', new Error('overloaded'), 'error', 'overloaded'],
    ['is stopped', new DOMException('stopped', 'AbortError'), 'aborted', undefined],
  ])('says how a step ended that %s', async (_, thrown, stopReason, error) => {
    const result = await run('t1', () => Promise.reject(thrown), { userMessage: 'go' });
    expect(result.stopReason).toBe(stopReason);
    expect((await steps()).map(({ outcome }) => outcome)).toEqual([{ stopReason, error }]);
    expect(await rebuilt()).toEqual(got);
  });

  it('has a request before the model is asked', async () => {
    let known: unknown;
    await run(
      't1',
      async () => {
        known = await steps();
        return say('done');
      },
      { userMessage: 'go' },
    );
    expect(known).toMatchObject([{ step: 1, messages: 1 }]);
    expect(known).not.toMatchObject([{ outcome: expect.anything() }]);
  });

  it('is private, and says so when it was tampered with', async () => {
    await run('t1', () => say('done'), { userMessage: 'go' });
    const directory = join(journal().directory, 'requests');
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    for (const name of await parts()) {
      const path = join(directory, name);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      if ((await readFile(path, 'utf8')) === '"be useful"') await writeFile(path, '"be evil"');
    }
    const [step] = await steps();
    await expect(rebuildRequest(journal(), step!.seq)).rejects.toThrow('was changed');
    await expect(rebuildRequest(journal(), 1)).rejects.toThrow('No request');
    await expect(rebuildRequest(journal(), 9_999)).rejects.toThrow('No request');
  });

  it('goes with the session', async () => {
    await run('t1', () => say('done'), { userMessage: 'go' });
    await journal().erase();
    await expect(parts()).rejects.toThrow('ENOENT');
  });
});
