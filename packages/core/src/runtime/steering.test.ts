// What the user writes for a run that is under way.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HookDispatcher } from '../hooks/dispatcher.js';
import { MessageInbox } from '../inbox.js';
import type { Provider, ProviderResult, ProviderRunOpts } from '../providers/types.js';
import { ToolRegistry } from '../tools/registry.js';
import type { AgentEvent, StoredMessage } from '../types.js';
import type { AgentEngine } from './engine.js';
import { RuntimeHost, type RuntimeHostOptions, type RuntimeTurnOptions } from './host.js';

const usage = { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cacheReadTokens: 0 };
const use = (name: string, input: Record<string, unknown>, id = name): ProviderResult => ({
  content: [{ type: 'tool_use', id, name, input }],
  stopReason: 'tool_use',
  usage,
});
const say = (text: string): ProviderResult => ({
  content: [{ type: 'text', text }],
  stopReason: 'end_turn',
  usage,
});
/** The conversation as one line per message. */
const outline = (messages: readonly StoredMessage[]): string[] =>
  messages.map(({ role, content }) => {
    const [block] = content;
    return `${role}: ${block?.type === 'text' ? block.text : block?.type}`;
  });

let cwd: string;
let inbox: MessageInbox;
let events: AgentEvent[];
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dc-steering-'));
  inbox = new MessageInbox();
  events = [];
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

const read = (): string[] =>
  events.flatMap((event) => (event.type === 'user_message' ? [event.id] : []));

function run(
  answer: (opts: ProviderRunOpts) => Promise<ProviderResult> | ProviderResult,
  options: Partial<RuntimeTurnOptions> = {},
  hostOptions: Partial<RuntimeHostOptions> = {},
) {
  const provider: Provider = { name: 'fake', runTurn: async (opts) => answer(opts) };
  const host = new RuntimeHost({
    ...{ provider, cwd, home: cwd, tools: new ToolRegistry() },
    ...{ mode: 'bypassPermissions', sandboxDefaultMode: 'danger-full-access' },
    ...hostOptions,
  });
  return host.run({
    ...{ systemPrompt: '', userMessage: 'main', model: 'fake', systemReminders: false, inbox },
    onEvent: (event) => events.push(event),
    ...options,
  });
}

describe('a message written during a run', () => {
  it('comes after the results of the step under way, before the next one', async () => {
    const seen: string[][] = [];
    const { history, transcript, stopReason } = await run(({ messages }) => {
      seen.push(outline(messages));
      if (seen.length > 1) return say('both done');
      inbox.put({ id: 'm1', text: 'and the tests' });
      return use('Glob', { pattern: '*' });
    });
    expect(stopReason).toBe('end_turn');
    expect(seen[1]).toEqual([
      'user: main',
      'assistant: tool_use',
      'user: tool_result',
      'user: and the tests',
    ]);
    expect(read()).toEqual(['m1']);
    expect(outline(history).at(-1)).toBe('assistant: both done');
    // Whoever keeps the transcript can tell it from a message of ours.
    expect(transcript!.flatMap((entry) => ('input' in entry ? [entry.input] : []))).toEqual([
      'and the tests',
    ]);
  });

  it('keeps a run going that was about to end', async () => {
    let asked = 0;
    const { history } = await run(() => {
      asked++;
      if (asked === 1) inbox.put({ id: 'm1', text: 'one more thing' });
      return say(`answer ${asked}`);
    });
    expect(outline(history)).toEqual([
      'user: main',
      'assistant: answer 1',
      'user: one more thing',
      'assistant: answer 2',
    ]);
  });

  it('gets an answer while tasks still run, and their results are not lost', async () => {
    let finishTask!: () => void;
    const task = new Promise<void>((resolve) => (finishTask = resolve));
    const seen: string[][] = [];
    const { history, stopReason } = await run(
      async ({ systemPrompt, messages }) => {
        if (systemPrompt.includes('sub-agent')) {
          await task;
          return say('42');
        }
        seen.push(outline(messages));
        if (seen.length === 1) return use('TaskCreate', { prompt: 'look' });
        if (seen.length === 3) finishTask();
        return say(`answer ${seen.length}`);
      },
      {
        onEvent: (event) => {
          events.push(event);
          if (event.type === 'waiting' && read().length === 0)
            inbox.put({ id: 'm1', text: 'how is it going?' });
        },
      },
    );
    expect(stopReason).toBe('end_turn');
    expect(seen[2]!.at(-1)).toBe('user: how is it going?');
    expect(outline(history).at(-2)).toContain('42');
    expect(seen).toHaveLength(4);
  });

  it.each([
    ['is stopped', 'aborted'],
    ['is at its last step', 'max_turns'],
    ['has used up its budget', 'budget'],
  ])('is left to its writer if the run %s', async (_, expected) => {
    const controller = new AbortController();
    const { stopReason, history } = await run(
      () => {
        inbox.put({ id: 'm1', text: 'too late' });
        if (expected === 'aborted') controller.abort();
        return use('Glob', { pattern: '*' });
      },
      {
        signal: controller.signal,
        ...(expected === 'max_turns' ? { maxTurns: 1 } : {}),
      },
      expected === 'budget' ? { limits: { tokenBudget: 50 } } : {},
    );
    expect(stopReason).toBe(expected);
    expect(read()).toEqual([]);
    expect(outline(history)).not.toContain('user: too late');
  });

  it('goes through the hook for prompts, like the first one', async () => {
    const hooks = new HookDispatcher({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: `echo '{"additionalContext":"be brief"}'` }] },
        ],
      },
    });
    let asked = 0;
    const { history } = await run(
      () => {
        if (asked++ === 0) inbox.put({ id: 'm1', text: 'more', prompt: 'more, expanded' });
        return say('done');
      },
      {},
      { hooks },
    );
    expect(outline(history).filter((line) => line.startsWith('user'))).toEqual([
      'user: main\n\nbe brief',
      'user: more, expanded\n\nbe brief',
    ]);
    // The client hears of the message it sent, not of what was added.
    expect(events).toContainEqual({ type: 'user_message', id: 'm1', text: 'more' });
  });

  it('is refused by an engine with a loop of its own', async () => {
    let taken: boolean | undefined;
    const engine: AgentEngine = {
      name: 'claude-sdk',
      run: async ({ history = [] }) => {
        taken = inbox.put({ id: 'm1', text: 'more' });
        return { history, stopReason: 'end_turn', turnsUsed: 1, usage };
      },
    };
    await run(() => say('not asked'), {}, { engine });
    expect(taken).toBe(false);
    expect(inbox.take()).toEqual([]);
  });
});

describe('an inbox', () => {
  it('wakes whoever waits, and lets go of the signal', async () => {
    const controller = new AbortController();
    const arrived = inbox.arrival(controller.signal);
    inbox.put({ id: 'm1', text: 'a' });
    await arrived;
    await inbox.arrival();
    expect(inbox.take()).toHaveLength(1);
    expect(inbox.take()).toHaveLength(0);
    const stopped = inbox.arrival(controller.signal);
    controller.abort();
    await stopped;
  });
});
