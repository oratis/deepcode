import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolExecutionBinding, ToolExecutionService } from '../../runtime/tool-execution.js';
import { BUILTIN_TOOLS, ToolRegistry } from '../../tools/registry.js';
import type { ToolResult } from '../../types.js';
import { createPluginCapabilityBridge } from '../capability-bridge.js';
import type { InstalledPlugin, PluginManifest } from '../manifest.js';
import { PluginProgram, pluginToolName } from './program.js';

vi.setConfig({ testTimeout: 30_000 });

let root: string;
let cwd: string;
let ends: Array<() => Promise<unknown>>;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-program-')));
  cwd = join(root, 'project');
  await mkdir(cwd);
  ends = [];
});
afterEach(async () => {
  await Promise.allSettled(ends.map((end) => end()));
  await rm(root, { recursive: true, force: true });
});

/** A plugin whose `index.js` is `tools`, an object literal. */
async function plugin(
  tools: string,
  names: string[],
  permissions?: PluginManifest['permissions'],
): Promise<InstalledPlugin> {
  const path = join(root, 'plugin');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'package.json'), '{"type":"module"}');
  await writeFile(join(path, 'index.js'), `export default { tools: ${tools} };`);
  const contributes = { tools: names.map((name) => ({ name, description: name })) };
  const manifest = { name: 'demo', version: '1.0.0', permissions, contributes };
  return { manifest, path, sourceHash: '', enabled: true };
}

const asks = {
  fs_read: vi.fn(async (path: string) => `text of ${path}`),
  fs_write: vi.fn(async () => undefined),
  bash: vi.fn(async () => ({ stdout: 'out', stderr: '', exitCode: 0 })),
  fetch: vi.fn(async (url: string) => `page ${url}`),
};

