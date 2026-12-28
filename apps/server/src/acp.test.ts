// The agent as an editor meets it: lines in, lines out.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mcpServers } from './acp/agent.js';
import { runAcpAgent } from './acp/run.js';
import type { TurnExecutionArgs, TurnExecutionResult } from './server.js';

type Json = Record<string, any>;

let root: string;
let home: string;
let project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'deepcode-acp-')));
  home = join(root, 'home');
  project = join(root, 'project');
  await mkdir(home);
  await mkdir(project);
  // A server on this computer needs no key.
  const local = { baseURL: 'http://127.0.0.1:9/v1', model: 'local-model', contextWindow: 9000 };
  await settings({ provider: 'local', providers: { local } });
});
afterEach(async () => {
  for (const editor of editors.splice(0)) await editor.leave();
  await rm(root, { recursive: true, force: true });
});

const settings = (value: Json): Promise<void> =>
  writeFile(join(home, 'settings.json'), JSON.stringify(value));

class Editor {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  /** Everything the agent wrote, in order. */
  readonly seen: Json[] = [];
  /** What the user does when the agent asks. */
  answer: (method: string, params: Json) => unknown = () => ({ outcome: { outcome: 'cancelled' } });
  readonly ended: Promise<void>;
  private sequence = 0;
  private readonly waiting = new Map<number, (message: Json) => void>();

  constructor(execute: (args: TurnExecutionArgs) => Promise<TurnExecutionResult>) {
    let rest = '';
    this.output.on('data', (chunk: Buffer) => {
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop()!;
      for (const line of lines) void this.read(JSON.parse(line) as Json);
    });
    this.ended = runAcpAgent({
      ...{ home, input: this.input, output: this.output, version: '1.2.3' },
      executor: { steerable: true, execute },
    });
    editors.push(this);
  }

  private async read(message: Json): Promise<void> {
    expect(message.jsonrpc).toBe('2.0');
    this.seen.push(message);
    if (message.method === undefined) return this.waiting.get(message.id)?.(message);
    if (message.id === undefined) return;
    try {
      this.write({ id: message.id, result: await this.answer(message.method, message.params) });
    } catch (error) {
      this.write({ id: message.id, error: { code: -32603, message: String(error) } });
    }
  }

  write(message: Json): void {
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  call(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.sequence;
    const answered = new Promise<Json>((resolve) => this.waiting.set(id, resolve));
    this.write({ id, method, params });
    return answered;
  }

  async ok(method: string, params: Json = {}): Promise<Json> {
    const { result, error } = await this.call(method, params);
    expect(error).toBeUndefined();
    return result as Json;
  }

  /** Resolves to the id of a new session. */
  async open(clientCapabilities: Json = {}): Promise<string> {
    await this.ok('initialize', { protocolVersion: 1, clientCapabilities });
    return (await this.ok('session/new', { cwd: project, mcpServers: [] })).sessionId as string;
  }

  prompt(sessionId: string, text = 'go'): Promise<Json> {
    return this.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  }

  updates(kind?: string): Json[] {
    return this.seen
      .filter(({ method }) => method === 'session/update')
      .map(({ params }) => params.update as Json)
      .filter(({ sessionUpdate }) => !kind || sessionUpdate === kind);
  }

  leave(): Promise<void> {
    this.input.end();
    return this.ended;
  }
}
const editors: Editor[] = [];

const nothing = async (): Promise<TurnExecutionResult> => ({});
const untilStopped = ({ signal }: TurnExecutionArgs): Promise<never> =>
  new Promise((_, reject) => {
    const stop = (): void => reject(new DOMException('aborted', 'AbortError'));
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop);
  });
const says = (text: string, ...more: Json[]) => ({
  type: 'assistant_message' as const,
  payload: { message: { role: 'assistant', content: [{ type: 'text', text }, ...more] } },
});

