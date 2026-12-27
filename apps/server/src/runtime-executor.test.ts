import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RuntimeHost,
  RestoreReviewActionTool,
  SessionManager,
  ToolRegistry,
  type AgentEvent,
  type Provider,
  type ProviderResult,
  type ProviderRunOpts,
} from '@deepcode/core';
import type { ThreadSnapshot, TurnSnapshot } from '@deepcode/protocol';
import { describe, expect, it, vi } from 'vitest';

import {
  RuntimeHostExecutor,
  historyFromThread,
  messagesOfTurn,
  reviewFindingsFromEvents,
} from './runtime-executor.js';

function protocolCallbacks() {
  return {
    publishToolStarted: () => undefined,
    publishToolCompleted: () => undefined,
    publishUsage: () => undefined,
    requestApproval: async () => 'deny' as const,
    requestUserInput: async () => '',
  };
}

const priorAssistant = {
  role: 'assistant' as const,
  content: [{ type: 'text' as const, text: 'prior answer' }],
};

const thread: ThreadSnapshot = {
  id: 'thread-1',
  cwd: '/workspace',
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:01.000Z',
  turns: [
    {
      id: 'turn-prior',
      threadId: 'thread-1',
      status: 'completed',
      startedAt: '2026-08-01T00:00:00.000Z',
      completedAt: '2026-08-01T00:00:01.000Z',
      items: [
        {
          id: 'item-user',
          type: 'user_message',
          payload: { text: 'prior question' },
          completedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          id: 'item-assistant',
          type: 'assistant_message',
          payload: { message: priorAssistant },
          completedAt: '2026-08-01T00:00:01.000Z',
        },
      ],
    },
  ],
};

class StreamingProvider implements Provider {
  readonly name = 'streaming-test';
  seenMessages: ProviderRunOpts['messages'] = [];
  seenOptions?: ProviderRunOpts;

  async runTurn(options: ProviderRunOpts): Promise<ProviderResult> {
    this.seenOptions = options;
    this.seenMessages = options.messages;
    options.handlers?.onTextDelta?.('new ');
    options.handlers?.onTextDelta?.('answer');
    return {
      content: [{ type: 'text', text: 'new answer' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 2, reasoningTokens: 0, cacheReadTokens: 0 },
    };
  }
}

class ToolProvider implements Provider {
  readonly name = 'tool-test';
  calls = 0;