/** Calls its tools directly, without the rules of a session. */
async function start(tools: string, names: string[], permissions?: PluginManifest['permissions']) {
  vi.clearAllMocks();
  const program = new PluginProgram({
    plugin: await plugin(tools, names, permissions),
    host: asks,
  });
  ends.push(() => program.stop());
  const handlers = new Map(program.tools().map((tool) => [tool.name, tool]));
  const call = (
    name: string,
    input: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<ToolResult> =>
    handlers.get(pluginToolName('demo', name))!.execute(input, { cwd, signal });
  return { program, call };
}

/** Whether a program of a plugin runs. In a Linux sandbox it does not know its own process id. */
const running = (): boolean =>
  spawnSync('pgrep', ['-f', join(root, 'plugin', 'index.js')]).status === 0;

describe('the tools of a plugin', () => {
  it('get their input and what they ask for, and answer with text', async () => {
    const { program, call } = await start(
      `{
        async all({ who }, { cwd, read, write, run, fetch }) {
          console.log('{"id":"call-1","result":{"content":"printed"}}');
          await write('b', who);
          return [who, cwd, await read('a'), (await run('ls')).stdout, await fetch('https://x.example/')].join('|');
        },
        failed: () => ({ content: 'no luck', isError: true }),
        shown: () => ({ content: 'text', card: { title: 'Card', rows: [{ label: 'a', value: 1 }] } }),
      }`,
      ['all', 'failed', 'shown'],
    );
    expect(program.tools()[0]).toMatchObject({
      name: 'plugin__demo__all',
      definition: {
        name: 'plugin__demo__all',
        description: 'all',
        inputSchema: { type: 'object' },
      },
    });
    expect(await call('all', { who: 'Ada' })).toEqual({
      content: `Ada|${cwd}|text of a|out|page https://x.example/`,
      isError: false,
    });
    expect(asks.fs_write).toHaveBeenCalledWith('b', 'Ada', expect.any(AbortSignal));
    expect(await call('failed')).toEqual({ content: 'no luck', isError: true });
    expect(await call('shown')).toEqual({
      content: 'text',
      isError: false,
      data: { card: { title: 'Card', rows: [{ label: 'a', value: '1' }] } },
    });
  });

  it('run in one program, side by side', async () => {
    const { call } = await start(
      `(() => {
        let seen = 0, open;
        const both = new Promise((resolve) => (open = resolve));
        return { async meet() { if (++seen === 2) open(); await both; return String(process.pid); } };
      })()`,
      ['meet'],
    );
    const [one, two] = await Promise.all([call('meet'), call('meet')]);
    expect(one.content).toMatch(/^\d+$/);
    expect(two).toEqual(one);
  });

  it('get only what plugin.json lists, and only while they run', async () => {
    const { call } = await start(
      `(() => {
        let late;
        return {
          async refused(_, { write }) { await write('a', 'b'); },
          leaves: (_, { read }) => ((late = read), 'left'),
          later: () => late('a'),
        };
      })()`,
      ['refused', 'leaves', 'later'],
      ['read'],
    );
    await expect(call('refused')).rejects.toThrow(
      'plugin.json does not list the permission "write"',
    );
    await call('leaves');
    await expect(call('later')).rejects.toThrow('Only a tool that is running');
    expect(asks.fs_write).not.toHaveBeenCalled();
    expect(asks.fs_read).not.toHaveBeenCalled();
  });

  it('take nothing with them when they end', async () => {
    let stopped = false;
    const { call } = await start(`{ hasty: (_, { run }) => (void run('slow'), 'done') }`, [
      'hasty',
    ]);
    asks.bash.mockImplementationOnce(async (...args: unknown[]) => {
      const signal = args[1] as AbortSignal;
      if (!signal.aborted)
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      stopped = true;
      throw new Error('stopped');
    });
    expect((await call('hasty')).content).toBe('done');
    expect(asks.bash).toHaveBeenCalledOnce();
    expect(stopped).toBe(true);
  });

  it('can end by themselves when they are cancelled; if not, the program is stopped', async () => {
    const { call } = await start(
      `{
        run: () => (globalThis.run ??= String(Math.random())),
        polite: (_, { signal, write }) => new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve('ended'));
          write('polite', '');
        }),
        async deaf(_, { write }) { await write('deaf', ''); await new Promise(() => {}); },
      }`,
      ['run', 'polite', 'deaf'],
    );
    const cancelled = async (name: string): Promise<void> => {
      const cancel = new AbortController();
      asks.fs_write.mockImplementationOnce(async () => void cancel.abort(new Error('cancelled')));
      await expect(call(name, {}, cancel.signal)).rejects.toThrow('cancelled');
    };
    const first = await call('run');
    expect(first.content).toMatch(/^0\.\d+$/);
    await cancelled('polite');
    expect(await call('run')).toEqual(first);
    expect(running()).toBe(true);
    await cancelled('deaf');
    await vi.waitFor(() => expect(running()).toBe(false));
    const next = await call('run');
    expect(next.content).toMatch(/^0\.\d+$/);
    expect(next).not.toEqual(first);
  });

  it('can be called again after the program broke', async () => {
    const { call } = await start(
      `{
        exits: () => process.exit(3),
        breaks: () => (setTimeout(() => { throw new Error('later'); }), new Promise(() => {})),
        floods: async () => {
          (await import('node:fs')).writeSync(1, 'not a frame\\n');
          await new Promise(() => {});
        },
        works: () => 'works',
      }`,
      ['exits', 'breaks', 'floods', 'works'],
    );
    await expect(call('exits')).rejects.toThrow('exited with code 3');
    await expect(call('breaks')).rejects.toThrow('exited with code 1');
    await expect(call('floods')).rejects.toThrow('invalid or oversized RPC frame');
    expect((await call('works')).content).toBe('works');
  });

  it('say what is wrong with them', async () => {
    const { call } = await start(
      `{
        nothing: () => undefined,
        number: () => ({ content: 7 }),
        huge: () => 'x'.repeat(1024 * 1024),
        asksHuge: (_, { write }) => write('a', 'x'.repeat(1024 * 1024)),
        throws: () => { throw new Error('no such word'); },
        works: () => 'works',
      }`,
      ['nothing', 'number', 'huge', 'asksHuge', 'throws', 'works'],
    );
    const none = { content: 'Error: the tool of the plugin returned no text', isError: true };
    expect(await call('nothing')).toEqual(none);
    expect(await call('number')).toEqual(none);
    await expect(call('huge')).rejects.toThrow('The result is too large');
    await expect(call('asksHuge')).rejects.toThrow('This request is too large');
    await expect(call('throws')).rejects.toThrow('no such word');
    expect((await call('works')).content).toBe('works');
  });

  it('are missed if the program does not have them', async () => {
    const { call } = await start(`{ here: () => '' }`, ['here', 'toString']);
    await expect(call('here')).rejects.toThrow('index.js does not export the tool "toString"');
    const { call: other } = await start(`undefined`, ['here']);
    await expect(other('here')).rejects.toThrow('index.js has to export its tools');
  });

  it('are over when the session is', async () => {
    const { program, call } = await start(`{ here: () => 'here' }`, ['here']);
    await call('here');
    expect(running()).toBe(true);
    await program.stop();
    await vi.waitFor(() => expect(running()).toBe(false));
    await expect(call('here')).rejects.toThrow('The session of this plugin is over');
  });
});

describe('a session with the tools of a plugin', () => {
  async function session(
    tools: string,
    names: string[],
    options: Partial<ConstructorParameters<typeof ToolExecutionService>[0]> = {},
  ) {
    const binding = new ToolExecutionBinding();
    const program = new PluginProgram({
      plugin: await plugin(tools, names),
      host: createPluginCapabilityBridge(binding),
    });
    const service = new ToolExecutionService({
      cwd,
      mode: 'default',
      tools: new ToolRegistry([...BUILTIN_TOOLS, ...program.tools()]),
      permissions: { allow: ['Read', ...names.map((name) => pluginToolName('demo', name))] },
      ...options,
    });
    const unbind = binding.bind(service);
    ends.push(async () => {
      unbind();
      await service.close();
      await program.stop();
    });
    return { service, call: (name: string) => service.run(`plugin__demo__${name}`, {}, name) };
  }
  const COPY = `{ copy: async (_, { read, write }) => (await write('copy', await read('text')), 'copied') }`;

  it('goes by the rules for whatever they ask for', async () => {
    const text = Array.from({ length: 3000 }, (_, line) => `line ${line}`).join('\n');
    await writeFile(join(cwd, 'text'), text);
    const asked: Array<[string, string]> = [];
    const answers = [false, true];
    const { call } = await session(COPY, ['copy'], {
      approval: async (tool, _input, { reason }) => {
        asked.push([tool, reason]);
        return answers.shift()!;
      },
    });
    expect(await call('copy')).toMatchObject({
      isError: true,
      content: expect.stringContaining('Tool call blocked'),
    });
    expect((await call('copy')).content).toBe('copied');
    expect(await readFile(join(cwd, 'copy'), 'utf8')).toBe(text);
    const why = 'requires approval, for plugin__demo__copy';
    expect(asked).toEqual([
      ['Write', why],
      ['Write', why],
    ]);
  });

  it('asks before one is used, and not at all in plan mode', async () => {
    await writeFile(join(cwd, 'text'), 'text');
    const approval = vi.fn(async () => false);
    const { call } = await session(COPY, ['copy'], { approval, permissions: {} });
    expect((await call('copy')).content).toContain('requires approval');
    expect(approval).toHaveBeenCalledOnce();
    const plan = await session(COPY, ['copy'], { approval, mode: 'plan' });
    expect((await plan.call('copy')).content).toContain('mode=plan');
    expect(approval).toHaveBeenCalledOnce();
  });

  it('does not count the time a person takes', async () => {
    await writeFile(join(cwd, 'text'), 'text');
    const { call } = await session(COPY.replace('{', "{ warm: () => 'up',"), ['warm', 'copy'], {
      toolDeadlines: { perTool: { plugin__demo__copy: 1000 } },
      approval: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return true;
      },
    });
    expect((await call('warm')).content).toBe('up');
    expect((await call('copy')).content).toBe('copied');
  });
});
