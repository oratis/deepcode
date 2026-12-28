import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolRegistry } from '../tools/registry.js';
import type { ToolHandler } from '../types.js';
import type { McpClientHandle } from './client.js';
import {
  McpConnections,
  McpTools,
  selectMcpServers,
  type McpConnectionsOptions,
  type McpInUse,
} from './connections.js';
import { alive, fakeServers, type FakeServers } from './fake-server.test-util.js';

vi.setConfig({ testTimeout: 30_000 });

let folder: string;
let fake: FakeServers;
let mcp: McpConnections;
const onChange = vi.fn();
beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'dc-mcp-')));
  fake = await fakeServers(folder);
  onChange.mockClear();
  mcp = connections();
});
afterEach(async () => {
  await mcp.close();
  await rm(folder, { recursive: true, force: true });
});

const connections = (options: Partial<McpConnectionsOptions> = {}): McpConnections =>
  new McpConnections({ cwd: folder, onChange, ...options });
const states = () => mcp.list().map(({ name, state }) => `${name} ${state}`);

async function call(
  { handles }: Pick<McpInUse, 'handles'>,
  tool: string,
  input: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const found = handles.flatMap(({ tools }) => tools).find(({ name }) => name === `mcp__${tool}`);
  return found!.execute(input, { cwd: folder, signal });
}

describe('servers of a session', () => {
  it('stay connected from one turn to the next', async () => {
    const servers = { a: fake.server('a') };
    const first = await mcp.use(servers);
    const { content: pid } = await call(first, 'a__pid');
    first.release();
    const second = await mcp.use(servers);
    expect((await call(second, 'a__pid')).content).toBe(pid);
    expect((await call(second, 'a__cwd')).content).toBe(folder);
    expect(mcp.list()).toEqual([{ name: 'a', transport: 'stdio', state: 'connected', tools: 6 }]);
    expect(alive(Number(pid))).toBe(true);
    await mcp.close();
    expect(alive(Number(pid))).toBe(false);
  });

  it('end with everything they started, also if they refuse to', async () => {
    await mcp.use({ a: fake.server('a', 'helper stubborn') });
    const pids = await fake.started('a');
    expect(pids.map(alive)).toEqual([true, true]);
    await mcp.close();
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it('connect at the same time, and one that is silent keeps nobody waiting', async () => {
    const servers = { silent: fake.server('silent', 'silent'), a: fake.server('a') };
    const inUse = await mcp.use(servers, { waitMs: 3_000 });
    expect(inUse.handles.map(({ serverName }) => serverName)).toEqual(['a']);
    expect(inUse.errors).toEqual([
      { serverName: 'silent', error: expect.stringContaining('still connecting') },
    ]);
    expect(states()).toEqual(['silent connecting', 'a connected']);
    const [pid] = await fake.started('silent');
    await mcp.close();
    expect(alive(pid!)).toBe(false);
  });

  it('that did not answer in time are left alone, until the user asks', async () => {
    mcp = connections({ connectMs: 1_500 });
    const servers = { a: fake.server('a', 'silent') };
    expect((await mcp.use(servers)).errors[0]!.error).toContain('did not answer within');
    // Said once.
    expect((await mcp.use(servers)).errors).toEqual([]);
    expect(await fake.started('a')).toHaveLength(1);
    await mcp.reconnect('a', servers.a);
    await vi.waitFor(async () => expect(await fake.started('a')).toHaveLength(2), 5_000);
  });

  it('that fail say why, and are tried again in the next turn', async () => {
    const servers = { a: fake.server('a', 'fails') };
    expect((await mcp.use(servers)).errors).toEqual([
      { serverName: 'a', error: 'the server ended with exit code 3' },
    ]);
    // Nobody has to be told the same with every message.
    expect((await mcp.use(servers)).errors).toEqual([]);
    expect(await fake.started('a')).toHaveLength(2);
    expect(mcp.list()[0]).toMatchObject({
      ...{ state: 'failed', tools: 0, output: 'API key is missing' },
    });
    const [missing] = (await mcp.use({ b: { command: 'no-such-program' } })).errors;
    expect(missing!.error).toBe('the server ended with exit code 127');
  });

  it('are closed when they are no longer configured, and replaced when changed', async () => {
    await mcp.use({ a: fake.server('a'), b: fake.server('b') });
    const [[a], [b]] = await Promise.all([fake.started('a'), fake.started('b')]);
    await mcp.use({ b: { ...fake.server('b'), env: { NEW: '1' } } });
    expect([a, b].map((pid) => alive(pid!))).toEqual([false, false]);
    expect(states()).toEqual(['b connected']);
    expect(await fake.started('b')).toHaveLength(2);
  });

  it('are closed when no turn has used them for a while, not while one does', async () => {
    mcp = connections({ idleMs: 300 });
    const servers = { a: fake.server('a') };
    const inUse = await mcp.use(servers);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(states()).toEqual(['a connected']);
    inUse.release();
    await vi.waitFor(() => expect(states()).toEqual([]), 5_000);
    const again = await mcp.use(servers);
    expect((await call(again, 'a__pid')).isError).toBe(false);
  });

  it('stop connecting when the session is closed', async () => {
    const using = mcp.use({ a: fake.server('a', 'silent') });
    await vi.waitFor(async () => expect(await fake.started('a')).toHaveLength(1), 5_000);
    const [pid] = await fake.started('a');
    await mcp.close();
    expect((await using).handles).toEqual([]);
    expect(alive(pid!)).toBe(false);
    await expect(mcp.use({})).rejects.toThrow('were closed');
  });

  it('are not connected again by what was under way when the session was closed', async () => {
    const servers = { a: fake.server('a') };
    const inUse = await mcp.use(servers);
    const again = mcp.reconnect('a', servers.a);
    const late = call(inUse, 'a__pid');
    await mcp.close();
    await again;
    expect((await late).isError).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await fake.started('a')).filter(alive)).toEqual([]);
  });

  it('do not hold a turn that is stopped while it waits for them', async () => {
    const stop = new AbortController();
    const using = mcp.use({ a: fake.server('a', 'silent') }, { signal: stop.signal });
    stop.abort(new Error('stopped'));
    await expect(using).rejects.toThrow('stopped');
  });
});