describe('connecting', () => {
  it('offers version 1 whatever the client asks for, and only what it can do', async () => {
    const editor = new Editor(nothing);
    const { protocolVersion, agentInfo, agentCapabilities, authMethods } = await editor.ok(
      'initialize',
      { protocolVersion: 99 },
    );
    expect(protocolVersion).toBe(1);
    expect(agentInfo).toEqual({ name: 'deepcode', title: 'DeepCode', version: '1.2.3' });
    expect(agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {}, resume: {}, close: {}, title: {} },
    });
    expect(authMethods).toHaveLength(1);
  });

  it('refuses what is not a request, comes too early or is unknown', async () => {
    const editor = new Editor(nothing);
    expect((await editor.call('session/new')).error.code).toBe(-32600);
    editor.input.write('{"jsonrpc"\n[]\n');
    await vi.waitFor(() => expect(editor.seen).toHaveLength(3));
    expect(editor.seen.slice(1).map(({ id, error }) => [id, error.code])).toEqual([
      [null, -32700],
      [null, -32600],
    ]);
    await editor.ok('initialize', { protocolVersion: 1 });
    expect((await editor.call('session/delete')).error.code).toBe(-32601);
    expect((await editor.call('initialize', {})).error.code).toBe(-32602);
  });

  it('says how to sign in, and accepts that it was done', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    vi.stubEnv('DEEPSEEK_AUTH_TOKEN', '');
    try {
      await settings({});
      const editor = new Editor(nothing);
      const { authMethods } = await editor.ok('initialize', { protocolVersion: 1 });
      const { error } = await editor.call('session/new', { cwd: project, mcpServers: [] });
      expect(error.code).toBe(-32000);
      expect(error.message).toContain('DEEPSEEK_API_KEY');
      const methodId = authMethods[0].id as string;
      expect((await editor.call('authenticate', { methodId })).error.code).toBe(-32000);
      expect((await editor.call('authenticate', { methodId: 'x' })).error.code).toBe(-32602);
      vi.stubEnv('DEEPSEEK_API_KEY', 'sk-test');
      expect(await editor.ok('authenticate', { methodId })).toEqual({});
      expect(await editor.ok('session/new', { cwd: project, mcpServers: [] })).toHaveProperty(
        'sessionId',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('ends its turns and itself when the editor is gone', async () => {
    const steps: string[] = [];
    const editor = new Editor(async (args) => {
      steps.push(`asked ${await args.requestApproval('Bash', 'npm test')}`);
      await untilStopped(args).finally(() => steps.push('stopped'));
      return {};
    });
    editor.answer = () => new Promise(() => steps.push('asking'));
    void editor.prompt(await editor.open());
    await vi.waitFor(() => expect(steps).toEqual(['asking']));
    await editor.leave();
    expect(steps).toEqual(['asking', 'asked deny', 'stopped']);
  });
});

describe('a turn', () => {
  it('streams what happens, and answers after the last of it', async () => {
    const editor = new Editor(async (args) => {
      args.publishReasoning('r', 'Hm.');
      args.publishDelta('a', 'Looking.');
      args.publishToolStarted('t1', 'Grep', { pattern: 'x', path: project });
      args.publishToolCompleted('t1', {
        content: 'a.ts:3:x```',
        data: { locations: [{ path: join(project, 'a.ts'), line: 3 }] },
      } as never);
      args.publishToolStarted('t2', 'TodoWrite', {
        todos: [{ content: 'Fix it', activeForm: 'Fixing it', status: 'in_progress' }],
      });
      args.publishToolCompleted('t2', { content: 'ok' });
      const edit = { file_path: join(project, 'a.ts'), old_string: 'x', new_string: 'y' };
      args.publishToolStarted('t3', 'Edit', edit);
      args.publishToolCompleted('t3', { content: 'Edited' });
      args.publishToolStarted('t4', 'Bash', { command: 'false' });
      args.publishToolCompleted('t4', { content: 'exit 1', isError: true });
      const usage = { model: 'local-model', inputTokens: 100, outputTokens: 20 };
      args.publishUsage({ ...usage, inputTokens: 5000, aside: true });
      args.publishUsage(usage);
      return {};
    });
    const sessionId = await editor.open();
    const { result } = await editor.prompt(sessionId);
    expect(result).toEqual({ stopReason: 'end_turn' });
    expect(editor.seen.at(-1)).toHaveProperty('result.stopReason');
    const path = join(project, 'a.ts');
    const change = { type: 'diff', path, oldText: 'x', newText: 'y' };
    expect(editor.updates()).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hm.' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking.' } },
      {
        ...{ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'search', status: 'in_progress' },
        ...{ title: 'Grep x', rawInput: { pattern: 'x', path: project } },
        locations: [{ path: project }],
      },
      {
        ...{ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
        content: [{ type: 'content', content: { type: 'text', text: '````\na.ts:3:x```\n````' } }],
        locations: [{ path, line: 3 }],
      },
      {
        sessionUpdate: 'plan',
        entries: [{ content: 'Fix it', priority: 'medium', status: 'in_progress' }],
      },
      expect.objectContaining({
        ...{ toolCallId: 't3', title: 'Edit a.ts', kind: 'edit', content: [change] },
      }),
      {
        ...{ sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'completed' },
        content: [change],
      },
      expect.objectContaining({ toolCallId: 't4', title: 'false', kind: 'execute' }),
      {
        ...{ sessionUpdate: 'tool_call_update', toolCallId: 't4', status: 'failed' },
        content: [{ type: 'content', content: { type: 'text', text: '```\nexit 1\n```' } }],
      },
      { sessionUpdate: 'usage_update', used: 120, size: 9000 },
    ]);
  });

  it('puts links and files into the text, and refuses what it cannot read', async () => {
    let got: unknown;
    const editor = new Editor(async ({ input }) => {
      got = input;
      return {};
    });
    const sessionId = await editor.open();
    const uri = `file://${project}/a%20b.ts`;
    await editor.ok('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'Compare ' },
        { type: 'resource_link', name: 'a b.ts', uri: `${uri}#L3:9` },
        { type: 'text', text: ' with' },
        { type: 'resource', resource: { uri, text: 'let a;' } },
      ],
    });
    expect(got).toEqual({
      ...{ mode: 'default', model: 'local-model', effort: 'medium' },
      text: `Compare [a b.ts](${project}/a b.ts#L3:9) with\n\n${project}/a b.ts:\n\`\`\`\nlet a;\n\`\`\``,
    });
    const image = { type: 'image', data: '', mimeType: 'image/png' };
    for (const prompt of [[], [{ type: 'text', text: ' ' }], [image], undefined])
      expect((await editor.call('session/prompt', { sessionId, prompt })).error.code).toBe(-32602);
    expect((await editor.prompt('thread-x')).error).toMatchObject({
      ...{ code: -32002, data: { sessionId: 'thread-x' } },
    });
  });

  it.each([
    ['max_tokens', 'max_tokens'],
    ['budget', 'max_tokens'],
    ['max_turns', 'max_turn_requests'],
  ])('says that it stopped at a limit: %s', async (code, stopReason) => {
    const editor = new Editor(async () => ({
      ...{ status: 'failed' as const },
      items: [{ type: 'error', payload: { code, message: 'Go on?' } }],
    }));
    const { result } = await editor.prompt(await editor.open());
    expect(result).toEqual({ stopReason });
    expect(editor.updates('agent_message_chunk')[0]!.content.text).toContain('> Go on?');
  });

  it('answers with the error of a turn that failed', async () => {
    const editor = new Editor(async () => {
      throw new Error('No connection');
    });
    const sessionId = await editor.open();
    expect((await editor.prompt(sessionId)).error).toEqual({
      ...{ code: -32603, message: 'No connection' },
    });
    // And the session can be used again.
    expect((await editor.prompt(sessionId)).error.message).toBe('No connection');
  });

  it('shows a warning once, as a notice where the client knows those', async () => {
    const warns = async (): Promise<TurnExecutionResult> => ({
      items: [{ type: 'error', payload: { severity: 'warning', message: 'No server\nat all' } }],
    });
    const [plain, modern] = [new Editor(warns), new Editor(warns)];
    const first = await plain.open();
    await plain.prompt(first);
    await plain.prompt(first);
    expect(plain.updates().map(({ content }) => content.text)).toEqual([
      '\n\n> No server\n> at all\n\n',
    ]);
    const second = await modern.open({ session: { notices: {} } });
    expect((await modern.prompt(second)).result).toEqual({ stopReason: 'end_turn' });
    expect(modern.updates()).toEqual([
      {
        ...{ sessionUpdate: 'notice', severity: 'warning' },
        ...{ title: 'No server', description: 'at all' },
      },
    ]);
  });

  it('runs one turn at a time in a session', async () => {
    const editor = new Editor(untilStopped);
    const sessionId = await editor.open();
    const first = editor.prompt(sessionId);
    expect((await editor.prompt(sessionId)).error.code).toBe(-32600);
    const again = { sessionId, cwd: project, mcpServers: [] };
    expect((await editor.call('session/load', again)).error.code).toBe(-32600);
    editor.write({ method: 'session/cancel', params: { sessionId } });
    expect((await first).result).toEqual({ stopReason: 'cancelled' });
  });
});

