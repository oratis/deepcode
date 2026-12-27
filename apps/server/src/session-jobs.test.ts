// What a session has running, from the turn that starts it to whatever ends it.

import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RuntimeHost,
  SessionManager,
  ToolRegistry,
  withoutReminders,
  WorkspaceManager,
  type Provider,
} from '@deepcode/core';
import type {
  InitializeResult,
  ProtocolEvent,
  ProtocolMethod,
  Job,
  JobsListResult,
  JobsOutputResult,
  ThreadSnapshot,
  TurnSnapshot,
  WorkspaceRecord,
} from '@deepcode/protocol';

import { RewindRequests } from './rewind-requests.js';
import { RuntimeHostExecutor } from './runtime-executor.js';
import { AppServer, type AppServerOptions } from './server.js';
import { SessionJobs } from './session-jobs.js';
import { CanonicalThreadStore } from './store.js';
import { WorkspaceRequests } from './workspace-requests.js';

vi.setConfig({ testTimeout: 30_000 });

let root: string;
let folder: string;
beforeEach(async () => {
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-server-shells-')));
  folder = join(root, 'project');
  await mkdir(folder);
});
let stop: () => Promise<void>;
afterEach(async () => {
  await stop();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
let answers = '';
/**
 * The message is `open`, the id of a shell and what to run in it, `bg` and a
 * command, or `agent` and what the sub-agent runs.
 */
const provider: Provider = {
  name: 'scripted',
  async runTurn({ messages }) {
    const [block] = messages.at(-1)!.content;
    if (block?.type === 'tool_result') answers = JSON.stringify(block.content);
    if (block?.type !== 'text')
      return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
    const said = withoutReminders(block.text);
    const [, what, command] = /^(shell-\d+|bg|agent) (.*)$/s.exec(said) ?? [];
    const call = (name: string, input: Record<string, unknown>) => ({
      content: [{ type: 'tool_use' as const, id: 'call', name, input }],
      ...{ stopReason: 'tool_use' as const, usage },
    });
    if (what === 'bg') return call('Bash', { command, run_in_background: true });
    if (what === 'agent')
      return call('Task', { description: 'A look', prompt: `shell-9 ${command}` });
    const shell_id = what;
    // A sub-agent has no shell of its own.
    if (shell_id === 'shell-9') return call('Bash', { command });
    return {
      content: [
        shell_id
          ? { type: 'tool_use', id: 'call', name: 'ShellRun', input: { shell_id, command } }
          : { type: 'tool_use', id: 'call', name: 'ShellOpen', input: {} },
      ],
      stopReason: 'tool_use',
      usage,
    };
  },
};

function serve(options: Partial<AppServerOptions> = {}) {
  const events: ProtocolEvent[] = [];
  const sessions = join(root, 'sessions');
  const store = new CanonicalThreadStore(join(root, 'threads-v1'), sessions);
  const jobs = new SessionJobs((threadId) => events.push({ type: 'jobs.changed', threadId }));
  const server = new AppServer({
    ...{ store, jobs },
    rewind: new RewindRequests(store, new SessionManager({ root: sessions })),
    executor: new RuntimeHostExecutor({
      createHost: (cwd) =>
        new RuntimeHost({
          ...{ provider, cwd, tools: new ToolRegistry(), mode: 'bypassPermissions' as const },
          ...{ disableLedger: true, sandboxDefaultMode: 'danger-full-access' as const },
        }),
      model: 'fake',
      work: 'jobs' in options ? undefined : (threadId) => jobs.of(threadId),
    }),
    ...options,
  });
  stop = () => server.shutdown();
  let id = 0;
  const call = async <T>(method: ProtocolMethod, params: Record<string, unknown> = {}) => {
    const { result, error } = await server.handle({ id: ++id, method, params });
    if (error) throw new Error(`${error.code}: ${error.message}`);
    return result as T;
  };
  const session = async (cwd = folder) => {
    const { id: threadId } = await call<ThreadSnapshot>('thread/start', { cwd });
    const start = (text: string) =>
      call<TurnSnapshot>('turn/start', { threadId, input: { text } }).then(({ id }) => id);
    return {
      threadId,
      start,
      send: async (text: string) => {
        const turnId = await start(text);
        await server.waitForIdle();
        return turnId;
      },
      open: async () => (await call<JobsListResult>('jobs/list', { threadId })).jobs,
    };
  };
  return { server, call, session, events };
}

/** Not counting one that has ended but that the system hasn't collected yet. */
const alive = (pid: number): boolean => {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return /^[^ZE]+$/.test(stdout.trim());
};
/** Something that runs on in the shell; resolves to its process id. */
async function job(send: (text: string) => Promise<unknown>, shell = 'shell-1', cwd = folder) {
  await send(`${shell} sleep 60 >/dev/null 2>&1 & echo $! > pid`);
  return Number(await readFile(join(cwd, 'pid'), 'utf8'));
}

describe('jobs/*', () => {
  it('keeps a shell between turns, shows it and closes it', async () => {
    const { call, session, events } = serve();
    expect((await call<InitializeResult>('initialize')).capabilities.jobs).toBe(true);
    const { threadId, send, open } = await session();
    expect(await open()).toEqual([]);
    await send('open');
    await send('shell-1 export KEPT=yes');
    const pid = await job(send);
    await send('shell-1 echo "kept: $KEPT"');
    expect(answers).toContain('kept: yes');
    expect(await open()).toMatchObject([
      { id: 'shell-1', kind: 'shell', cwd: folder, state: 'idle', title: 'echo "kept: $KEPT"' },
    ]);
    expect(events).toContainEqual({ type: 'jobs.changed', threadId });

    const other = await session();
    expect(await other.open()).toEqual([]);
    const theirs = { threadId: other.threadId, jobId: 'shell-1' };
    expect(await call('jobs/stop', theirs)).toEqual({ stopped: false });

    const mine = { threadId, jobId: 'shell-1' };
    expect(alive(pid)).toBe(true);
    expect(await call('jobs/stop', mine)).toEqual({ stopped: true });
    expect(alive(pid)).toBe(false);
    expect(await call('jobs/stop', mine)).toEqual({ stopped: false });
    await send('shell-1 echo again');
    expect(answers).toContain('the user closed it');
  });

  it('keeps a command running after its turn, and shows what it writes', async () => {
    const { call, session } = serve();
    const [{ threadId, send, open }, other] = [await session(), await session()];
    await send('bg echo $$ > pid; echo ready; echo on http://0.0.0.0:8080; sleep 60');
    const mine = { threadId, jobId: 'command-1' };
    const output = async () => (await call<JobsOutputResult>('jobs/output', mine)).output!.text;
    await vi.waitFor(async () => expect(await output()).toContain('\nready\n'), 5_000);
    const pid = Number(await readFile(join(folder, 'pid'), 'utf8'));
    const running: Job = {
      ...{ threadId, id: 'command-1', kind: 'command', state: 'running', cwd: folder },
      title: 'echo $$ > pid; echo ready; echo on http://0.0.0.0:8080; sleep 60',
      startedAt: expect.any(String) as string,
    };
    const url = 'http://localhost:8080/';
    await vi.waitFor(async () => expect(await open()).toEqual([{ ...running, url }]), 5_000);
    // Every session at once, for a client that wants to say what runs elsewhere.
    expect(await other.open()).toEqual([]);
    await other.send('bg exit 3');
    await vi.waitFor(async () =>
      expect((await other.open())[0]).toMatchObject({ state: 'failed', exitCode: 3 }),
    );
    const { jobs } = await call<JobsListResult>('jobs/list');
    expect(jobs.map((job) => job.threadId)).toEqual([threadId, other.threadId]);

    expect(alive(pid)).toBe(true);
    expect(await call('jobs/stop', mine)).toEqual({ stopped: true });
    expect(alive(pid)).toBe(false);
    expect(await open()).toEqual([
      { ...running, state: 'stopped', endedAt: expect.any(String) as string },
    ]);
    // It can still be read, and is gone with the session.
    expect(await output()).toContain('[stopped]');
    await call('thread/delete', { threadId });
    expect(await call('jobs/output', mine)).toEqual({});
  });

  it('shows a sub-agent, and stops it without the turn', async () => {
    const { server, call, session } = serve();
    const { threadId, start, open } = await session();
    await start('agent echo here; sleep 60');
    const { id } = await vi.waitFor(async () => {
      const [job] = await open();
      expect(job).toMatchObject({ kind: 'agent', state: 'running', title: 'A look' });
      return job!;
    }, 5_000);
    const mine = { threadId, jobId: id };
    await vi.waitFor(
      async () =>
        expect(await call('jobs/output', mine)).toEqual({
          output: { text: '\n▸ Bash echo here; sleep 60\n', cut: false },
        }),
      5_000,
    );
    expect((await open())[0]!.awaited).toBe(true);
    expect(await call('jobs/stop', mine)).toEqual({ stopped: true });
    await server.waitForIdle();
    expect(answers).toContain('did not finish: it was stopped');
    const { turns } = await call<ThreadSnapshot>('thread/read', { threadId });
    expect(turns.map(({ status }) => status)).toEqual(['completed']);
    expect(await open()).toMatchObject([{ id, state: 'stopped' }]);
  });

  it('closes the ones a stopped turn used, and leaves the session usable', async () => {
    const { call, session } = serve();
    const { threadId, start, send, open } = await session();
    await send('open');
    await send('open');
    const kept = await job(send, 'shell-1');
    const turnId = await start('shell-2 sleep 60 & echo $! > ended; sleep 60');
    await vi.waitFor(() => access(join(folder, 'ended')), { timeout: 5_000 });
    expect(await call('turn/interrupt', { threadId, turnId })).toEqual({ interrupted: true });
    expect(alive(Number(await readFile(join(folder, 'ended'), 'utf8')))).toBe(false);
    expect(alive(kept)).toBe(true);
    expect((await open()).map(({ id }) => id)).toEqual(['shell-1']);
    await send('shell-1 echo still here');
    expect(answers).toContain('still here');
  });

  it.each(['thread/archive', 'thread/delete'] as const)('closes them on %s', async (method) => {
    const { call, session } = serve();
    const { threadId, send, open } = await session();
    await send('open');
    const pid = await job(send);
    await call(method, { threadId });
    expect(alive(pid)).toBe(false);
    expect(await open()).toEqual([]);
  });

  it('closes them when the server ends', async () => {
    const { server, session } = serve();
    const { send } = await session();
    await send('open');
    const pid = await job(send);
    await server.shutdown();
    expect(alive(pid)).toBe(false);
  });

  it('closes what was used since the message the conversation goes back to', async () => {
    const { call, session } = serve();
    const { threadId, send, open } = await session();
    await send('open');
    const turnId = await send('open');
    const { turns } = await call<{ turns: string[] }>('rewind/plan', { threadId, turnId });
    await call('rewind/apply', { threadId, turnId, turns, files: [] });
    expect((await open()).map(({ id }) => id)).toEqual(['shell-1']);
  });

  it('closes the ones in a workspace before it is archived, if it can be', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
    git('init', '-q');
    await writeFile(join(folder, 'a.txt'), 'one');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    const { call, session } = serve({
      workspaces: new WorkspaceRequests(new WorkspaceManager(join(root, 'home'))),
    });
    const { id: workspaceId, path } = await call<WorkspaceRecord>('workspaces/create', {
      ...{ source: folder, name: 'one' },
    });
    const [inside, outside] = [await session(path), await session()];
    await outside.send('open');
    await inside.send('open');
    const pid = await job(inside.send, 'shell-1', path);
    await inside.send('bg sleep 60');
    // The file it wrote stands in the way, so nothing happens yet.
    await expect(call('workspaces/archive', { workspaceId })).rejects.toThrow(/invalid_state/);
    expect(alive(pid)).toBe(true);
    await rm(join(path, 'pid'));
    await call('workspaces/archive', { workspaceId });
    expect(alive(pid)).toBe(false);
    expect(await inside.open()).toMatchObject([{ id: 'command-1', state: 'stopped' }]);
    expect(await outside.open()).toHaveLength(1);
  });

  it('is not there for a host that does not show them: they end with the turn', async () => {
    const { call, session, events } = serve({ jobs: undefined });
    expect((await call<InitializeResult>('initialize')).capabilities).not.toHaveProperty('jobs');
    const { send, open } = await session();
    await send('open');
    await send('shell-1 echo hi');
    expect(answers).toContain('no open shell shell-1');
    await expect(open()).rejects.toThrow(/invalid_request: .*not available/);
    expect(events).toEqual([]);
  });
});
