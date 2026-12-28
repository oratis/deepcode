// Live integration tests against real api.deepseek.com.
// Skipped automatically unless DEEPSEEK_API_KEY (or stored credentials) is available.
//
// They ran on 2026-05-28, against models that have been replaced since. The
// translation of the old names and the thinking of the new models (2026-12-25)
// follow the documentation of the API and have yet to run here.
//
// To run: DEEPCODE_LIVE_TESTS=1 DEEPSEEK_API_KEY=sk-... pnpm --filter @deepcode/core test live
// Or: place a key in ~/.deepcode/credentials.json (the CLI does this on onboard).

import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StoredMessage } from '../types.js';
import { ModelCatalog } from './catalog.js';
import { DeepSeekProvider } from './deepseek.js';

async function resolveTestKey(): Promise<string | null> {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const raw = await fs.readFile(join(homedir(), '.deepcode', 'credentials.json'), 'utf8');
    const parsed = JSON.parse(raw) as { apiKey?: string };
    return parsed.apiKey ?? null;
  } catch {
    return null;
  }
}

// Live tests cost real API tokens. They only run when DEEPCODE_LIVE_TESTS=1 is set,
// even if credentials are available locally — protects against accidental burns
// on every `pnpm test`.
const enabled = process.env.DEEPCODE_LIVE_TESTS === '1';
const apiKey = enabled ? await resolveTestKey() : null;
const live = enabled && apiKey ? describe : describe.skip;

live('DeepSeekProvider — live API', () => {
  it('streams text deltas from deepseek-chat', async () => {
    const p = new DeepSeekProvider({ apiKey: apiKey! });
    const out: string[] = [];
    const result = await p.runTurn({
      model: 'deepseek-chat',
      systemPrompt: 'Reply only with: ok',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
      maxTokens: 10,
      handlers: { onTextDelta: (t) => out.push(t) },
    });
    expect(out.join('').length).toBeGreaterThan(0);
    expect(result.stopReason).toBe('end_turn');
    expect(result.content.find((b) => b.type === 'text')).toBeDefined();
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
  }, 30_000);

  it('emits tool_use block when the model invokes a tool', async () => {
    const p = new DeepSeekProvider({ apiKey: apiKey! });
    const result = await p.runTurn({
      model: 'deepseek-chat',
      systemPrompt: 'You must use the Echo tool when asked.',
      tools: [
        {
          name: 'Echo',
          description: 'Echo back the input text.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Call the Echo tool with text "hello".' }],
        },
      ],
      maxTokens: 100,
    });
    const toolUse = result.content.find((b) => b.type === 'tool_use');
    expect(toolUse).toBeDefined();
    if (toolUse?.type === 'tool_use') {
      expect(toolUse.name).toBe('Echo');
      expect(toolUse.input).toMatchObject({ text: expect.any(String) });
      expect(toolUse.id).toMatch(/call_/);
    }
    expect(result.stopReason).toBe('tool_use');
  }, 30_000);

  it.each(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-reasoner'])(
    'goes on thinking after a tool call with %s',
    async (model) => {
      const p = new DeepSeekProvider({ apiKey: apiKey! });
      const run = (messages: StoredMessage[]) =>
        p.runTurn({
          model,
          systemPrompt: 'Look numbers up with the Lookup tool. Answer with the number only.',
          tools: [
            {
              name: 'Lookup',
              description: 'Returns the number that belongs to a name.',
              inputSchema: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          ],
          messages,
          ...new ModelCatalog().parameters(model, 'low'),
        });
      // An answer without thinking, as another model or a compaction leaves it.
      const history: StoredMessage[] = [
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello! What shall I look up?' }] },
        { role: 'user', content: [{ type: 'text', text: 'What is "apple" plus 1?' }] },
      ];
      const first = await run(history);
      expect(first.stopReason).toBe('tool_use');
      expect(first.content.find((b) => b.type === 'thinking')).toBeDefined();
      expect(first.usage.reasoningTokens).toBeGreaterThan(0);
      const call = first.content.find((b) => b.type === 'tool_use')!;
      const second = await run([
        ...history,
        { role: 'assistant', content: first.content },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: (call as { id: string }).id, content: '41' },
          ],
        },
      ]);
      expect(second.stopReason).toBe('end_turn');
      expect(JSON.stringify(second.content.filter((b) => b.type === 'text'))).toContain('42');
    },
    120_000,
  );
});