describe('cancelling', () => {
  it('works before the turn has begun, and ends with the word for it', async () => {
    const editor = new Editor(untilStopped);
    const sessionId = await editor.open();
    const turn = editor.prompt(sessionId);
    editor.write({ method: 'session/cancel', params: { sessionId } });
    expect((await turn).result).toEqual({ stopReason: 'cancelled' });
    // Nothing runs, so there is nothing to cancel.
    editor.write({ method: 'session/cancel', params: { sessionId } });
    editor.write({ method: 'session/cancel', params: {} });
    expect(await editor.ok('session/close', { sessionId })).toEqual({});
  });

  it('takes no yes from a permission request of a turn that was cancelled', async () => {
    let decision: string | undefined;
    const editor = new Editor(async ({ requestApproval, signal }) => {
      decision = await requestApproval('Bash', 'rm -rf build');
      signal.throwIfAborted();
      return {};
    });
    const sessionId = await editor.open();
    let agree!: () => void;
    editor.answer = () =>
      new Promise((resolve) => {
        agree = () => resolve({ outcome: { outcome: 'selected', optionId: 'allow' } });
      });
    const turn = editor.prompt(sessionId);
    await vi.waitFor(() => expect(agree).toBeDefined());
    editor.write({ method: 'session/cancel', params: { sessionId } });
    agree();
    expect((await turn).result).toEqual({ stopReason: 'cancelled' });
    expect(decision).toBe('deny');
  });

  it('stops the turn of a session that is closed', async () => {
    const editor = new Editor(untilStopped);
    const sessionId = await editor.open();
    const turn = editor.prompt(sessionId);
    expect(await editor.ok('session/close', { sessionId })).toEqual({});
    expect((await turn).result).toEqual({ stopReason: 'cancelled' });
    expect((await editor.prompt(sessionId)).error.code).toBe(-32002);
    expect(await editor.ok('session/close', { sessionId })).toEqual({});
  });
});

