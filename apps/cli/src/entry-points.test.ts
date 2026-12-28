// The same person, project and message through every way in: `deepcode -p`, a
// CLI session and the app-server. What the model is sent has to be the same,
// and what `-p` prints and returns is a contract with scripts.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createDefaultTurnExecutor } from '@deepcode/app-server';
import {
  computeSourceHash,
  DirectoryTrustStore,
  saveTrustState,
  SessionManager,
} from '@deepcode/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';
import { openSession } from './cli-session.test-util.js';
import { runHeadless, type HeadlessOpts } from './headless.js';
import {
  startModel,
  type ModelAnswer,
  type ModelRequest,
  type ModelServer,
} from './model-server.test-util.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const MCP_SERVER = `
import { createInterface } from 'node:readline';
const tools = [{ name: 'look', description: process.argv[2], inputSchema: { type: 'object' } }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const { protocolVersion } = params ?? {};
  const result = method === 'initialize'
    ? { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } }
    : { tools };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;

let root: string;
let home: string;
let cwd: string;
let model: ModelServer;
let answer: (request: ModelRequest) => ModelAnswer;
let settings: Record<string, unknown>;

const configure = (more: Record<string, unknown> = {}): Promise<void> =>
  writeFile(join(home, 'settings.json'), JSON.stringify({ ...settings, ...more }));

async function file(path: string, text: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-entry-')));
  home = join(root, '.deepcode');
  cwd = join(root, 'project');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  for (const name of ['DEEPSEEK_AUTH_TOKEN', 'DEEPCODE_API_KEY_HELPER', 'DEEPSEEK_BASE_URL'])
    vi.stubEnv(name, undefined);
  vi.stubEnv('DEEPSEEK_API_KEY', 'not-a-key');
  vi.stubEnv('DEEPCODE_EFFORT_LEVEL', undefined);
  answer = ({ results }) =>
    results.length ? 'It says hi.' : { tool: 'Read', input: { file_path: join(cwd, 'note.txt') } };
  model = await startModel((request) => answer(request));
  const script = join(root, 'server.mjs');
  await writeFile(script, MCP_SERVER);
  const server = (says: string) => ({ command: process.execPath, args: [script, says] });
  settings = {
    baseURL: model.baseURL,
    permissions: { allow: ['Read'] },
    outputStyle: 'terse',
    mcpServers: { now: server('at once'), later: { ...server('if needed'), alwaysLoad: false } },
  };
  await configure();
  await file(join(home, 'DEEPCODE.md'), 'The user likes tests.');
  await file(join(home, 'output-styles', 'terse.md'), '---\nname: terse\n---\nUse few words.');
  await file(
    join(home, 'skills', 'mine', 'SKILL.md'),
    '---\nname: mine\ndescription: A skill of the user.\n---\nDo it.',
  );
  await file(join(cwd, 'CLAUDE.md'), 'The project uses pnpm.');
  await file(join(cwd, 'note.txt'), 'hi\n');
  const plugin = join(home, 'plugins', 'extra');
  await file(
    join(plugin, 'plugin.json'),
    JSON.stringify({
      ...{ name: 'extra', version: '1.0.0' },
      contributes: { mcpServers: { plugged: server('from a plugin') } },
    }),
  );
  await file(
    join(plugin, 'skills', 'theirs', 'SKILL.md'),
    '---\nname: theirs\ndescription: A skill of the plugin.\n---\nDo it.',
  );
  const sourceHash = await computeSourceHash(plugin);
  const trust = { version: '1.0.0', installedAt: '2026-01-01', sourceHash, trustedBy: 'user' };
  await saveTrustState(root, { plugins: { extra: trust } } as never);
  await new DirectoryTrustStore({ home: root }).trust(cwd, 'full');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await model.close();
  await rm(root, { recursive: true, force: true });
});

async function headless(options: Partial<HeadlessOpts> = {}): Promise<[number, string, string]> {
  const texts = ['', ''];
  const [output, errOutput] = texts.map((_, i) =>
    new PassThrough().on('data', (chunk: Buffer) => (texts[i] += chunk.toString())),
  ) as [PassThrough, PassThrough];
  const code = await runHeadless({
    ...{ output, errOutput, cwd, home: root, prompt: 'What does it say?' },
    ...{ outputFormat: 'text', ...options },
  });
  return [code, texts[0]!, texts[1]!];
}

async function session(options: Partial<Parameters<typeof openSession>[0]> = {}): Promise<string> {
  const cli = openSession({ cwd, home: root, ...options });
  await cli.say('What does it say?');
  await cli.seen('It says hi.');
  await cli.say('/exit');
  expect(await cli.ended).toBe(0);
  return cli.text();
}

async function server(): Promise<void> {
  const id = 'thread';
  const thread = { id, cwd, createdAt: '', updatedAt: '', turns: [] };
  await new SessionManager({ root: join(home, 'sessions') }).materialize(thread, []);
  const ignore = (): void => undefined;
  const result = await createDefaultTurnExecutor(home, {
    forceFileCredentials: true,
    builtinSkills: await resolveBuiltinSkillsDir(),
  }).execute({
    thread,
    turn: { id: 'turn', threadId: id, status: 'in_progress', startedAt: '', items: [] },
    input: { text: 'What does it say?' },
    signal: new AbortController().signal,
    ...{ publishDelta: ignore, publishReasoning: ignore, publishUsage: ignore },
    ...{ publishToolStarted: ignore, publishToolCompleted: ignore },
    requestApproval: async () => 'deny',
    requestUserInput: async () => '',
  });
  expect(result.status).toBe('completed');
}

