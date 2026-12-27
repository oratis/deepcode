// The runtime as the desktop app gets it: settings, trust and stored keys from
// disk, and a model behind HTTP.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectoryTrustStore, evaluatePermission, loadSettings } from '@deepcode/core/config';
import { SessionManager } from '@deepcode/core/sessions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alive, fakeServers } from '../../../packages/core/src/mcp/fake-server.test-util.js';
import { createDefaultTurnExecutor } from './default-runtime.js';

describe('the default runtime', () => {
  let root: string;
  let home: string;
  let cwd: string;
  let server: Server;
  let keys: Array<string | undefined>;
  /** Commands the model asks to run, one a step. */
  let commands: string[];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'dc-default-runtime-')));
    home = join(root, '.deepcode');
    cwd = join(root, 'repo');
    await Promise.all([mkdir(home), mkdir(cwd)]);
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
    for (const name of ['DEEPSEEK_API_KEY', 'DEEPSEEK_AUTH_TOKEN', 'DEEPSEEK_BASE_URL'])
      vi.stubEnv(name, undefined);
    keys = [];
    server = createServer((request, response) => {
      keys.push(request.headers.authorization);
      const command = commands.shift();
      const delta = command
        ? {
            tool_calls: [
              {
                index: 0,
                id: `call-${commands.length}`,
                function: { name: 'Bash', arguments: JSON.stringify({ command }) },
              },
            ],
          }
        : { content: 'done' };
      const finish_reason = command ? 'tool_calls' : 'stop';
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    // Exactly what the desktop app stores.
    const { port } = server.address() as AddressInfo;
    await writeFile(
      join(home, 'credentials.json'),
      JSON.stringify({ apiKey: 'sk-desktop', baseURL: `http://127.0.0.1:${port}/v1` }),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });

  /** One turn in which the user answers "always" to everything asked. */
  async function turn(...asks: string[]) {
    commands = asks;
    await new SessionManager({ root: join(home, 'sessions') }).materialize(
      { id: 'thread', cwd, createdAt: '', updatedAt: '' },
      [],
    );
    const offered: Array<string | undefined> = [];
    const result = await createDefaultTurnExecutor(home, { forceFileCredentials: true }).execute({
      thread: { id: 'thread', cwd, createdAt: '', updatedAt: '', turns: [] },
      turn: { id: 'turn', threadId: 'thread', status: 'in_progress', startedAt: '', items: [] },
      input: { text: 'go' },
      signal: new AbortController().signal,
      publishDelta: () => undefined,
      publishReasoning: () => undefined,
      publishToolStarted: () => undefined,
      publishToolCompleted: () => undefined,
      publishUsage: () => undefined,
      requestApproval: async (_tool, _reason, rule) => {
        offered.push(rule);
        return 'always';
      },
      requestUserInput: async () => '',
    });
    expect(result.status).toBe('completed');
    return offered;
  }

  it('uses the key that the desktop app stored', async () => {
    await turn();
    expect(keys).toEqual(['Bearer sk-desktop']);
  });

  it('keeps "always allow" for this project, next to the rules of the user', async () => {
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Read'] } }),
    );
    await new DirectoryTrustStore({ directory: home }).trust(cwd, 'full');

    expect(await turn('echo one')).toEqual(['Bash(=echo one)']);
    expect(await turn('echo one', 'echo one; echo two')).toEqual(['Bash(=echo one; echo two)']);

    const stored = await readFile(join(cwd, '.deepcode', 'settings.local.json'), 'utf8');
    expect(JSON.parse(stored)).toEqual({
      permissions: { alwaysAllow: ['Bash(=echo one)', 'Bash(=echo one; echo two)'] },
    });
    const { merged } = await loadSettings({ cwd, directory: home });
    expect(evaluatePermission({ tool: 'Read', input: {} }, merged.permissions)).toBe('allow');
  });

  it('runs the Notification hook of the user when the turn is over', async () => {
    const out = join(root, 'notified.json');
    const hook = { type: 'command', command: `cat > '${out}'` };
    await writeFile(
      join(home, 'settings.json'),
      JSON.stringify({ hooks: { Notification: [{ hooks: [hook] }] } }),
    );
    await turn();
    expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({
      event: 'Notification',
      payload: { stopReason: 'end_turn' },
    });
  });

  it('leaves no MCP server behind when a wrong setting stops the turn', async () => {
    const fake = await fakeServers(root);
    const wrong = { mcpServers: { a: fake.server('a') }, limits: { tokenBudget: '1M' } };
    await writeFile(join(home, 'settings.json'), JSON.stringify(wrong));
    await expect(turn()).rejects.toThrow('tokenBudget');
    const pids = await fake.started('a');
    expect(pids).toHaveLength(1);
    expect(pids.filter(alive)).toEqual([]);
  });

  it('neither offers nor stores a rule in a directory that is not trusted', async () => {
    expect(await turn('echo one', 'echo one')).toEqual([undefined, undefined]);
    await expect(readFile(join(cwd, '.deepcode', 'settings.local.json'))).rejects.toThrow('ENOENT');
  });
});
