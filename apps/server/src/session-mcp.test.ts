// MCP servers of a session, from the turn that connects one to whatever ends it.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DirectoryTrustStore,
  gateUntrustedSettings,
  loadSettings,
  RuntimeHost,
  type DeepCodeSettings,
  type Provider,
} from '@deepcode/core';
import { computeSourceHash } from '@deepcode/core/plugins';
import type {
  InitializeResult,
  McpListResult,
  ProtocolEvent,
  ProtocolMethod,
  ThreadSnapshot,
  TurnSnapshot,
} from '@deepcode/protocol';

import {
  alive,
  fakeServers,
  type FakeServers,
} from '../../../packages/core/src/mcp/fake-server.test-util.js';
import { composeRuntime } from './runtime-composition.js';
import { RuntimeHostExecutor } from './runtime-executor.js';
import { AppServer } from './server.js';
import { SessionMcp } from './session-mcp.js';
import { CanonicalThreadStore } from './store.js';

vi.setConfig({ testTimeout: 30_000 });

let root: string;
let home: string;
let folder: string;
let fake: FakeServers;
let server: AppServer;
let events: ProtocolEvent[];
let answer = '';

/** The message is the tool to call, or anything else for none. */
const provider: Provider = {
  name: 'scripted',
  async runTurn({ messages }) {
    const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
    const [block] = messages.at(-1)!.content;
    if (block?.type === 'tool_result') answer = JSON.stringify(block.content);
    if (block?.type !== 'text' || !block.text.startsWith('mcp__'))
      return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
    const [, name, input] = /^(\S+) ?(.*)$/s.exec(block.text)!;
    return {
      content: [{ type: 'tool_use', id: 'call', name: name!, input: JSON.parse(input || '{}') }],
      ...{ stopReason: 'tool_use', usage },
    };
  },
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-server-mcp-')));
  home = join(root, 'home');
  folder = join(root, 'project');
  await Promise.all([mkdir(home), mkdir(join(folder, '.deepcode'), { recursive: true })]);
  fake = await fakeServers(root);
  events = [];
  const mcp = new SessionMcp(home, (threadId) => events.push({ type: 'mcp.changed', threadId }));
  const store = new CanonicalThreadStore(join(root, 'threads-v1'), join(root, 'sessions'));
  server = new AppServer({
    ...{ store, mcp },
    executor: new RuntimeHostExecutor({
      createHost: async (cwd, _mode, { threadId, signal }) => {
        const loaded = await loadSettings({ cwd, directory: home });
        const trust = await new DirectoryTrustStore({ directory: home }).statusFor(cwd);
        const { settings } = gateUntrustedSettings(loaded, trust);
        const composed = await composeRuntime({
          ...{ cwd, directory: home, settings, signal, mode: 'bypassPermissions' },
          mcp: mcp.of(threadId, cwd),
        });
        const host = new RuntimeHost({
          ...{ provider, cwd, tools: composed.tools, mode: 'bypassPermissions' as const },
          ...{ disableLedger: true, sandboxDefaultMode: 'danger-full-access' as const },
        });
        return { host, diagnostics: composed.diagnostics, close: () => composed.close() };
      },
      model: 'fake',
    }),
  });
});
afterEach(async () => {
  await server.shutdown();
  await rm(root, { recursive: true, force: true });
});

let id = 0;
async function call<T>(method: ProtocolMethod, params: Record<string, unknown> = {}): Promise<T> {
  const { result, error } = await server.handle({ id: ++id, method, params });
  if (error) throw new Error(`${error.code}: ${error.message}`);
  return result as T;
}
async function session() {
  const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd: folder });
  const start = (text: string) => call<TurnSnapshot>('turn/start', { threadId, input: { text } });
  return {
    ...{ threadId, start },
    send: async (text: string) => {
      answer = '';
      await start(text);
      await server.waitForIdle();
      return answer;
    },
    servers: async () => (await call<McpListResult>('mcp/list', { threadId })).servers,
  };
}
const configure = (settings: DeepCodeSettings, base = home): Promise<void> =>
  writeFile(join(base, 'settings.json'), JSON.stringify(settings));

async function installPlugin(name: string, mcpServers: object): Promise<void> {
  const folder = join(home, 'plugins', name);
  await mkdir(folder, { recursive: true });
  const manifest = { name, version: '1.0.0', contributes: { mcpServers } };
  await writeFile(join(folder, 'plugin.json'), JSON.stringify(manifest));
  const trusted = {
    ...{ version: '1.0.0', trustedBy: 'user', installedAt: new Date().toISOString() },
    sourceHash: await computeSourceHash(folder),
  };
  const state = JSON.stringify({ plugins: { [name]: trusted } });
  await writeFile(join(home, 'plugins-trust.json'), state);
}