/** What the model got, and the names of its tools. */
async function sent(run: () => Promise<unknown>): Promise<[ModelRequest['body'], string[]]> {
  model.requests.length = 0;
  await run();
  expect(model.requests).toHaveLength(2);
  const { body } = model.requests[1]!;
  return [body, body.tools!.map((tool) => tool.function.name)];
}

describe('every way in', () => {
  it('sends the model the same', async () => {
    const [body, tools] = await sent(headless);
    const [system] = body.messages;
    for (const part of [
      'You are DeepCode',
      'The user likes tests.',
      'The project uses pnpm.',
      'A skill of the user.',
      'A skill of the plugin.',
      'security-review',
      'Use few words.',
    ])
      expect(system!.content).toContain(part);
    expect(tools).toEqual(
      expect.arrayContaining([
        'Read',
        'Skill',
        'ToolSearch',
        'mcp__now__look',
        'mcp__plugged__look',
      ]),
    );
    expect(tools).not.toContain('mcp__later__look');

    expect((await sent(session))[0]).toEqual(body);
    const [served] = await sent(server);
    // Its clients show findings of a review next to the lines they are about.
    served.messages[0]!.content = served.messages[0]!.content.replace(
      / For code review, call SubmitReviewFinding [^]*? line range\./,
      '',
    );
    expect(served).toEqual(body);
  });

  it('leaves plugins out where they are switched off', async () => {
    await configure({ plugins: { globalEnabled: false } });
    for (const run of [headless, session, server]) {
      const [body, tools] = await sent(run);
      expect(tools).toContain('mcp__now__look');
      expect(tools).not.toContain('mcp__plugged__look');
      expect(body.messages[0]!.content).not.toContain('A skill of the plugin.');
    }
    await configure();
    for (const run of [headless, session])
      expect((await sent(() => run({ noPlugins: true })))[1]).not.toContain('mcp__plugged__look');
  });

  it('takes the effort from the environment before the settings', async () => {
    await configure({ effortLevel: 'low' });
    const low = (await sent(headless))[0].max_tokens;
    vi.stubEnv('DEEPCODE_EFFORT_LEVEL', 'max');
    const all = [headless, session, server];
    for (const run of all) expect((await sent(run))[0].max_tokens).toBeGreaterThan(Number(low));
    expect((await sent(() => headless({ effort: 'low' })))[0].max_tokens).toBe(low);
  });
});

describe('deepcode -p', () => {
  it('prints text', async () => {
    const [code, text, problems] = await headless();
    // Not on stdout, which is for the answer.
    expect([code, problems]).toEqual([0, '  ⊞ Plugins: 1 loaded · 0 hook event(s) contributed\n']);
    expect(text.replaceAll(cwd, '<project>')).toMatchInlineSnapshot(`
      "
        ● Read  <project>/note.txt
          ✓      1	hi
           2	
      It says hi.
      "
    `);
  });

  it('prints one JSON object', async () => {
    const [code, text] = await headless({ outputFormat: 'json' });
    expect(code).toBe(0);
    const { events, ...result } = JSON.parse(text) as { events: Array<{ type: string }> };
    expect(result).toMatchInlineSnapshot(`
      {
        "exitCode": 0,
        "stopReason": "end_turn",
        "text": "It says hi.",
        "usage": {
          "cacheReadTokens": 0,
          "inputTokens": 200,
          "outputTokens": 20,
          "reasoningTokens": 0,
        },
      }
    `);
    expect(events.map(({ type }) => type)).toMatchInlineSnapshot(`
      [
        "usage",
        "model_step_complete",
        "tool_use",
        "tool_result",
        "text_delta",
        "usage",
        "model_step_complete",
        "turn_complete",
      ]
    `);
  });

  it('prints one event a line', async () => {
    const [code, text] = await headless({ outputFormat: 'stream-json' });
    expect(code).toBe(0);
    const types = text
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toMatchInlineSnapshot(`
      [
        "usage",
        "model_step_complete",
        "tool_use",
        "tool_result",
        "usage",
        "model_step_complete",
        "turn_complete",
      ]
    `);
    const [, partial] = await headless({
      outputFormat: 'stream-json',
      includePartialMessages: true,
    });
    expect(partial).toContain('"text_delta"');
  });

  it('says with its exit code how it went', async () => {
    expect((await headless({ maxTurns: 1 }))[0]).toBe(4);
    answer = () => {
      process.emit('SIGINT');
      return 'too late';
    };
    expect((await headless())[0]).toBe(5);
    answer = () => ({ tool: 'Bash', input: { command: 'touch made' } });
    expect((await headless({ onApprovalRequired: 'abort' }))[0]).toBe(6);
    await expect(readFile(join(cwd, 'made'))).rejects.toThrow('ENOENT');
    vi.stubEnv('DEEPSEEK_API_KEY', undefined);
    const [code, , problem] = await headless();
    expect([code, problem]).toEqual([3, expect.stringContaining('credentials')]);
  });

  it('takes --system-prompt, --append-system-prompt and the lists of tools', async () => {
    const [body, tools] = await sent(() =>
      headless({
        systemPromptOverride: 'Be a parrot.',
        appendSystemPrompt: 'The end.',
        disallowedTools: ['Bash'],
      }),
    );
    const [system] = body.messages;
    expect(system!.content).toMatch(/^Be a parrot\.[^]*Use few words\.[^]*The end\.$/);
    expect(system!.content).not.toContain('You are DeepCode');
    expect(tools).not.toContain('Bash');
    expect((await sent(() => headless({ allowedTools: ['Read'] })))[1]).not.toContain('Grep');
  });
});
