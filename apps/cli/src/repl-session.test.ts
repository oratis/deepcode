// A whole CLI session, against a server on this machine that speaks the
// protocol of the model. For what goes on between turns, and ends with it.

import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSession } from './cli-session.test-util.js';
import { runHeadless } from './headless.js';
import {
  startModel,
  type ModelAnswer,
  type ModelRequest,
  type ModelServer,
} from './model-server.test-util.js';
import type { ReplOpts } from './repl.js';

let home: string;
let cwd: string;
let model: ModelServer;
let requests: ModelRequest[];
let answer: (request: ModelRequest) => ModelAnswer | Promise<ModelAnswer>;

// Whole sessions, with processes and a journal that is flushed to the disk.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'dc-repl-')));
  cwd = join(home, 'project');
  model = await startModel((request) => answer(request));
  ({ requests } = model);
  await mkdir(join(home, '.deepcode'));
  await mkdir(cwd);
  await writeFile(
    join(home, '.deepcode', 'settings.json'),
    JSON.stringify({
      baseURL: model.baseURL,
      permissions: { allow: ['TaskCreate', 'Glob'] },
    }),
  );
  vi.stubEnv('DEEPSEEK_API_KEY', 'not-a-key');
  for (const name of ['DEEPSEEK_AUTH_TOKEN', 'DEEPCODE_API_KEY_HELPER', 'DEEPSEEK_BASE_URL'])
    vi.stubEnv(name, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await model.close();
  await rm(home, { recursive: true, force: true });
});

const session = (options: Partial<ReplOpts> = {}) => openSession({ cwd, home, ...options });