describe('a call', () => {
  it('during which the server dies is not repeated, and the next one connects again', async () => {
    const inUse = await mcp.use({ a: fake.server('a') });
    const died = await call(inUse, 'a__crash');
    expect(died.isError).toBe(true);
    expect(died.content).toContain('The call may have taken effect');
    expect(died.content).toContain('ended with exit code 7');
    expect(await fake.started('a')).toHaveLength(1);
    expect((await call(inUse, 'a__pid')).isError).toBe(false);
    expect(await fake.started('a')).toHaveLength(2);
    expect(states()).toEqual(['a connected']);
  });

  it('that is stopped changes nothing any more', async () => {
    const inUse = await mcp.use({ a: fake.server('a', 'stubborn') });
    const [started, file] = [join(folder, 'started'), join(folder, 'late')];
    const stop = new AbortController();
    const running = call(inUse, 'a__slow', { started, file, ms: 2_500 }, stop.signal);
    await vi.waitFor(() => access(started), 5_000);
    const before = Date.now();
    stop.abort();
    expect((await running).isError).toBe(true);
    expect(Date.now() - before).toBeLessThan(1_900);
    const [pid] = await fake.started('a');
    expect(alive(pid!)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    // Known, so nobody has to be told.
    expect((await mcp.use({ a: fake.server('a', 'stubborn') })).errors).toEqual([]);
  });

  it('keeps the user from connecting again meanwhile', async () => {
    const servers = { a: fake.server('a') };
    const inUse = await mcp.use(servers);
    const [started, file] = [join(folder, 'started'), join(folder, 'late')];
    const running = call(inUse, 'a__slow', { started, file, ms: 500 });
    await vi.waitFor(() => access(started), 5_000);
    await expect(mcp.reconnect('a', servers.a)).rejects.toThrow('working for a turn');
    expect((await running).content).toBe('done');
  });

  it('works in the same turn after the user connected again', async () => {
    const servers = { a: fake.server('a') };
    const inUse = await mcp.use(servers);
    const { content: before } = await call(inUse, 'a__pid');
    await mcp.reconnect('a', servers.a);
    const { content: after, isError } = await call(inUse, 'a__pid');
    expect(isError).toBe(false);
    expect(after).not.toBe(before);
    expect([before, after].map((pid) => alive(Number(pid)))).toEqual([false, true]);
  });

  it('of a server that was removed says so', async () => {
    const inUse = await mcp.use({ a: fake.server('a') });
    await mcp.use({});
    expect((await call(inUse, 'a__pid')).content).toContain('was removed or changed');
  });
});

describe('tools', () => {
  it('that a server adds are there in the next turn', async () => {
    const servers = { a: fake.server('a') };
    const first = await mcp.use(servers);
    onChange.mockClear();
    await call(first, 'a__add');
    await vi.waitFor(() => expect(mcp.list()[0]!.tools).toBe(7), 5_000);
    expect(onChange).toHaveBeenCalled();
    const [handle] = (await mcp.use(servers)).handles;
    expect(handle!.tools.map(({ name }) => name)).toContain('mcp__a__added');
  });

  it('that a server lists twice are there once', async () => {
    const [handle] = (await mcp.use({ a: fake.server('a', 'twice') })).handles;
    expect(handle!.tools.filter(({ name }) => name === 'mcp__a__twice')).toHaveLength(1);
  });

  const tool = (name: string): ToolHandler => ({
    ...{ name, definition: { name, description: `does ${name}`, inputSchema: {} } },
    execute: async () => ({ content: name }),
  });
  const handle = (serverName: string, ...names: string[]): McpClientHandle =>
    ({ serverName, tools: names.map(tool) }) as unknown as McpClientHandle;

  it('in a registry follow the servers', async () => {
    const registry = new ToolRegistry([tool('Read')]);
    const names = () => registry.list().map(({ name }) => name);
    const tools = new McpTools(registry, (server) => server === 'later');
    const first = tools.sync([
      handle('a', 'mcp__a__b__c'),
      handle('a__b', 'mcp__a__b__c', 'mcp__a__b__d'),
      handle('later', 'mcp__later__x', 'mcp__later__y'),
    ]);
    expect(first).toEqual({
      deferred: ['mcp__later__x', 'mcp__later__y'],
      taken: ['mcp__a__b__c'],
    });
    expect(names()).toEqual(['Read', 'mcp__a__b__c', 'mcp__a__b__d', 'ToolSearch']);
    await registry.get('ToolSearch')!.execute({ query: 'select:mcp__later__x' }, { cwd: folder });

    // `a` is gone, and what was found stays found.
    expect(tools.sync([handle('later', 'mcp__later__x', 'mcp__later__y')])).toEqual({
      ...{ deferred: ['mcp__later__y'], taken: [] },
    });
    expect(names()).toEqual(['Read', 'mcp__later__x', 'ToolSearch']);
    tools.sync([]);
    expect(names()).toEqual(['Read']);
  });
});

describe('the servers of settings and plugins', () => {
  const [own, plugin] = [{ command: 'own' }, { command: 'plugin' }];

  it('settings win over a plugin with the same name', () => {
    const settings = { mcpServers: { a: own } };
    expect(selectMcpServers(settings, { a: plugin, b: plugin })).toEqual({
      ...{ use: { a: own, b: plugin }, off: [], plugins: ['b'] },
    });
  });

  it('can be switched off, or on one by one', () => {
    const mcpServers = { a: own, b: own };
    expect(selectMcpServers({ mcpServers, disabledMcpjsonServers: ['a'] })).toMatchObject({
      ...{ use: { b: own }, off: ['a'] },
    });
    expect(selectMcpServers({ mcpServers, enabledMcpjsonServers: ['a'] })).toMatchObject({
      ...{ use: { a: own }, off: ['b'] },
    });
  });
});