describe('asking the user', () => {
  const RULE = 'Bash(npm test)';
  const selected = (optionId: unknown) => ({ outcome: { outcome: 'selected', optionId } });

  it.each<[string, () => unknown, string]>([
    ['allow once', () => selected('allow'), 'allow'],
    ['allow always', () => selected('always'), 'always'],
    ['reject', () => selected('deny'), 'deny'],
    ['cancelled', () => ({ outcome: { outcome: 'cancelled' } }), 'deny'],
    ['an option nobody offered', () => selected('allow_always'), 'deny'],
    ['an outcome nobody knows', () => ({ outcome: { outcome: 'ok', optionId: 'allow' } }), 'deny'],
    ['nothing', () => null, 'deny'],
    [
      'an error',
      () => {
        throw new Error('not supported');
      },
      'deny',
    ],
  ])('takes only an offered option as an answer: %s', async (_name, answer, expected) => {
    let decision: string | undefined;
    const editor = new Editor(async (args) => {
      args.publishToolStarted('t1', 'Bash', { command: 'npm test' });
      decision = await args.requestApproval('Bash', 'requires approval: npm test', RULE, 't1');
      args.publishToolCompleted('t1', { content: 'x', isError: decision === 'deny' });
      return {};
    });
    const asked: Json[] = [];
    editor.answer = (method, params) => {
      asked.push({ method, ...params });
      return answer();
    };
    const sessionId = await editor.open();
    expect((await editor.prompt(sessionId)).result).toEqual({ stopReason: 'end_turn' });
    expect(decision).toBe(expected);
    const text = '```\nrequires approval: npm test\n```';
    expect(asked).toEqual([
      {
        ...{ method: 'session/request_permission', sessionId },
        toolCall: {
          ...{ toolCallId: 't1', title: 'npm test', kind: 'execute', status: 'pending' },
          content: [{ type: 'content', content: { type: 'text', text } }],
        },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always', name: `Always allow ${RULE} here`, kind: 'allow_always' },
          { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
        ],
      },
    ]);
  });

  it('shows a call that only a sub-agent knows of, and offers no rule without one', async () => {
    const editor = new Editor(async (args) => {
      await args.requestApproval('Edit', 'a sub-agent wants this', undefined, 'unknown');
      return {};
    });
    let options: Json[] = [];
    editor.answer = (_method, params) => {
      options = params.options as Json[];
      return selected('always');
    };
    await editor.prompt(await editor.open());
    expect(options.map(({ optionId }) => optionId)).toEqual(['allow', 'deny']);
    const [call, end] = editor.updates();
    expect(call).toMatchObject({ sessionUpdate: 'tool_call', title: 'Edit', status: 'pending' });
    expect(end).toEqual({
      ...{ sessionUpdate: 'tool_call_update', toolCallId: call!.toolCallId, status: 'failed' },
    });
  });

  const asks =
    (multiSelect: boolean, options = [{ label: 'A', description: 'first' }, bare('B')]) =>
    async ({ requestUserInput }: TurnExecutionArgs): Promise<TurnExecutionResult> => {
      const answer = await requestUserInput({ question: 'Which?', options, multiSelect });
      return { items: [says(`got ${answer}`)] };
    };
  const bare = (label: string) => ({ label, description: '' });

  it.each<[string, boolean, unknown, string]>([
    ['one', false, { choice: 'A' }, 'A'],
    ['several', true, { choice: ['A', 'B'] }, 'A, B'],
    ['its own words', false, { other: 'C' }, 'C'],
    ['nothing', false, {}, 'The user did not answer this question.'],
  ])('asks a question with a form: %s', async (_name, several, content, expected) => {
    const editor = new Editor(asks(several));
    let form: Json = {};
    editor.answer = (method, params) => {
      expect(method).toBe('elicitation/create');
      form = params;
      return { action: 'accept', content };
    };
    const sessionId = await editor.open({ elicitation: { form: {} } });
    await editor.prompt(sessionId);
    const titled = ['A', 'B'].map((label) => ({ const: label, title: label }));
    expect(form).toEqual({
      ...{ sessionId, mode: 'form', message: 'Which?\n- A: first' },
      requestedSchema: {
        type: 'object',
        properties: {
          choice: several
            ? { type: 'array', title: 'Choices', items: { anyOf: titled } }
            : { type: 'string', title: 'Choice', oneOf: titled },
          other: { type: 'string', title: 'Something else' },
        },
      },
    });
    const again = { sessionId, cwd: project, mcpServers: [] };
    await editor.ok('session/load', again);
    expect(editor.updates('agent_message_chunk').at(-1)!.content.text).toBe(`got ${expected}`);
  });

  it('never makes up an answer for a client that cannot show a question', async () => {
    const editor = new Editor(asks(false));
    const sessionId = await editor.open();
    await editor.prompt(sessionId);
    expect(editor.seen.some(({ method }) => method === 'elicitation/create')).toBe(false);
    await editor.ok('session/load', { sessionId, cwd: project, mcpServers: [] });
    expect(editor.updates('agent_message_chunk').at(-1)!.content.text).toContain('did not answer');
  });
});