describe('mcp/*', () => {
  it('keeps a server between turns, and gives each session its own', async () => {
    await configure({ mcpServers: { a: fake.server('a') } });
    expect((await call<InitializeResult>('initialize')).capabilities.mcp).toBe(true);
    const mine = await session();
    expect(await mine.servers()).toEqual([
      { name: 'a', source: 'settings', transport: 'stdio', state: 'idle' },
    ]);
    const first = await mine.send('mcp__a__pid');
    expect(await mine.send('mcp__a__pid')).toBe(first);
    expect(await mine.send('mcp__a__cwd')).toContain(folder);
    expect(await mine.servers()).toMatchObject([{ state: 'connected', tools: 6 }]);
    expect(events).toContainEqual({ type: 'mcp.changed', threadId: mine.threadId });

    const other = await session();
    expect(await other.send('mcp__a__pid')).not.toBe(first);
    const pids = await fake.started('a');
    expect(pids).toHaveLength(2);
    await call('thread/archive', { threadId: mine.threadId });
    expect(pids.map(alive)).toEqual([false, true]);
    await server.shutdown();
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it('does not say what a server is started with', async () => {
    const secret = 'sk-very-secret';
    await configure({
      mcpServers: {
        a: { ...fake.server('a'), env: { TOKEN: secret } },
        b: { type: 'http', url: `http://127.0.0.1:1/${secret}`, headers: { auth: secret } },
      },
    });
    const { send, servers } = await session();
    await send('hello');
    const listed = await servers();
    const states = listed.map(({ name, state }) => `${name} ${state}`);
    expect(states).toEqual(['a connected', 'b failed']);
    expect(JSON.stringify(listed)).not.toContain(secret);
  });

  it('says why a server is not there, and connects it when asked to', async () => {
    await configure({ mcpServers: { a: fake.server('a', 'fails') } });
    const { threadId, send, servers } = await session();
    await send('hello');
    expect(await servers()).toEqual([
      {
        ...{ name: 'a', source: 'settings', transport: 'stdio', state: 'failed' },
        ...{ error: 'the server ended with exit code 3', output: 'API key is missing' },
      },
    ]);
    const { thread } = await threadOf(threadId);
    expect(JSON.stringify(thread)).toContain('ended with exit code 3');

    await configure({ mcpServers: { a: fake.server('a') } });
    const { servers: now } = await call<McpListResult>('mcp/reconnect', { threadId, server: 'a' });
    expect(now[0]!.state).toBe('connecting');
    await vi.waitFor(async () => expect((await servers())[0]!.state).toBe('connected'), 10_000);
    await expect(call('mcp/reconnect', { threadId, server: 'b' })).rejects.toThrow('no MCP server');
    await expect(call('mcp/reconnect', { threadId, server: 'toString' })).rejects.toThrow();
  });

  it('leaves out what is off, and what only an untrusted project asks for', async () => {
    await configure({ mcpServers: { a: fake.server('a') }, disabledMcpjsonServers: ['a'] });
    await configure({ mcpServers: { theirs: fake.server('theirs') } }, join(folder, '.deepcode'));
    const { threadId, send, servers } = await session();
    await send('hello');
    const states = [
      ['a', 'off'],
      ['theirs', 'untrusted'],
    ];
    expect((await servers()).map(({ name, state }) => [name, state])).toEqual(states);
    const before = await call<McpListResult>('mcp/list', { cwd: folder });
    expect(before.servers.map(({ name, state }) => [name, state])).toEqual(states);
    await expect(call('mcp/reconnect', { threadId, server: 'theirs' })).rejects.toThrow();
    expect(await fake.started('theirs')).toEqual([]);
  });

  it('ends the servers of a plugin that was switched off', async () => {
    await installPlugin('extra', { x: fake.server('x') });
    await configure({});
    const { send, servers } = await session();
    await send('mcp__x__pid');
    expect(await servers()).toMatchObject([{ name: 'x', source: 'plugin', state: 'connected' }]);
    const [pid] = await fake.started('x');
    await configure({ disabledPlugins: ['extra'] });
    expect(await send('mcp__x__pid')).not.toContain(String(pid));
    expect(alive(pid!)).toBe(false);
    expect(await servers()).toEqual([]);
  });

  it('ends a call with the turn, and connects again for the next', async () => {
    await configure({ mcpServers: { a: fake.server('a', 'stubborn') } });
    const { threadId, start, send } = await session();
    const [started, file] = [join(root, 'started'), join(root, 'late')];
    const input = JSON.stringify({ started, file, ms: 2_500 });
    const { id: turnId } = await start(`mcp__a__slow ${input}`);
    await vi.waitFor(() => readFile(started), 10_000);
    expect(await call('turn/interrupt', { threadId, turnId })).toEqual({ interrupted: true });
    const [pid] = await fake.started('a');
    expect(alive(pid!)).toBe(false);
    expect(await send('mcp__a__pid')).not.toBe('');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

const threadOf = async (threadId: string) => ({
  thread: await call<ThreadSnapshot>('thread/read', { threadId }),
});