  async runTurn(options: ProviderRunOpts): Promise<ProviderResult> {
    this.calls++;
    if (this.calls === 1) {
      return {
        content: [{ type: 'tool_use', id: 'tool-1', name: 'WriteTest', input: { value: 'ok' } }],
        stopReason: 'tool_use',
        usage: { inputTokens: 3, outputTokens: 4, reasoningTokens: 1, cacheReadTokens: 2 },
      };
    }
    options.handlers?.onTextDelta?.('done');
    return {
      content: [{ type: 'text', text: 'done' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 6, reasoningTokens: 0, cacheReadTokens: 0 },
    };
  }
}

describe('RuntimeHostExecutor', () => {
  it.each(['max_tokens', 'error', 'max_turns', 'blocked', 'budget'] as const)(
    'projects %s as failed with an explicit reason',
    async (stopReason) => {
      const host = new RuntimeHost({
        provider: new StreamingProvider(),
        tools: new ToolRegistry(),
        cwd: '/workspace',
      });
      vi.spyOn(host, 'run').mockResolvedValue({
        history: [],
        turnsUsed: 1,
        usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0 },
        stopReason,
      });
      const result = await new RuntimeHostExecutor({ createHost: () => host }).execute({
        thread,
        turn: {
          id: 'limited',
          threadId: thread.id,
          status: 'in_progress',
          startedAt: '',
          items: [],
        },
        input: { text: 'work' },
        signal: new AbortController().signal,
        publishDelta: () => undefined,
        ...protocolCallbacks(),
      });
      expect(result.status).toBe('failed');
      expect(result.items).toContainEqual(
        expect.objectContaining({
          type: 'error',
          payload: expect.objectContaining({ code: stopReason }),
        }),
      );
    },
  );
  it('exposes only the restore tool to a canonical revert turn', async () => {
    const provider = new StreamingProvider();
    const tools = new ToolRegistry();
    tools.register(RestoreReviewActionTool);
    const host = new RuntimeHost({
      provider,
      tools,
      cwd: '/workspace',
    });
    const executor = new RuntimeHostExecutor({ createHost: () => host });
    await executor.execute({
      thread,
      turn: {
        id: 'turn-revert',
        threadId: thread.id,
        status: 'in_progress',
        startedAt: '2026-08-01T00:00:02.000Z',
        items: [],
      },
      input: {
        text: 'revert',
        reviewAction: { kind: 'revert', sourceActionId: 'turn-apply', findingIds: ['finding-1'] },
      },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      ...protocolCallbacks(),
    });

    expect(provider.seenOptions?.tools.map((tool) => tool.name)).toEqual(['RestoreReviewAction']);
  });

  it('projects validated review tool results into durable finding items', () => {
    const events: AgentEvent[] = [
      {
        type: 'tool_use',
        id: 'finding-1',
        name: 'SubmitReviewFinding',
        input: {},
      },
      {
        type: 'tool_result',
        id: 'finding-1',
        result: {
          content: 'recorded',
          data: {
            finding: {
              title: 'Null crash',
              body: 'This branch dereferences null.',
              path: 'src/a.ts',
              startLine: 4,
              endLine: 4,
              priority: 1,
            },
          },
        },
      },
    ];
    expect(reviewFindingsFromEvents(events)).toEqual([
      {
        type: 'review_finding',
        payload: expect.objectContaining({ findingId: 'finding-1', path: 'src/a.ts' }),
      },
    ]);
  });

  it('reconstructs history and returns only messages created by the new turn', async () => {
    const provider = new StreamingProvider();
    const host = new RuntimeHost({
      provider,
      tools: new ToolRegistry(),
      cwd: '/workspace',
    });
    const executor = new RuntimeHostExecutor({ createHost: () => host });
    const turn: TurnSnapshot = {
      id: 'turn-current',
      threadId: thread.id,
      status: 'in_progress',
      startedAt: '2026-08-01T00:00:02.000Z',
      items: [],
    };
    const deltas: string[] = [];

    const result = await executor.execute({
      thread,
      turn,
      input: { text: 'current question' },
      signal: new AbortController().signal,
      publishDelta: (_itemId, delta) => deltas.push(delta),
      ...protocolCallbacks(),
    });

    expect(provider.seenMessages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'prior question' }] },
      priorAssistant,
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: expect.stringMatching(/\n\ncurrent question$/) }],
      }),
    ]);
    expect(deltas).toEqual(['new ', 'answer']);
    expect(result).toEqual({
      status: 'completed',
      items: [
        {
          type: 'assistant_message',
          payload: {
            message: expect.objectContaining({
              role: 'assistant',
              content: [{ type: 'text', text: 'new answer' }],
            }),
          },
        },
      ],
    });
  });

  it('uses per-turn composition defaults and always releases the host lease', async () => {
    const provider = new StreamingProvider();
    const close = vi.fn();
    const prepareUserMessage = vi.fn(async () => ({
      text: 'composed user message',
      diagnostics: [
        {
          source: 'mcp',
          code: 'mcp_resource_failed',
          severity: 'warning' as const,
          message: 'bad ref',
        },
      ],
    }));
    const executor = new RuntimeHostExecutor({
      createHost: () => ({
        host: new RuntimeHost({ provider, tools: new ToolRegistry(), cwd: '/workspace' }),
        systemPrompt: 'composed instructions',
        model: 'deepseek-reasoner',
        effort: 'low',
        diagnostics: [
          { source: 'mcp', code: 'mcp_connect_failed', severity: 'warning', message: 'offline' },
        ],
        prepareUserMessage,
        close,
      }),
    });

    const result = await executor.execute({
      thread: { ...thread, turns: [] },
      turn: {
        id: 'turn-lease',
        threadId: thread.id,
        status: 'in_progress',
        startedAt: '2026-08-01T00:00:02.000Z',
        items: [],
      },
      input: { text: 'use composition' },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      ...protocolCallbacks(),
    });

    expect(provider.seenOptions).toEqual(
      expect.objectContaining({
        systemPrompt: 'composed instructions',
        model: 'deepseek-reasoner',
        maxTokens: 16_384,
        reasoning: 'low',
      }),
    );
    expect(provider.seenMessages.at(-1)).toEqual(
      expect.objectContaining({
        role: 'user',
        content: [{ type: 'text', text: expect.stringMatching(/\n\ncomposed user message$/) }],
      }),
    );
    expect(result.items.filter((item) => item.type === 'error')).toHaveLength(2);
    expect(prepareUserMessage).toHaveBeenCalledWith('use composition');
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not let an invalid mode suppress the trusted composed default', async () => {
    const createHost = vi.fn(
      (_cwd: string, _mode: string) =>
        new RuntimeHost({
          provider: new StreamingProvider(),
          tools: new ToolRegistry(),
          cwd: '/workspace',
        }),
    );
    const executor = new RuntimeHostExecutor({ createHost });

    await executor.execute({
      thread: { ...thread, turns: [] },
      turn: {
        id: 'turn-invalid-mode',
        threadId: thread.id,
        status: 'in_progress',
        startedAt: '2026-08-01T00:00:02.000Z',
        items: [],
      },
      input: { text: 'use defaults', mode: 'invalid' },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      ...protocolCallbacks(),
    });

    expect(createHost).toHaveBeenCalledWith(
      '/workspace',
      'default',
      expect.objectContaining({ modeExplicit: false }),
    );
  });

  it('runs the end-of-turn hook before the lease goes, and never after a stop', async () => {
    const order: string[] = [];
    const run = async (stop: boolean, fail = false) => {
      order.length = 0;
      const controller = new AbortController();
      const host = {
        run: async () => {
          if (stop) controller.abort();
          return { history: [], stopReason: stop ? 'aborted' : 'end_turn', turnsUsed: 1 };
        },
      } as unknown as RuntimeHost;
      return new RuntimeHostExecutor({
        createHost: () => ({
          host,
          turnEnded: async (reason, signal) => {
            order.push(`${reason} ${signal === controller.signal}`);
            if (fail) throw new Error('hook failed');
          },
          close: () => void order.push('close'),
        }),
      }).execute({
        thread: { ...thread, turns: [] },
        turn: { id: 'end', threadId: thread.id, status: 'in_progress', startedAt: '', items: [] },
        input: { text: 'go' },
        signal: controller.signal,
        publishDelta: () => undefined,
        ...protocolCallbacks(),
      });
    };
    await run(false);
    expect(order).toEqual(['end_turn true', 'close']);
    await run(true);
    expect(order).toEqual(['close']);
    expect((await run(false, true)).status).toBe('completed');
    expect(order).toEqual(['end_turn true', 'close']);
  });

  it('releases the host lease when message preparation fails', async () => {
    const close = vi.fn();
    const executor = new RuntimeHostExecutor({
      createHost: () => ({
        host: new RuntimeHost({
          provider: new StreamingProvider(),
          tools: new ToolRegistry(),
          cwd: '/workspace',
        }),
        prepareUserMessage: async () => {
          throw new Error('resource expansion failed');
        },
        close,
      }),
    });

    await expect(
      executor.execute({
        thread: { ...thread, turns: [] },
        turn: {
          id: 'turn-prepare-failure',
          threadId: thread.id,
          status: 'in_progress',
          startedAt: '2026-08-01T00:00:02.000Z',
          items: [],
        },
        input: { text: 'expand this' },
        signal: new AbortController().signal,
        publishDelta: () => undefined,
        ...protocolCallbacks(),
      }),
    ).rejects.toThrow('resource expansion failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('ignores non-message protocol items when rebuilding provider history', () => {
    const withError: ThreadSnapshot = {
      ...thread,
      turns: [
        {
          ...thread.turns[0]!,
          items: [
            ...thread.turns[0]!.items,
            {
              id: 'item-error',
              type: 'error',
              payload: { message: 'transport failed' },
              completedAt: '2026-08-01T00:00:01.000Z',
            },
          ],
        },
      ],
    };

    expect(historyFromThread(withError)).toHaveLength(2);
  });

  it('projects tool, usage, and approval activity onto protocol callbacks', async () => {
    const provider = new ToolProvider();
    const tools = new ToolRegistry();
    tools.register({
      name: 'WriteTest',
      definition: { name: 'WriteTest', description: 'test', inputSchema: { type: 'object' } },
      execute: async () => ({ content: 'wrote test value' }),
    });
    const host = new RuntimeHost({ provider, tools, cwd: '/workspace', mode: 'default' });
    const executor = new RuntimeHostExecutor({ createHost: () => host });
    const turn: TurnSnapshot = {
      id: 'turn-tool',
      threadId: thread.id,
      status: 'in_progress',
      startedAt: '2026-08-01T00:00:02.000Z',
      items: [],
    };
    const started: string[] = [];
    const completed: string[] = [];
    const usage: number[] = [];
    const approvals: string[] = [];

    const result = await executor.execute({
      thread,
      turn,
      input: { text: 'write it', effort: 'low' },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      publishToolStarted: (itemId) => started.push(itemId),
      publishToolCompleted: (itemId) => completed.push(itemId),
      publishUsage: (value) => usage.push(value.inputTokens),
      requestApproval: async (toolName, reason) => {
        approvals.push(`${toolName} · ${reason}`);
        return 'allow';
      },
      requestUserInput: async () => '',
    });

    expect(started).toEqual(['tool-1']);
    expect(completed).toEqual(['tool-1']);
    expect(usage).toEqual([3, 5]);
    // Every client shows this text, so it has to say what is being approved.
    expect(approvals).toEqual(['WriteTest · requires approval: {"value":"ok"}']);
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'approval' }),
        expect.objectContaining({ type: 'assistant_message' }),
        expect.objectContaining({ type: 'tool_result' }),
      ]),
    );
  });

  it('keeps session snapshots without becoming a second message writer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'deepcode-executor-session-'));
    // The run keeps a ledger under the home directory.
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    try {
      const workspace = join(root, 'workspace');
      const filePath = join(workspace, 'file.txt');
      await mkdir(workspace);
      await writeFile(filePath, 'before');
      const provider = new ToolProvider();
      const tools = new ToolRegistry([]);
      // The core snapshot pipeline recognizes canonical Write/Edit names.
      provider.runTurn = async (options) => {
        provider.calls++;
        if (provider.calls === 1) {
          return {
            content: [
              { type: 'tool_use', id: 'tool-1', name: 'Write', input: { file_path: filePath } },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 },
          };
        }
        options.handlers?.onTextDelta?.('done');
        return {
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 },
        };
      };
      tools.register({
        name: 'Write',
        definition: { name: 'Write', description: 'write', inputSchema: { type: 'object' } },
        execute: async () => {
          await writeFile(filePath, 'after');
          return { content: 'written' };
        },
      });
      const sessions = new SessionManager({ root: join(root, 'sessions') });
      await sessions.materialize(
        {
          id: 'thread-snapshots',
          cwd: workspace,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        },
        [],
      );
      const host = new RuntimeHost({ provider, tools, cwd: workspace, mode: 'default' });
      const executor = new RuntimeHostExecutor({
        createHost: () => host,
        sessionManager: sessions,
      });
      await executor.execute({
        thread: { ...thread, id: 'thread-snapshots', cwd: workspace, turns: [] },
        turn: {
          id: 'turn-snapshots',
          threadId: 'thread-snapshots',
          status: 'in_progress',
          startedAt: '2026-08-01T00:00:00.000Z',
          items: [],
        },
        input: { text: 'write' },
        signal: new AbortController().signal,
        publishDelta: () => undefined,
        ...protocolCallbacks(),
        requestApproval: async () => 'allow',
      });

      expect((await sessions.load('thread-snapshots'))?.messages).toEqual([]);
      expect(
        (await sessions.journal('thread-snapshots').read())?.some(
          (event) => event.type === 'message.observed',
        ),
      ).toBe(true);
      const snapshots = await sessions.snapshots('thread-snapshots');
      expect(snapshots).toHaveLength(2);
      expect(snapshots.every((snapshot) => snapshot.turnId === 'turn-snapshots')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('"always allow" in the executor', () => {
  /** Asks to run each command in turn, then ends. */
  function bash(commands: string[]): RuntimeHost {
    const left = [...commands];
    const provider: Provider = {
      name: 'bash-test',
      runTurn: async () => {
        const command = left.shift();
        return {
          content: command
            ? [{ type: 'tool_use', id: `t${left.length}`, name: 'Bash', input: { command } }]
            : [{ type: 'text', text: 'done' }],
          stopReason: command ? 'tool_use' : 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 },
        };
      },
    };
    const tools = new ToolRegistry([]);
    tools.register({
      name: 'Bash',
      definition: { name: 'Bash', description: 'test', inputSchema: { type: 'object' } },
      execute: async () => ({ content: 'ran' }),
    });
    return new RuntimeHost({ provider, tools, cwd: '/workspace', mode: 'default', ...policy });
  }
  let policy: Partial<ConstructorParameters<typeof RuntimeHost>[0]> = {};

  async function run(
    commands: string[],
    options: { save?: (rule: string) => Promise<void>; policy?: typeof policy } = {},
  ) {
    policy = options.policy ?? {};
    const asked: Array<string | undefined> = [];
    const result = await new RuntimeHostExecutor({
      createHost: () => ({ host: bash(commands), saveAllowRule: options.save }),
    }).execute({
      thread: { ...thread, turns: [] },
      turn: { id: 'always', threadId: thread.id, status: 'in_progress', startedAt: '', items: [] },
      input: { text: 'go' },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      ...protocolCallbacks(),
      requestApproval: async (_tool, _reason, rule) => {
        asked.push(rule);
        return 'always';
      },
    });
    return { asked, items: result.items ?? [] };
  }

  it('saves the rule once and applies it to the rest of the turn, but to nothing else', async () => {
    const saved: string[] = [];
    const { asked } = await run(['npm test', 'npm test', 'npm test; rm -rf dist'], {
      save: async (rule) => void saved.push(rule),
    });
    expect(asked).toEqual(['Bash(=npm test)', 'Bash(=npm test; rm -rf dist)']);
    expect(saved).toEqual(asked);
  });

  it('offers no rule where there is nowhere to store it', async () => {
    expect((await run(['ls', 'ls'])).asked).toEqual([undefined, undefined]);
  });

  it('offers no rule against a rule that asks', async () => {
    const save = vi.fn(async () => undefined);
    const policy = { permissions: { ask: ['Bash'] } };
    expect((await run(['ls', 'ls'], { save, policy })).asked).toEqual([undefined, undefined]);
    expect(save).not.toHaveBeenCalled();
  });

  it('says so when the rule could not be saved', async () => {
    const { items } = await run(['ls'], {
      save: async () => {
        throw new Error('disk full');
      },
    });
    expect(items).toContainEqual({
      type: 'error',
      payload: expect.objectContaining({
        code: 'allow_rule_not_saved',
        message: expect.stringContaining('disk full'),
      }),
    });
  });
});

describe('long threads', () => {
  const LIMIT = 3_000;
  const size = (messages: ProviderRunOpts['messages']) => JSON.stringify(messages).length * 0.3;

  /** Refuses what is too long, as the real ones do. Reads `steps` files a turn. */
  function limited(steps: number, limit: number, chars: number) {
    const seen = { summaries: 0, first: [] as ProviderRunOpts['messages'][] };
    let step = 0;
    const provider: Provider = {
      name: 'limited',
      runTurn: async (options) => {
        const inputTokens = Math.ceil(size(options.messages));
        const usage = { inputTokens, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
        if (options.systemPrompt.startsWith('You compress long agent conversations')) {
          seen.summaries++;
          return { content: [{ type: 'text', text: 'SUMMARY' }], stopReason: 'end_turn', usage };
        }
        if (inputTokens > limit) throw new Error(`context length exceeded: ${inputTokens}`);
        if (step === 0) seen.first.push(options.messages);
        if (step++ < steps)
          return {
            content: [
              {
                type: 'tool_use',
                id: `c${seen.first.length}-${step}`,
                name: 'Read',
                input: { file_path: `${step}` },
              },
            ],
            stopReason: 'tool_use',
            usage,
          };
        step = 0;
        return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
      },
    };
    const tools = new ToolRegistry([]);
    tools.register({
      name: 'Read',
      definition: { name: 'Read', description: 'test', inputSchema: { type: 'object' } },
      execute: async () => ({ content: 'x'.repeat(chars) }),
    });
    const host = new RuntimeHost({
      provider,
      tools,
      cwd: '/workspace',
      permissions: { allow: ['Read'] },
    });
    return { host, seen };
  }

  /** Run turns one after another, storing their items as the server does. */
  async function talk(
    turns: number,
    steps: number,
    contextWindow?: (model: string) => number,
    { limit = LIMIT, chars = 900 } = {},
  ) {
    const { host, seen } = limited(steps, limit, chars);
    const executor = new RuntimeHostExecutor({ createHost: () => ({ host, contextWindow }) });
    const current: ThreadSnapshot = { ...thread, turns: [] };
    const statuses: string[] = [];
    for (let n = 1; n <= turns; n++) {
      const turn: TurnSnapshot = {
        id: `turn-${n}`,
        threadId: thread.id,
        status: 'in_progress',
        startedAt: '',
        items: [],
      };
      const text = `question ${n}`;
      const result = await executor.execute({
        thread: current,
        turn,
        input: { text },
        signal: new AbortController().signal,
        publishDelta: () => undefined,
        ...protocolCallbacks(),
      });
      statuses.push(result.status ?? 'completed');
      const items = [{ type: 'user_message' as const, payload: { text } }, ...(result.items ?? [])];
      current.turns.push({
        ...turn,
        status: 'completed',
        items: items.map((item, i) => ({ ...item, id: `${turn.id}-${i}`, completedAt: '' })),
      });
    }
    return { thread: current, seen, statuses };
  }

  it('run out of room without compaction and carry on with it', async () => {
    expect((await talk(1, 14)).statuses).toEqual(['failed']);
    const { statuses, seen, thread: result } = await talk(1, 14, () => LIMIT);
    expect(statuses).toEqual(['completed']);
    expect(seen.summaries).toBeGreaterThan(0);
    // The thread keeps every message, whatever the model was sent.
    const items = result.turns[0]!.items;
    expect(items.filter((item) => item.type === 'tool_result')).toHaveLength(14);
    expect(items.filter((item) => item.type === 'assistant_message')).toHaveLength(15);
  });

  it('continue the next turn from the summary instead of making it again', async () => {
    const { statuses, seen, thread: result } = await talk(6, 3, () => LIMIT);
    expect(statuses).toEqual(Array(6).fill('completed'));
    const compactions = result.turns.flatMap((turn) =>
      turn.items.filter((item) => item.type === 'compaction'),
    );
    expect(compactions).toHaveLength(seen.summaries);
    expect(seen.summaries).toBeLessThan(6);
    expect(JSON.stringify(seen.first.at(-1))).toContain('SUMMARY');
    expect(historyFromThread(result).length).toBeLessThan(
      result.turns.flatMap(messagesOfTurn).length,
    );
    // What the next turn gets starts with the task and keeps results with their calls.
    const next = historyFromThread(result);
    expect(next[0]!.content[0]).toEqual({ type: 'text', text: 'question 1' });
    const calls = new Set<string>();
    for (const block of next.flatMap((message) => message.content)) {
      if (block.type === 'tool_use') calls.add(block.id);
      if (block.type === 'tool_result') expect(calls).toContain(block.tool_use_id);
    }
  });

  it('leave old output out in later turns too, and keep it in the thread', async () => {
    const limit = 20_000;
    const {
      statuses,
      seen,
      thread: result,
    } = await talk(3, 6, () => limit, {
      limit,
      chars: 5_000,
    });
    expect(statuses).toEqual(Array(3).fill('completed'));
    expect(seen.summaries).toBe(0);
    const items = result.turns.flatMap((turn) => turn.items);
    expect(items.filter((item) => item.type === 'pruning').length).toBeGreaterThan(0);
    const whole = /x{5000}/;
    const results = items.filter((item) => item.type === 'tool_result');
    expect(results).toHaveLength(18);
    for (const item of results) expect(JSON.stringify(item)).toMatch(whole);
    // The next turn does not start with all of it again.
    const next = historyFromThread(result).map((message) => JSON.stringify(message));
    expect(next).toHaveLength(result.turns.flatMap(messagesOfTurn).length);
    expect(next.filter((message) => whole.test(message)).length).toBeLessThan(18);
    expect(next.find((message) => message.includes('tool_result'))).not.toMatch(whole);
  });

  it('ignore a stored compaction that makes no sense', () => {
    const broken = (
      payload: Record<string, unknown>,
      type: 'compaction' | 'pruning' = 'compaction',
    ): ThreadSnapshot => ({
      ...thread,
      turns: [
        {
          ...thread.turns[0]!,
          items: [...thread.turns[0]!.items, { id: 'c', type, payload, completedAt: '' }],
        },
      ],
    });
    for (const payload of [
      {},
      { summary: priorAssistant, keepFirst: -1, keepLast: 0 },
      { summary: priorAssistant, keepFirst: 0, keepLast: '1' },
      { summary: 'text', keepFirst: 0, keepLast: 0 },
      { summary: priorAssistant, keepFirst: 5, keepLast: 5 },
    ])
      expect(historyFromThread(broken(payload))).toHaveLength(2);
    for (const payload of [{}, { keepLast: -1, maxChars: 0 }, { keepLast: 0 }])
      expect(historyFromThread(broken(payload, 'pruning'))).toHaveLength(2);
  });
});