describe('sessions', () => {
  it('replays a session that another client can have started', async () => {
    const call = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } };
    const result = { type: 'tool_result', tool_use_id: 't1', content: 'a.ts' };
    const first = new Editor(async () => ({
      items: [
        says('Listing.', call),
        {
          type: 'tool_result' as const,
          payload: { message: { role: 'user', content: [result] } },
        },
        says('One file.'),
      ],
    }));
    const sessionId = await first.open();
    await first.prompt(sessionId, 'What is here?');
    await first.leave();

    const second = new Editor(nothing);
    await second.ok('initialize', { protocolVersion: 1 });
    const { sessions } = await second.ok('session/list', { cwd: project });
    expect(sessions).toEqual([
      { sessionId, cwd: project, title: 'What is here?', updatedAt: expect.any(String) },
    ]);
    const params = { sessionId, cwd: project, mcpServers: [] };
    const loaded = await second.ok('session/load', params);
    expect(loaded.modes.currentModeId).toBe('default');
    expect(second.seen.at(-1)).toHaveProperty('result');
    expect(
      second
        .updates()
        .map(({ sessionUpdate, content, toolCallId, status }) => [
          sessionUpdate,
          content?.text ?? `${toolCallId} ${status}`,
        ]),
    ).toEqual([
      ['user_message_chunk', 'What is here?'],
      ['agent_message_chunk', 'Listing.'],
      ['tool_call', 't1 in_progress'],
      ['tool_call_update', 't1 completed'],
      ['agent_message_chunk', 'One file.'],
    ]);
    second.seen.length = 0;
    await second.ok('session/resume', { sessionId, cwd: project });
    expect(second.updates()).toEqual([]);
    expect((await second.prompt(sessionId)).result).toEqual({ stopReason: 'end_turn' });
    expect(await second.ok('session/set_title', { sessionId, title: ' Mine ' })).toEqual({
      title: 'Mine',
    });
    expect((await second.ok('session/list')).sessions[0].title).toBe('Mine');
  });

  it('opens a session only in its own folder', async () => {
    const editor = new Editor(nothing);
    const sessionId = await editor.open();
    await editor.prompt(sessionId);
    const elsewhere = { sessionId, cwd: root, mcpServers: [] };
    expect((await editor.call('session/load', elsewhere)).error).toMatchObject({
      ...{ code: -32602, message: expect.stringContaining(project) },
    });
    expect((await editor.ok('session/list', { cwd: root })).sessions).toEqual([]);
    const missing = { sessionId: 'thread-x', cwd: project, mcpServers: [] };
    expect((await editor.call('session/load', missing)).error.code).toBe(-32002);
  });

  it('refuses a folder it cannot work in', async () => {
    const editor = new Editor(nothing);
    await editor.ok('initialize', { protocolVersion: 1 });
    for (const params of [
      { cwd: 'project' },
      { cwd: join(root, 'missing') },
      { cwd: project, additionalDirectories: [root] },
    ])
      expect((await editor.call('session/new', { mcpServers: [], ...params })).error.code).toBe(
        -32602,
      );
  });

  it('lists sessions in pages', async () => {
    const editor = new Editor(nothing);
    await editor.open();
    for (let n = 1; n < 51; n++) await editor.ok('session/new', { cwd: project, mcpServers: [] });
    const { sessions, nextCursor } = await editor.ok('session/list', { cwd: project });
    expect(sessions).toHaveLength(50);
    const rest = await editor.ok('session/list', { cwd: project, cursor: nextCursor });
    expect(rest.sessions).toHaveLength(1);
    expect(rest).not.toHaveProperty('nextCursor');
    expect((await editor.call('session/list', { cursor: 'x' })).error.code).toBe(-32602);
  });
});

