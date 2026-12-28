// What DeepSeek is asked for: which model, whether it thinks, and what it gets
// back of its own thinking. Every other server gets the names as they are.

import { describe, expect, it } from 'vitest';
import type { StoredMessage } from '../types.js';
import { DEEPSEEK_EFFORT_PARAMS, ModelCatalog } from './catalog.js';
import { DeepSeekProvider } from './deepseek.js';
import type { ProviderRunOpts } from './types.js';

const catalog = new ModelCatalog();

type Body = Record<string, unknown> & { messages: Array<Record<string, unknown>> };

async function bodyOf(
  opts: Partial<ProviderRunOpts>,
  baseURL?: string,
  answer: unknown = { content: 'done' },
): Promise<Body> {
  let body: Body | undefined;
  await new DeepSeekProvider({
    apiKey: 'sk-test',
    baseURL,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Body;
      const chunk = { choices: [{ delta: answer, finish_reason: 'stop' }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  }).runTurn({
    model: 'deepseek-chat',
    systemPrompt: '',
    tools: [{ name: 'Read', description: 'reads', inputSchema: { type: 'object' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...opts,
  });
  return body!;
}

const thought = (text: string, model: string, provider = 'deepseek') =>
  ({ type: 'thinking', text, provider, model }) as const;
const call = (id: string) => ({ type: 'tool_use', id, name: 'Read', input: {} }) as const;
const result = (id: string): StoredMessage => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content: 'text' }],
});

describe('a request to DeepSeek', () => {
  it('sends the default model as Flash without thinking', async () => {
    const body = await bodyOf({ maxTokens: 3000, temperature: 0.4 });
    expect(body).toMatchObject({
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      temperature: 0.4,
      max_tokens: 3000,
    });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['deepseek-reasoner', 'deepseek-flash'],
    ['deepseek-v4-flash', 'deepseek-flash'],
    ['deepseek-flash', 'deepseek-flash'],
    ['deepseek-v4-pro', 'deepseek-v4-pro'],
  ])('sends %s as %s with thinking', async (model, sent) => {
    const body = await bodyOf({ model, ...catalog.parameters(model, 'max') });
    expect(body).toMatchObject({
      model: sent,
      thinking: { type: 'enabled' },
      reasoning_effort: 'max',
    });
    // It has no effect while thinking.
    expect(body).not.toHaveProperty('temperature');
    // Thinking counts as output, so 8K would cut answers off.
    expect(body.max_tokens).toBeGreaterThanOrEqual(65_536);
  });

  it('thinks at the default effort, with room for it, when nothing is said', async () => {
    expect(await bodyOf({ model: 'deepseek-v4-pro' })).toMatchObject({
      reasoning_effort: 'high',
      max_tokens: 65_536,
    });
  });

  it('can be told not to think', async () => {
    const messages: StoredMessage[] = [
      { role: 'assistant', content: [thought('hm', 'deepseek-flash'), call('1')] },
      result('1'),
    ];
    const body = await bodyOf({
      model: 'deepseek-flash',
      reasoning: 'none',
      maxTokens: 8,
      messages,
    });
    expect(body).toMatchObject({ thinking: { type: 'disabled' }, max_tokens: 8, temperature: 0.4 });
    expect(JSON.stringify(body)).not.toMatch(/reasoning/);
  });

  it('gives back its thinking, and the field to answers that have none', async () => {
    const messages: StoredMessage[] = [
      { role: 'assistant', content: [{ type: 'text', text: 'A summary' }] },
      { role: 'assistant', content: [thought('look first', 'deepseek-flash'), call('1')] },
      result('1'),
      { role: 'assistant', content: [thought('kimi only', 'kimi-k2.5', 'kimi'), call('2')] },
      result('2'),
      { role: 'assistant', content: [thought('cut off', 'deepseek-v4-pro')] },
    ];
    const body = await bodyOf({ model: 'deepseek-v4-pro', messages });
    expect(body.messages.filter(({ role }) => role === 'assistant')).toMatchObject([
      { reasoning_content: '', content: 'A summary' },
      { reasoning_content: 'look first', content: '', tool_calls: [{ id: '1' }] },
      { reasoning_content: '', content: '', tool_calls: [{ id: '2' }] },
      { reasoning_content: 'cut off', content: '' },
    ]);
    expect(JSON.stringify(body)).not.toContain('kimi only');
  });
});

describe('a request to another server', () => {
  it.each(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro', 'my-own'])(
    'keeps %s and adds nothing',
    async (model) => {
      for (const url of ['https://gateway.example/v1', 'https://api.deepseek.com.example/v1']) {
        const messages: StoredMessage[] = [
          { role: 'assistant', content: [thought('hm', model), { type: 'text', text: 'yes' }] },
          { role: 'user', content: [{ type: 'text', text: 'go on' }] },
        ];
        const body = await bodyOf({ model, messages, reasoning: 'high' }, url);
        expect(body.model).toBe(model);
        expect(body.temperature).toBe(0.4);
        expect(JSON.stringify(body)).not.toMatch(/thinking|reasoning|"hm"/);
      }
    },
  );
});

describe('the parameters of a model', () => {
  it('gives a thinking model its own limits and effort', () => {
    expect(catalog.parameters('deepseek-flash', 'medium')).toEqual({
      maxTokens: 32_768,
      reasoning: 'high',
    });
    expect(catalog.parameters('deepseek-v4-pro', 'low').reasoning).toBe('low');
    expect(catalog.parameters('deepseek-reasoner', 'max').maxTokens).toBe(65_536);
    expect(
      new ModelCatalog({ providers: { deepseek: { maxOutput: 8192 } } }).parameters(
        'deepseek-flash',
        'max',
      ).maxTokens,
    ).toBe(8192);
  });

  it('leaves the default model and unknown ones as they were', () => {
    for (const model of ['deepseek-chat', 'my-own'])
      expect(catalog.parameters(model, 'high')).toEqual(DEEPSEEK_EFFORT_PARAMS.high);
  });
});
