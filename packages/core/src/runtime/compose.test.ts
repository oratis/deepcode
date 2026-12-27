import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepCodeSettings } from '../config/types.js';
import { DirectoryTrustStore } from '../config/trust-store.js';
import { McpConnections } from '../mcp/connections.js';
import { alive, fakeServers, type FakeServers } from '../mcp/fake-server.test-util.js';
import { computeSourceHash, loadTrustState, saveTrustState } from '../plugins/index.js';
import { installFromSpec } from '../plugins/install.test-util.js';
import { PluginSubprocess } from '../plugins/runtime/subprocess.js';
import type { Provider } from '../providers/types.js';
import { openRuntime, resolveEffort, type Runtime, type RuntimeOptions } from './compose.js';
import { loadWorkspaceConfig } from './workspace-config.js';

vi.setConfig({ testTimeout: 30_000 });

let root: string;
let home: string;
let cwd: string;
let opened: Runtime[];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-compose-')));
  home = join(root, '.deepcode');
  cwd = join(root, 'project');
  opened = [];
  await Promise.all([mkdir(home), mkdir(cwd)]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(opened.map((runtime) => runtime.close().catch(() => undefined)));
  await rm(root, { recursive: true, force: true });
});

async function file(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
const configure = (settings: DeepCodeSettings, folder = home): Promise<void> =>
  file(join(folder, 'settings.json'), JSON.stringify(settings));

const provider: Provider = {
  name: 'scripted',
  runTurn: async () => {
    const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
    return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
  },
};

async function open(options: Partial<RuntimeOptions> = {}): Promise<Runtime> {
  const config = await loadWorkspaceConfig({ cwd, home: root, profileId: 'app-server' });
  const mode = 'bypassPermissions' as const;
  const runtime = await openRuntime({ cwd, home: root, config, provider, mode, ...options });
  opened.push(runtime);
  return runtime;
}

async function plugin(name: string, contributes = {}, files: Record<string, string> = {}) {
  const folder = join(home, 'plugins', name);
  await file(join(folder, 'plugin.json'), JSON.stringify({ name, version: '1.0.0', contributes }));
  for (const [path, text] of Object.entries(files)) await file(join(folder, path), text);
  const sourceHash = await computeSourceHash(folder);
  const row = { version: '1.0.0', installedAt: '', sourceHash, trustedBy: 'user' as const };
  await saveTrustState(root, { plugins: { [name]: row } } as never);
  return folder;
}

describe('a runtime', () => {
  it('has the memory, skills, style and hooks of the user and the project', async () => {
    await file(join(home, 'DEEPCODE.md'), 'User-level instructions.');
    await file(join(cwd, 'AGENTS.md'), 'Project agent instructions.');
    const skill = (name: string, says: string) =>
      `---\nname: ${name}\ndescription: ${says}\n---\nDo it.`;
    await file(join(home, 'skills', 'verify', 'SKILL.md'), skill('check', 'Verify the result.'));
    await file(join(root, 'shipped', 'tidy', 'SKILL.md'), skill('tidy', 'Comes with DeepCode.'));
    await file(join(home, 'output-styles', 'focused.md'), '---\nname: focused\n---\nBe brief.');
    const prompt = { type: 'prompt' as const, prompt: 'Additional hook context.' };
    await configure({ outputStyle: 'focused', hooks: { UserPromptSubmit: [{ hooks: [prompt] }] } });

    const runtime = await open({ builtinSkills: join(root, 'shipped'), promptEnd: ['The end.'] });
    expect(runtime.systemPrompt).toMatch(
      /^You are DeepCode[^]*User-level[^]*Project agent[^]*the result[^]*with DeepCode[^]*Be brief\.\n\nThe end\.$/,
    );
    expect(runtime.tools.get('Skill')).toBeDefined();
    const context = { event: 'UserPromptSubmit' as const, cwd, triggeredAt: '', payload: {} };
    expect((await runtime.hooks.dispatch(context)).stdout).toContain('hook context');
    expect(runtime.diagnostics).toEqual([]);
  });

  describe('with MCP servers', () => {
    let fake: FakeServers;
    beforeEach(async () => {
      fake = await fakeServers(root);
    });
    const running = async (name: string) => (await fake.started(name)).filter(alive).length;

    it('offers their tools, some only when searched for, and ends them', async () => {
      const servers = { now: fake.server('now'), broken: fake.server('broken', 'fails') };
      await configure({
        mcpServers: { ...servers, later: { ...fake.server('later'), alwaysLoad: false } },
      });
      const runtime = await open();
      expect(runtime.tools.get('mcp__now__pid')).toBeDefined();
      expect(runtime.tools.get('mcp__later__pid')).toBeUndefined();
      expect(runtime.tools.get('ToolSearch')).toBeDefined();
      expect(runtime.diagnostics).toEqual([
        expect.objectContaining({
          code: 'mcp_connect_failed',
          message: expect.stringContaining('MCP server broken: '),
        }),
      ]);
      expect(await runtime.withResources('see @now:file:///x')).toMatchObject({
        text: 'see @now:file:///x',
        diagnostics: [{ code: 'mcp_resource_failed' }],
      });
      const stop = new AbortController();
      const reading = runtime.withResources('see @now:file:///never', stop.signal);
      setTimeout(() => stop.abort(), 50);
      expect((await reading).diagnostics).toHaveLength(1);
      expect(await running('now')).toBe(1);
      await runtime.close();
      await runtime.close();
      expect(await running('now')).toBe(0);
    });

    it('leaves the servers of a session to it', async () => {
      await configure({ mcpServers: { a: fake.server('a') } });
      const mcp = new McpConnections({ cwd, home: root });
      try {
        await (await open({ mcp })).close();
        expect(await running('a')).toBe(1);
        await (await open({ mcp })).close();
        expect(await fake.started('a')).toHaveLength(1);
      } finally {
        await mcp.close();
      }
    });

    it('leaves nothing behind when it cannot start', async () => {
      await configure({
        mcpServers: { a: fake.server('a') },
        limits: { tokenBudget: '1M' },
      } as never);
      await expect(open()).rejects.toThrow('tokenBudget');
      expect(await fake.started('a')).toHaveLength(1);
      expect(await running('a')).toBe(0);
    });
  });

  it('has none of the plugins where they are switched off, in the settings or for once', async () => {
    const skill = '---\nname: theirs\ndescription: Of the plugin.\n---\nDo it.';
    const started = join(root, 'started');
    const hook = { type: 'command', command: `touch '${started}'` };
    const folder = await plugin(
      'extra',
      { hooks: { SessionStart: [{ hooks: [hook] }] } },
      { 'skills/theirs/SKILL.md': skill, 'index.js': 'setInterval(() => {}, 1000);' },
    );
    const has = async (options?: Partial<RuntimeOptions>) => {
      const { pluginDirs, plugins, systemPrompt } = await open(options);
      return [pluginDirs, plugins.length, systemPrompt.includes('Of the plugin.')];
    };
    expect(await has()).toEqual([[folder], 1, true]);
    expect(await has({ noPlugins: true })).toEqual([[], 0, false]);
    await configure({ plugins: { globalEnabled: false } });
    expect(await has()).toEqual([[], 0, false]);
    await configure({ disabledPlugins: ['extra'] });
    expect(await has()).toEqual([[], 0, false]);
  });

  it('offers the tools of a plugin, once the user was shown them', async () => {
    const source = join(root, 'source');
    const contributes = { tools: [{ name: 'hello', description: 'Says hello.' }] };
    const manifest = { name: 'greeter', version: '1.0.0', permissions: [], contributes };
    await file(join(source, 'plugin.json'), JSON.stringify(manifest));
    await file(join(source, 'package.json'), '{"type":"module"}');
    const code = 'export default { tools: { hello: ({ who }) => `Hello, ${who}` } };';
    await file(join(source, 'index.js'), code);
    await installFromSpec(source, { home: root });

    let said = '';
    const caller: Provider = {
      ...provider,
      runTurn: async (options) => {
        const usage = { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0 };
        const answer = options.messages.at(-1)!.content;
        said = JSON.stringify(answer);
        if (said.includes('tool_result')) return provider.runTurn(options);
        const { name } = options.tools.find((tool) => tool.name.startsWith('plugin__'))!;
        const call = { type: 'tool_use' as const, id: 'one', name, input: { who: 'Ada' } };
        return { content: [call], stopReason: 'tool_use', usage };
      },
    };
    const { host, diagnostics } = await open({ provider: caller });
    expect(diagnostics).toEqual([]);
    await host.run({ systemPrompt: '', userMessage: 'go', model: 'fake' });
    expect(said).toContain('Hello, Ada');

    const trust = await loadTrustState(root);
    trust.plugins.greeter!.permissions = [{ kind: 'program', value: 'index.js' }];
    await saveTrustState(root, trust);
    const without = await open();
    expect(without.tools.get('plugin__greeter__hello')).toBeUndefined();
    expect(without.diagnostics).toEqual([
      expect.objectContaining({
        code: 'plugin_start_failed',
        message: expect.stringContaining('you were not shown its tools'),
      }),
    ]);
  });

  it('goes on without a plugin that changed or does not start, and says so', async () => {
    const folder = await plugin('extra', {}, { 'index.js': 'setInterval(() => {}, 1000);' });
    const codes = async () => (await open()).diagnostics.map(({ code }) => code);
    const start = vi.spyOn(PluginSubprocess.prototype, 'start');
    start.mockRejectedValueOnce(new Error('cannot be isolated'));
    expect(await codes()).toEqual(['plugin_start_failed']);
    expect(await codes()).toEqual([]);
    start.mockRestore();
    await file(join(folder, 'index.js'), '');
    expect(await codes()).toEqual(['plugin_hash_mismatch']);
  });

  it('does without the tools that are denied, wherever they come from', async () => {
    const fake = await fakeServers(root);
    await configure({ mcpServers: { a: fake.server('a') } });
    let offered: string[] = [];
    const curious: Provider = {
      ...provider,
      runTurn: async (options) => {
        offered = options.tools.map(({ name }) => name);
        return provider.runTurn(options);
      },
    };
    const { host } = await open({ provider: curious, deniedTools: ['Bash', 'mcp__a__pid'] });
    await host.run({ systemPrompt: '', userMessage: 'go', model: 'fake' });
    expect(offered).toEqual(expect.arrayContaining(['Read', 'mcp__a__cwd']));
    expect(offered).not.toContain('Bash');
    expect(offered).not.toContain('mcp__a__pid');
  });

  it('goes by the file contract in the data directory it is given', async () => {
    const elsewhere = join(root, 'elsewhere');
    await file(join(elsewhere, 'file-contract.yaml'), 'version: 1\ndefaults:\n  read: deny\n');
    const { host } = await open({ directory: elsewhere });
    expect((await host.fileContract()).contract?.defaults.read).toBe('deny');
    await file(join(elsewhere, 'file-contract.yaml'), 'version: 7');
    const [problem] = (await open({ directory: elsewhere })).diagnostics;
    expect(problem).toMatchObject({ code: 'file_contract_invalid', severity: 'error' });
  });
});

describe('the configuration of a folder', () => {
  const load = () => loadWorkspaceConfig({ cwd, home: root, profileId: 'interactive' });

  it('has nothing of a project that could run code before it is trusted', async () => {
    const hook = { type: 'command' as const, command: 'touch made' };
    const project = join(cwd, '.deepcode');
    await configure(
      { mcpServers: { a: { command: 'a' } }, hooks: { Stop: [{ hooks: [hook] }] } },
      project,
    );
    await file(
      join(project, 'runtime-profile.json'),
      '{"schemaVersion":1,"tools":{"deny":["Bash"]}}',
    );
    const before = await load();
    expect(before.trusted).toBe(false);
    expect(before.settings.mcpServers).toBeUndefined();
    expect(before.settings.hooks?.Stop ?? []).toEqual([]);
    expect(before.profileLayers).toEqual([]);
    expect(before.diagnostics.map(({ code }) => code)).toEqual(['untrusted_directory']);

    await new DirectoryTrustStore({ home: root }).trust(cwd, 'full');
    const after = await load();
    expect(after.trusted).toBe(true);
    expect(after.settings.mcpServers).toHaveProperty('a');
    expect(after.profileLayers).toHaveLength(1);
    // A trusted folder is one thing, each of its hooks another.
    expect(after.settings.hooks?.Stop ?? []).toEqual([]);
    expect(after.diagnostics.map(({ code }) => code)).toEqual(['hooks_not_reviewed']);
    await expect(readFile(join(cwd, 'made'))).rejects.toThrow('ENOENT');
  });
});

describe('the effort', () => {
  it.each([
    ['a flag first', 'high', 'low', 'max', 'high'],
    ['the environment before the settings', undefined, ' xhigh ', 'low', 'xhigh'],
    ['the settings if there is nothing else', undefined, undefined, 'low', 'low'],
    ['nothing that does not exist', 'ultra', 'ultra', 'low', 'low'],
    ['the middle if nobody says', undefined, '', undefined, 'medium'],
  ] as const)('is %s', (_, flag, variable, effortLevel, effort) => {
    vi.stubEnv('DEEPCODE_EFFORT_LEVEL', variable);
    expect(resolveEffort({ effortLevel }, flag)).toBe(effort);
  });
});