describe('MCP servers', () => {
  it('reads those of the editor, under names that a tool name can have', () => {
    const list = [
      { name: 'My files', command: '/bin/files', args: ['-x'], env: [{ name: 'KEY', value: '1' }] },
      { name: 'My/files', type: 'http', url: 'https://a.test', headers: [] },
      { name: 'old', type: 'sse', url: 'https://b.test', headers: [{ name: 'X', value: 'y' }] },
    ];
    expect(mcpServers(list)).toEqual({
      My_files: { transport: 'stdio', command: '/bin/files', args: ['-x'], env: { KEY: '1' } },
      My_files_2: { transport: 'http', url: 'https://a.test', headers: {} },
      old: { transport: 'sse', url: 'https://b.test', headers: { X: 'y' } },
    });
    for (const wrong of [
      undefined,
      [{ command: 'a' }],
      [{ name: 'a' }],
      [{ name: 'a', type: 'acp' }],
      [{ name: 'a', command: 'b', args: [1] }],
    ])
      expect(() => mcpServers(wrong)).toThrow();
  });
});

describe('mode, model and effort', () => {
  it('starts with those of the settings, and uses what the user picks', async () => {
    const inputs: Json[] = [];
    const editor = new Editor(async ({ input }) => {
      inputs.push(input);
      return {};
    });
    await editor.ok('initialize', { protocolVersion: 1 });
    const { sessionId, modes, configOptions } = await editor.ok('session/new', {
      ...{ cwd: project, mcpServers: [] },
    });
    expect(modes.currentModeId).toBe('default');
    expect(modes.availableModes.map(({ id }: Json) => id)).toEqual([
      ...['default', 'acceptEdits', 'plan'],
    ]);
    expect(
      configOptions.map(({ id, category, currentValue }: Json) => [id, category, currentValue]),
    ).toEqual([
      ['mode', 'mode', 'default'],
      ['model', 'model', 'local-model'],
      ['effort', 'thought_level', 'medium'],
    ]);
    await editor.ok('session/set_mode', { sessionId, modeId: 'plan' });
    expect(editor.updates('config_option_update')[0]!.configOptions[0].currentValue).toBe('plan');
    const set = (configId: string, value: string) =>
      editor.call('session/set_config_option', { sessionId, configId, value });
    const { result } = await set('model', 'deepseek-chat');
    expect(result.configOptions[1].currentValue).toBe('deepseek-chat');
    await set('effort', 'high');
    await set('mode', 'acceptEdits');
    expect(editor.updates('current_mode_update')).toEqual([
      { sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' },
    ]);
    // Skipping every question is not something an editor can pick by itself.
    for (const [id, value] of [
      ...[['mode', 'bypassPermissions'] as const, ['model', 'no-such'] as const],
      ...[['effort', ''] as const, ['theme', 'dark'] as const],
    ])
      expect((await set(id, value)).error.code).toBe(-32602);
    expect(
      (await editor.call('session/set_mode', { sessionId, modeId: 'bypassPermissions' })).error
        .code,
    ).toBe(-32602);
    await editor.prompt(sessionId);
    expect(inputs).toEqual([
      { text: 'go', mode: 'acceptEdits', model: 'deepseek-chat', effort: 'high' },
    ]);
  });

  it('leaves plan mode when the plan is done', async () => {
    const editor = new Editor(async (args) => {
      args.publishToolStarted('t1', 'ExitPlanMode', { plan: 'Do it' });
      args.publishToolCompleted('t1', { content: '', data: { exitPlanMode: true } } as never);
      return {};
    });
    const sessionId = await editor.open();
    await editor.ok('session/set_mode', { sessionId, modeId: 'plan' });
    await editor.prompt(sessionId);
    expect(editor.updates('current_mode_update')).toEqual([
      { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    ]);
  });
});
