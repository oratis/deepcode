// `deepcode acp` as an editor would use it, with everything real but the model.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { runAcpCommand } from './acp-cmd.js';
import { startModel, type ModelAnswer, type ModelServer } from './model-server.test-util.js';

vi.setConfig({ testTimeout: 60_000 });

type Json = Record<string, any>;

/** Its only tool says which process it is. */
const MCP_SERVER = `
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const inputSchema = { type: 'object' };
  if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion,
    serverInfo: { name: 'pid', version: '1' }, capabilities: { tools: {} } } });
  if (method === 'tools/list') send({ id, result: { tools: [{ name: 'pid', inputSchema }] } });
  if (method === 'tools/call') send({ id, result: { content: [{ type: 'text',
    text: process.env.LABEL + ' ' + process.pid }] } });
});
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let root: string;
let home: string;
let cwd: string;
let model: ModelServer;
/** What the model does first. After a result it is done. */
let first: ModelAnswer;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-acp-')));
  home = join(root, '.deepcode');
  cwd = join(root, 'project');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  vi.stubEnv('DEEPSEEK_API_KEY', 'not-a-key');
  model = await startModel(({ results }) => (results.length ? 'Done.' : first));
  await writeFile(join(home, 'settings.json'), JSON.stringify({ baseURL: model.baseURL }));
});
afterEach(async () => {
  await model.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function start(answer: (method: string, params: Json) => unknown = () => null) {
  const [input, output, errOutput] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const ended = runAcpCommand({ home, input, output, errOutput });
  const seen: Json[] = [];
  const waiting = new Map<number, (message: Json) => void>();
  const write = (message: Json): void =>
    void input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  createInterface({ input: output }).on('line', (line) => {
    const message = JSON.parse(line) as Json;
    seen.push(message);
    const { id, method, params } = message;
    if (method === undefined) waiting.get(id as number)!(message);
    else if (id !== undefined) write({ id, result: answer(method, params) });
  });
  const call = async (method: string, params: Json = {}): Promise<Json> => {
    const id = waiting.size + 1;
    const answered = new Promise<Json>((resolve) => waiting.set(id, resolve));
    write({ id, method, params });
    const { result, error } = await answered;
    if (error) throw new Error(error.message);
    return result as Json;
  };
  return {
    ...{ call, ended, seen },
    leave: () => {
      input.end();
      return ended;
    },
    say: (sessionId: string, text: string) =>
      call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    updates: () =>
      seen.filter(({ method }) => method === 'session/update').map(({ params }) => params.update),
  };
}

const toolsOf = ({ requests }: ModelServer): string[] =>
  requests.at(-1)!.body.tools!.map((tool) => tool.function.name);

it('asks the editor before it writes, about the call it has shown', async () => {
  const path = join(cwd, 'a.txt');
  first = { tool: 'Write', input: { file_path: path, content: 'hello' } };
  const asked: Json[] = [];
  const editor = start((method, params) => {
    asked.push({ method, ...params });
    return { outcome: { outcome: 'selected', optionId: 'allow' } };
  });
  await editor.call('initialize', { protocolVersion: 1 });
  const { sessionId } = await editor.call('session/new', { cwd, mcpServers: [] });
  const before = await readFile(path, 'utf8').catch(() => 'nothing yet');
  expect(await editor.say(sessionId, 'write a file')).toEqual({ stopReason: 'end_turn' });
  expect(before).toBe('nothing yet');
  expect(await readFile(path, 'utf8')).toBe('hello');

  const call = editor.updates().find(({ sessionUpdate }) => sessionUpdate === 'tool_call')!;
  const change = { type: 'diff', path, oldText: null, newText: 'hello' };
  expect(call).toMatchObject({ title: 'Write a.txt', kind: 'edit', content: [change] });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.toolCall.toolCallId).toBe(call.toolCallId);
  expect(asked[0]!.toolCall.content.at(-1)).toEqual(change);
  // The model asks in its answer where a client can't show a question.
  expect(toolsOf(model)).not.toContain('AskUserQuestion');
  expect(toolsOf(model)).toContain('Write');
  expect(await editor.leave()).toBe(0);
});

it('works with the MCP servers of the editor until the session is closed', async () => {
  first = { tool: 'mcp__My_tools__pid', input: {} };
  const editor = start(() => ({ outcome: { outcome: 'selected', optionId: 'allow' } }));
  await editor.call('initialize', {
    ...{ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
  });
  const server = {
    ...{ name: 'My tools', command: process.execPath, args: ['-e', MCP_SERVER] },
    env: [{ name: 'LABEL', value: 'process' }],
  };
  const { sessionId } = await editor.call('session/new', { cwd, mcpServers: [server] });
  await editor.say(sessionId, 'who are you?');
  const [, pid] = /^process (\d+)$/.exec(model.requests.at(-1)!.results[0]!)!;
  expect(toolsOf(model)).toContain('AskUserQuestion');
  expect(alive(Number(pid))).toBe(true);
  await editor.call('session/close', { sessionId });
  await expect.poll(() => alive(Number(pid))).toBe(false);
  // It is not in the settings, so another session does not have it.
  const other = await editor.call('session/new', { cwd, mcpServers: [] });
  await editor.say(other.sessionId, 'and now?');
  expect(toolsOf(model).filter((name) => name.startsWith('mcp__'))).toEqual([]);
  expect(await editor.leave()).toBe(0);
});

it('tells a person who starts it what it is for', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const errOutput = new PassThrough();
  input.end();
  await runAcpCommand({ home, input, output: new PassThrough(), errOutput });
  expect((errOutput.read() as Buffer).toString()).toContain('for editors');
});
