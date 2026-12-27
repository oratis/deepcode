import { runAgent, SessionManager, ToolRegistry, type Provider } from '@deepcode/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runRequestsCommand } from './requests-cmd.js';

let home: string;
let cwd: string;
let sessionsRoot: string;
let manager: SessionManager;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dc-requests-cli-'));
  cwd = join(home, 'project');
  sessionsRoot = join(home, 'sessions');
  manager = new SessionManager({ root: sessionsRoot });
});
afterEach(() => rm(home, { recursive: true, force: true }));

async function call(args: string[], json = false): Promise<[number, string, string]> {
  const texts = ['', ''];
  const [output, errOutput] = texts.map((_, i) =>
    new PassThrough().on('data', (chunk: Buffer) => (texts[i] += chunk.toString())),
  );
  const code = await runRequestsCommand(args, { cwd, sessionsRoot, json, output, errOutput });
  return [code, texts[0]!, texts[1]!];
}

async function converse(...texts: string[]): Promise<string> {
  const { id } = await manager.create(cwd);
  const provider: Provider = {
    name: 'scripted',
    runTurn: async () => ({
      content: [{ type: 'text', text: 'fine' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 7, reasoningTokens: 0, cacheReadTokens: 0 },
    }),
  };
  for (const userMessage of texts)
    await runAgent({
      ...{ provider, userMessage, cwd, mode: 'default', model: 'deepseek-chat' },
      tools: new ToolRegistry(),
      systemPrompt: 'be useful',
      session: { manager, id },
    });
  return id;
}

describe('deepcode requests', () => {
  it('lists what was sent in the latest session here, or in the one named', async () => {
    const id = await converse('hello', 'again');
    const [code, text] = await call([]);
    expect(code).toBe(0);
    expect(text).toContain(`Session ${id}`);
    expect(text).toMatch(/\n2 {2}\S+ {2}deepseek-chat {2}1 messages, 120 → 7 tokens, end_turn\n/);
    expect(await call([id])).toEqual([0, text, '']);
    const [, json] = await call([id], true);
    expect(JSON.parse(json)).toMatchObject({ session: id, requests: [{ step: 1 }, { step: 1 }] });
  });

  it('prints one of them in full', async () => {
    const id = await converse('hello');
    const [code, text] = await call([id, '1']);
    expect(code).toBe(0);
    const request = JSON.parse(text) as { tools: Array<{ name: string }> };
    expect(request).toMatchObject({
      model: 'deepseek-chat',
      systemPrompt: 'be useful',
      messages: [{ role: 'user', content: [{ text: expect.stringMatching(/\n\nhello$/) }] }],
    });
    expect(request.tools.map(({ name }) => name)).toContain('Read');
  });

  it('says what is missing', async () => {
    expect(await call([])).toEqual([
      2,
      '',
      expect.stringContaining('No session in this directory'),
    ]);
    expect(await call(['nobody'])).toEqual([1, '', 'No session nobody\n']);
    expect(await call(['../x'])).toEqual([1, '', expect.stringMatching(/\S/)]);
    const id = await converse('hello');
    for (const number of ['0', '2', 'x'])
      expect(await call([id, number])).toEqual([2, '', expect.stringContaining('has 1.')]);
    const empty = await manager.create(cwd);
    expect(await call([empty.id])).toEqual([0, expect.stringContaining('no requests'), '']);
  });
});