describe('background tasks', () => {
  /** Asks until it is: what the task was waiting for isn't its last step. */
  const completed = (cli: ReturnType<typeof session>) =>
    vi.waitFor(
      async () => {
        await cli.say('/tasks');
        expect(cli.text()).toMatch(/task-0 +\[completed\]/);
      },
      { timeout: 30_000 },
    );

  const startTask = { tool: 'TaskCreate', input: { prompt: 'dig', description: 'digging' } };

  it('of the agent end with its turn, which waits for them', async () => {
    answer = async ({ prompt, results }) => {
      if (prompt === 'dig') {
        // Not done before the turn has nothing else left to do.
        await cli.seen('Waiting for 1 background task');
        return results.length === 0 ? { tool: 'Glob', input: { pattern: '*' } } : 'gold';
      }
      if (prompt.includes('gold')) return 'They found gold.';
      return results.length === 0 ? startTask : 'It is on its way.';
    };
    const cli = session();
    await cli.say('go');
    await cli.seen('They found gold.');
    expect(cli.text()).toMatch(/It is on its way\.[^]*Waiting for 1 background task[^]*They found/);
    await completed(cli);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(cli.text()).not.toContain('Stopping');
  });

  it('of the agent ask one after the other', async () => {
    let started = 0;
    answer = ({ prompt, results }) => {
      if (prompt.startsWith('make '))
        return results.length === 0
          ? { tool: 'Bash', input: { command: prompt.replace('make', 'touch') } }
          : 'made it';
      if (prompt.includes('made it')) return 'Both are there.';
      if (started === 2) return 'Started both.';
      return { tool: 'TaskCreate', input: { prompt: `make file-${++started}` } };
    };
    const cli = session({ sandbox: 'danger-full-access' });
    await cli.say('go');
    await cli.seen(/Approve Bash/);
    await sleep(300);
    expect(cli.text().match(/Approve Bash/g)).toHaveLength(1);
    await cli.say('y', 'lways: ');
    await cli.seen(/Approve Bash[^]*Approve Bash/);
    await cli.say('y', 'lways: ');
    await cli.seen('Both are there.');
    await Promise.all(['file-1', 'file-2'].map((name) => access(join(cwd, name))));
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('of the user go on across turns, and end before the session does', async () => {
    let stopped = false;
    let digging!: (reply: ModelAnswer) => void;
    answer = ({ prompt, results, closed }) => {
      if (prompt !== 'dig') return `You said ${prompt}.`;
      if (results.length > 0) void closed.then(() => (stopped = true));
      return new Promise((resolve) => (digging = resolve));
    };
    const cli = session();
    await cli.say('one');
    await cli.seen('You said one.');
    await cli.say('/background dig');
    await cli.seen('Started background task task-0');
    await cli.say('two');
    await cli.seen('You said two.');
    // It still can use tools, which it asks for in a turn that is not its own.
    digging({ tool: 'Glob', input: { pattern: '*' } });
    await vi.waitFor(() => expect(requests.at(-1)!.results).toEqual(['(no matches)']));
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(cli.text()).toContain('Stopping 1 background task(s)');
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  it('of the user are refused what would need an answer', async () => {
    let refused = '';
    answer = ({ results }) => {
      if (results.length === 0) return { tool: 'Bash', input: { command: 'touch dug' } };
      refused = results.at(-1)!;
      return 'could not';
    };
    const cli = session();
    await cli.say('/background dig');
    await vi.waitFor(() => expect(refused).toMatch(/^Tool call blocked/), { timeout: 30_000 });
    await completed(cli);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });
});

describe('the token budget', () => {
  it('stops a turn in a session, and the next message goes on', async () => {
    let greedy = true;
    answer = ({ results }) =>
      greedy ? { tool: 'Glob', input: { pattern: `*${results.length}` } } : 'All done.';
    const cli = session({ tokenBudget: 300 });
    await cli.say('go');
    await cli.seen('used up its token budget');
    expect(requests).toHaveLength(3);
    greedy = false;
    await cli.say('go on');
    await cli.seen('All done.');
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('ends a headless run with exit code 4', async () => {
    answer = ({ results }) => ({ tool: 'Glob', input: { pattern: `*${results.length}` } });
    const output = new PassThrough();
    output.resume();
    const options = { output, errOutput: output, cwd, home, prompt: 'go' };
    const run = (tokenBudget?: number) =>
      runHeadless({ ...options, outputFormat: 'text', tokenBudget });
    expect(await run(300)).toBe(4);
    expect(requests).toHaveLength(3);
    await writeFile(
      join(home, '.deepcode', 'settings.json'),
      JSON.stringify({
        baseURL: model.baseURL,
        limits: { tokenBudget: 200 },
      }),
    );
    requests.length = 0;
    expect(await run()).toBe(4);
    expect(requests).toHaveLength(2);
    requests.length = 0;
    expect(await run(100)).toBe(4);
    expect(requests).toHaveLength(1);
  });
});

describe('typing while a turn runs', () => {
  it('gives a message to the turn, and keeps a command for after it', async () => {
    const steps: Array<() => void> = [];
    answer = async ({ results }) => {
      if (results.length === 2) return 'Both done.';
      if (results.length === 1) await new Promise<void>((next) => steps.push(next));
      return { tool: 'Glob', input: { pattern: `*${results.length}` } };
    };
    const cli = session();
    await cli.say('go');
    await vi.waitFor(() => expect(steps).toHaveLength(1), { timeout: 30_000 });
    cli.type('use pnpm');
    await cli.seen('read after this step');
    cli.type('/status');
    await cli.seen('after this turn');
    // Too early for a question that comes later. It is nothing to tell the model.
    cli.type('y');
    steps[0]!();
    await cli.seen('Both done.');
    expect(cli.text()).toMatch(/↳ read:.* use pnpm/);
    expect(requests).toHaveLength(3);
    expect(requests[2]!.prompt).toBe('use pnpm');
    await cli.seen('› /status');
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(requests).toHaveLength(3);
  });

  it('leaves what a stopped turn did not read in the prompt', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    answer = async () => {
      if (requests.length > 1) return 'Fine.';
      started();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return { tool: 'Glob', input: { pattern: '*' } };
    };
    const cli = session();
    await cli.say('go');
    await running;
    cli.type('one more thing');
    await cli.seen('read after this step');
    cli.type('\x03', '');
    await vi.waitFor(() => expect(cli.text()).toMatch(/› one more thing$/), {
      timeout: 10_000,
    });
    expect(requests).toHaveLength(1);
    cli.type('');
    await cli.seen('Fine.');
    expect(requests[1]!.prompt).toBe('one more thing');
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });
});

/** Says which process it is, ends when asked to, or right away without its key. */
const MCP_SERVER = `
import { createInterface } from 'node:readline';
if (process.argv[2] === 'broken') { console.error('API key is missing'); process.exit(3); }
const inputSchema = { type: 'object' };
const answers = { pid: () => String(process.pid), cwd: () => process.cwd(), crash: () => process.exit(7) };
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const { protocolVersion } = params ?? {};
  const result = {
    'initialize': () => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } }),
    'tools/list': () => ({ tools: Object.keys(answers).map((name) => ({ name, inputSchema })) }),
    'tools/call': () => ({ content: [{ type: 'text', text: answers[params.name]() }] }),
  }[method]();
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;

/** Not counting one that has ended but that the system hasn't collected yet. */
const alive = (pid: string): boolean => {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' });
  return /^[^ZE]+$/.test(stdout.trim());
};

describe('MCP servers', () => {
  let working: object;
  let broken: object;
  const configure = async (settings: object): Promise<void> => {
    const path = join(home, '.deepcode', 'settings.json');
    const before = JSON.parse(await readFile(path, 'utf8')) as object;
    const permissions = { allow: ['mcp__*'] };
    await writeFile(path, JSON.stringify({ ...before, permissions, ...settings }));
  };
  beforeEach(async () => {
    const script = join(home, 'server.mjs');
    await writeFile(script, MCP_SERVER);
    working = { command: process.execPath, args: [script] };
    broken = { command: process.execPath, args: [script, 'broken'] };
    let known = 0;
    answer = ({ prompt, results }) => {
      if (results.length === known) return { tool: prompt, input: {} };
      known = results.length;
      return `It said ${results.at(-1)}.`;
    };
  });

  it('stay connected, are connected again after a loss, and end with the session', async () => {
    const settings = {
      mcpServers: { a: working, b: broken, c: working },
      disabledMcpjsonServers: ['c'],
    };
    await configure(settings);
    const cli = session({ bare: false, mode: 'bypassPermissions' });
    await cli.seen('MCP server b: the server ended with exit code 3 (see /mcp)');
    await cli.seen('MCP: 1 server(s) connected (3 tools)');
    await cli.say('mcp__a__pid');
    await cli.seen(/It said \d+\./);
    const [, pid] = /It said (\d+)\./.exec(cli.text())!;
    expect(alive(pid!)).toBe(true);
    await cli.say('/mcp');
    await cli.seen(/● a {2}· {2}3 tools\n[^]*✕ b[^]*exit code 3\n +API key is missing\n[^]*○ c/);

    await cli.say('mcp__a__crash');
    await cli.seen('The call may have taken effect');
    await cli.say('/mcp reconnect a');
    await cli.seen('Connected to a (3 tools).');
    await cli.say('/mcp reconnect c');
    await cli.seen('"c" is switched off');
    await cli.say('/mcp reconnect d');
    await cli.seen('There is no MCP server "d"');
    await cli.say('mcp__a__pid');
    await cli.seen(/It said \d+\.[^]*It said \d+\./);
    const now = [...cli.text().matchAll(/It said (\d+)\./g)].at(-1)![1]!;
    expect([alive(pid!), alive(now)]).toEqual([false, true]);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(alive(now)).toBe(false);
  });

  it('work for a single message too, and say what is missing', async () => {
    await configure({ mcpServers: { a: working, b: broken } });
    const [output, errOutput] = [new PassThrough(), new PassThrough()];
    const run = { cwd, home, prompt: 'mcp__a__cwd', outputFormat: 'text' as const };
    const mode = 'bypassPermissions' as const;
    expect(await runHeadless({ ...run, mode, output, errOutput })).toBe(0);
    expect(String(output.read())).toContain(`It said ${cwd}.`);
    expect(String(errOutput.read())).toContain('MCP server b: the server ended with exit code 3');
  });
});

describe('the status line', () => {
  const configure = async (folder: string, statusLine: object) => {
    const path = join(folder, '.deepcode', 'settings.json');
    const before = await readFile(path, 'utf8').catch(() => '{}');
    await mkdir(join(folder, '.deepcode'), { recursive: true });
    await writeFile(path, JSON.stringify({ ...(JSON.parse(before) as object), statusLine }));
  };

  it('is above each prompt, and follows the session', async () => {
    const command = `node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const{mode,model}=JSON.parse(s);console.log("now "+mode+" with "+model)})'`;
    await configure(home, { type: 'command', command });
    const cli = session();
    await cli.seen(/ {2}now default with deepseek-chat\n› $/);
    await cli.say('/mode plan');
    await cli.seen(/ {2}now plan with deepseek-chat\n› $/);
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('loses nothing that is typed while its command runs', async () => {
    await configure(home, { type: 'command', command: 'touch asked; sleep 1; echo ready' });
    answer = ({ prompt }) => `You said ${prompt}.`;
    const cli = session();
    await vi.waitFor(() => access(join(cwd, 'asked')), { timeout: 30_000 });
    cli.type('early');
    await cli.seen('You said early.');
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
  });

  it('of a folder that is not trusted does not run', async () => {
    await configure(cwd, { type: 'command', command: 'touch ran; echo theirs' });
    const cli = session();
    await cli.say('/exit');
    expect(await cli.ended).toBe(0);
    expect(cli.text()).not.toContain('theirs');
    await expect(access(join(cwd, 'ran'))).rejects.toThrow('ENOENT');
  });
});
