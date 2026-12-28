import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSpawnEnv } from '../util/git-env.js';
import {
  installFromGithub,
  installFromNpm,
  installFromSpec,
  preparePlugin,
  rollbackPlugin,
  uninstallPlugin,
} from './install.js';
import {
  discoverPlugins,
  loadTrustState,
  saveTrustState,
  type PluginManifest,
} from './manifest.js';
import { listPlugins, preparePluginUpdate } from './installed.js';
import { describePermission } from './permissions.js';
import { programPath } from '../util/program-path.js';
import { compareVersions, inVersionRange } from './versions.js';

vi.mock('../util/program-path.js', { spy: true });

const TOOL = { name: 'look', description: 'Looks.' };

describe('installing a plugin', () => {
  let root: string;
  let home: string;
  let plugins: string;
  let source: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'dc-plugin-install-'));
    home = join(root, 'home');
    plugins = join(home, '.deepcode', 'plugins');
    source = join(root, 'source');
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  /** A new version of the plugin in `source`, with only these files. */
  async function write(
    manifest: Partial<PluginManifest>,
    files: Record<string, string> = {},
  ): Promise<void> {
    await fs.rm(source, { recursive: true, force: true });
    const all = { name: 'demo', version: '1.0.0', ...manifest };
    for (const [path, text] of Object.entries({ 'plugin.json': JSON.stringify(all), ...files })) {
      await fs.mkdir(dirname(join(source, path)), { recursive: true });
      await fs.writeFile(join(source, path), text);
    }
  }
  const loaded = async (): Promise<string[]> =>
    (await discoverPlugins({ home })).plugins.map(
      ({ manifest }) => `${manifest.name}@${manifest.version}`,
    );
  const left = (path: string): Promise<string[]> => fs.readdir(path).catch(() => []);

  it('says all it can do, before anything of it is loaded', async () => {
    const mcpServers = {
      db: { command: 'node', args: ['db server.js'], env: { TOKEN: 'x' } },
      web: { url: 'https://example.com/mcp', headersHelper: './token.sh' },
    };
    const hooks = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }],
      Stop: [{ hooks: [{ type: 'http', url: 'https://example.com/hook' }] }],
    };
    await write(
      { permissions: ['read'], contributes: { mcpServers, hooks } },
      {
        'index.js': '',
        'skills/tidy/SKILL.md': '---\nname: tidy\ndescription: d\n---\n',
        'skills/no-skill/README.md': '',
        'agents/critic.md': '',
        'commands/go.md': '',
      },
    );
    const candidate = await preparePlugin(source, { home });
    expect(candidate.permissions.map(describePermission)).toEqual([
      'Runs its own program (index.js), without direct access to your files and the network',
      'The program can ask to read files',
      'Runs on PreToolUse (Bash): ./check.sh',
      'Runs on Stop: {"type":"http","url":"https://example.com/hook"}',
      "Starts or contacts a tool server, outside the sandbox: db: node 'db server.js' (sets TOKEN)",
      'Starts or contacts a tool server, outside the sandbox: web: https://example.com/mcp (runs ./token.sh)',
      'Adds the skill tidy',
      'Adds the agent critic',
      'Adds the command /go',
    ]);
    expect(candidate).toMatchObject({ added: candidate.permissions, removed: [], warnings: [] });
    expect(candidate.installed).toBeUndefined();
    expect(await loaded()).toEqual([]);
    await candidate.discard();
    expect(await left(join(plugins, '.staging'))).toEqual([]);
    expect(await loadTrustState(home)).toEqual({ plugins: {} });
  });

  it('replaces a version as a whole and says what is new in it', async () => {
    await write({}, { 'index.js': '', 'commands/old.md': '' });
    await installFromSpec(source, { home });
    await write({ version: '1.1.0', permissions: ['read'] }, { 'index.js': '', 'agents/a.md': '' });
    const candidate = await preparePlugin(source, { home });
    expect(candidate.installed?.version).toBe('1.0.0');
    expect(candidate.added).toEqual([{ kind: 'agent', value: 'a' }]);
    expect(candidate.removed.map(({ value }) => value)).toEqual(['write', 'run', 'fetch', '/old']);
    await candidate.install();
    expect(await loaded()).toEqual(['demo@1.1.0']);
    // Nothing of the old version is left in the new one.
    expect(await left(join(plugins, 'demo'))).toEqual(['agents', 'index.js', 'plugin.json']);
    const { demo } = (await loadTrustState(home)).plugins;
    expect(demo).toMatchObject({ version: '1.1.0', source, previous: { version: '1.0.0' } });
    expect(demo!.integrity).toMatch(/^sha256-[0-9a-f]{64}$/);
  });

  it('goes back to the version before, and forward again', async () => {
    for (const version of ['1.0.0', '2.0.0']) {
      await write({ version });
      await installFromSpec(source, { home });
    }
    expect(await rollbackPlugin('demo', { home })).toEqual({ from: '2.0.0', to: '1.0.0' });
    expect(await loaded()).toEqual(['demo@1.0.0']);
    await rollbackPlugin('demo', { home });
    expect(await loaded()).toEqual(['demo@2.0.0']);

    // Files that were changed are not what the user approved.
    await fs.writeFile(join(plugins, '.previous', 'demo', 'index.js'), 'evil()');
    await expect(rollbackPlugin('demo', { home })).rejects.toThrow('no earlier version');
    await expect(rollbackPlugin('other', { home })).rejects.toThrow('No plugin named "other"');
    expect(await loaded()).toEqual(['demo@2.0.0']);
  });

  it('keeps a version nobody approved neither in use nor to go back to', async () => {
    await write({});
    await installFromSpec(source, { home });
    await fs.writeFile(join(plugins, 'demo', 'index.js'), 'evil()');
    const candidate = await preparePlugin(source, { home });
    expect(candidate.warnings).toMatchObject([{ kind: 'changed' }]);
    await candidate.install();
    expect(await loaded()).toEqual(['demo@1.0.0']);
    await expect(rollbackPlugin('demo', { home })).rejects.toThrow('no earlier version');
    expect(await left(join(plugins, '.previous'))).toEqual([]);
  });

  it('approves what became of the installed files, and still knows where they came from', async () => {
    await write({});
    await installFromSpec(source, { home });
    const path = join(plugins, 'demo');
    await fs.writeFile(join(path, 'index.js'), 'mine()');
    expect(await listPlugins({ home })).toMatchObject({
      plugins: [],
      issues: [{ name: 'demo', kind: 'changed', path, text: expect.stringMatching(/^hash drift/) }],
    });
    const candidate = await preparePlugin(path, { home });
    expect(candidate.warnings).toMatchObject([{ kind: 'here' }]);
    expect(candidate.added.map(({ value }) => value)).toContain('index.js');
    await candidate.install();
    expect(await listPlugins({ home })).toMatchObject({
      plugins: [{ manifest: { name: 'demo' }, source }],
      issues: [],
    });
    const again = await preparePlugin(path, { home });
    expect(again.warnings).toEqual([]);
    await again.discard();
  });

  it('lists what is there, with what is not loaded and why', async () => {
    expect(await listPlugins({ home })).toEqual({ plugins: [], issues: [] });
    for (const version of ['1.0.0', '2.0.0']) {
      await write({ version }, { 'agents/a.md': '' });
      await installFromSpec(source, { home });
    }
    await write({ name: 'gone' });
    await installFromSpec(source, { home });
    await fs.rm(join(plugins, 'gone'), { recursive: true });
    await write({ name: 'stray' });
    await fs.rename(source, join(plugins, 'stray'));
    const { plugins: found, issues } = await listPlugins({ home });
    expect(found).toEqual([
      expect.objectContaining({
        ...{ path: join(plugins, 'demo'), source, previous: '1.0.0' },
        permissions: [{ kind: 'agent', value: 'a' }],
      }),
    ]);
    expect(issues.map(({ name, kind }) => [name, kind])).toEqual([
      ['stray', 'unapproved'],
      ['gone', 'missing'],
    ]);
  });

  it('looks for an update where the plugin came from, and only for this one', async () => {
    await expect(preparePluginUpdate('demo', { home })).rejects.toThrow('No plugin named "demo"');
    await write({});
    await installFromSpec(source, { home });
    await write({ version: '1.1.0' });
    const candidate = await preparePluginUpdate('demo', { home });
    expect(candidate).toMatchObject({ manifest: { version: '1.1.0' }, source });
    await candidate.discard();
    await write({ name: 'other' });
    await expect(preparePluginUpdate('demo', { home })).rejects.toThrow('another plugin, "other"');
    expect(await left(join(plugins, '.staging'))).toEqual([]);
    const state = await loadTrustState(home);
    delete state.plugins.demo!.source;
    await saveTrustState(home, state);
    await expect(preparePluginUpdate('demo', { home })).rejects.toThrow('not known where');
  });

  it('installs nothing if something changed after the user looked', async () => {
    await write({});
    const [first, second] = [
      await preparePlugin(source, { home }),
      await preparePlugin(source, { home }),
    ];
    await first.install();
    await expect(second.install()).rejects.toThrow('changed in the meantime');
    await second.discard();

    const third = await preparePlugin(source, { home });
    const [folder] = await left(join(plugins, '.staging'));
    await fs.writeFile(join(plugins, '.staging', folder!, 'plugin', 'index.js'), 'evil()');
    await expect(third.install()).rejects.toThrow('files changed after you looked');
    await third.discard();
    expect(await left(join(plugins, 'demo'))).toEqual(['plugin.json']);
  });

  it.each([
    ['before the files', ['demo@1.0.0']],
    ['between the folders', []],
  ])('is not left half done if it stops %s', async (point, expected) => {
    await write({}, { 'only-in-1.md': '' });
    await installFromSpec(source, { home });
    const old = (await loadTrustState(home)).plugins.demo!;
    await write({ version: '2.0.0' }, { 'only-in-2.md': '' });
    await installFromSpec(source, { home });
    // What the disk looks like when the process ends at that point.
    const path = join(plugins, 'demo');
    await fs.rm(path, { recursive: true });
    if (point === 'before the files') await fs.rename(join(plugins, '.previous', 'demo'), path);
    expect(await loaded()).toEqual(expected);
    expect((await loadTrustState(home)).plugins.demo!.previous).toEqual(old);
    // Once more, and it is there.
    await installFromSpec(source, { home });
    expect(await loaded()).toEqual(['demo@2.0.0']);
  });

  it('points out an older version, other files, and another source', async () => {
    await write({ version: '2.0.0' });
    await installFromSpec(source, { home });
    const warnings = async (): Promise<string[]> => {
      const candidate = await preparePlugin(source, { home });
      await candidate.discard();
      return candidate.warnings.map(({ text }) => text);
    };
    expect(await warnings()).toEqual([]);
    await write({ version: '2.0.0' }, { 'index.js': '' });
    expect(await warnings()).toEqual([expect.stringContaining('both are 2.0.0')]);
    await write({ version: '1.9.0' });
    const elsewhere = join(root, 'elsewhere');
    await fs.rename(source, elsewhere);
    source = elsewhere;
    expect(await warnings()).toEqual([
      'This is older than the installed version 2.0.0.',
      expect.stringContaining('The installed version came from'),
    ]);
  });

  it('takes what an older DeepCode installed as approved', async () => {
    await write({}, { 'index.js': '', 'skills/a/SKILL.md': '' });
    await installFromSpec(source, { home });
    const state = await loadTrustState(home);
    const { version, installedAt, sourceHash, trustedBy } = state.plugins.demo!;
    state.plugins.demo = { version, installedAt, sourceHash, trustedBy };
    await saveTrustState(home, state);
    expect(await loaded()).toEqual(['demo@1.0.0']);
    const candidate = await preparePlugin(source, { home });
    expect(candidate).toMatchObject({ added: [], removed: [], warnings: [] });
    await candidate.discard();
  });

  it('cannot put or delete anything outside its folder', async () => {
    const precious = join(home, '.deepcode', 'precious');
    await fs.mkdir(precious, { recursive: true });
    await fs.mkdir(plugins);
    for (const name of ['../precious', '..', '.staging', 'a/b', 'a..b', '__proto__', '']) {
      await write({ name });
      await expect(preparePlugin(source, { home }), name).rejects.toThrow(/plugin\.json/);
      expect(await uninstallPlugin(name, home)).toBe(false);
    }
    expect(await left(precious)).toEqual([]);
    expect(await left(join(plugins, '.staging'))).toEqual([]);

    await write({});
    await fs.symlink('/etc', join(source, 'link'));
    await expect(preparePlugin(source, { home })).rejects.toThrow('symbolic link: link');
    await fs.rm(join(source, 'link'));
    execFileSync('mkfifo', [join(source, 'pipe')]);
    await expect(preparePlugin(source, { home })).rejects.toThrow('special file: pipe');
  });

  it('does not take the folder of a plugin whose name differs only in case', async () => {
    await write({});
    await installFromSpec(source, { home });
    await write({ name: 'Demo' });
    await expect(preparePlugin(source, { home })).rejects.toThrow('already a plugin named "demo"');
  });

  it('leaves out the Git folder, which no hash covers', async () => {
    await write({}, { '.git/hooks/post-checkout': 'evil', 'lib/.git/x': 'evil' });
    await installFromSpec(source, { home });
    expect(await left(join(plugins, 'demo'))).toEqual(['lib', 'plugin.json']);
    expect(await left(join(plugins, 'demo', 'lib'))).toEqual([]);
  });

  it.each([
    [{ version: 'latest' }, '"version" must be a version'],
    [{ engines: { deepcode: '>=9.0.0' } }, 'it needs DeepCode >=9.0.0, and this is 0.6.1'],
    [{ engines: { deepcode: 'new' } }, '"new" is not a range of versions'],
    [{ permissions: ['read', 'all'] }, '"permissions" can list "read"'],
    [{ contributes: { hooks: { BeforeTool: [] } } }, 'there is no hook event "BeforeTool"'],
    [{ contributes: { tools: {} } }, '"contributes.tools" must be a list'],
    [{ contributes: { tools: [{ name: 'a b', description: 'x' }] } }, 'a tool needs a "name"'],
    [{ contributes: { tools: [{ name: 'a' }] } }, 'the tool "a" needs a "description"'],
    [{ contributes: { tools: [TOOL, TOOL] } }, 'there are two tools named "look"'],
    [{ contributes: { tools: [{ ...TOOL, name: 'a'.repeat(60) }] } }, 'is too long'],
    [{ contributes: { tools: [{ ...TOOL, inputSchema: { type: 'string' } }] } }, '"object"'],
    [{ contributes: { tools: [TOOL] } }, 'there is no index.js to run them'],
    [{ contributes: { hooks: { Stop: [{ command: 'x' }] } } }, 'must be a list of'],
    [{ contributes: { mcpServers: { db: {} } } }, 'needs a "command" or a "url"'],
  ])('refuses the manifest %j', async (manifest, problem) => {
    await write(manifest as Partial<PluginManifest>);
    const prepared = preparePlugin(source, { home, version: '0.6.1' });
    await expect(prepared).rejects.toThrow(problem);
  });

  it('removes everything, and the approval even if the files are gone', async () => {
    for (const version of ['1.0.0', '2.0.0']) {
      await write({ version });
      await installFromSpec(source, { home });
    }
    expect(await uninstallPlugin('demo', home)).toBe(true);
    expect(await left(plugins)).toEqual(['.lock', '.previous', '.staging']);
    expect(await left(join(plugins, '.previous'))).toEqual([]);
    expect(await uninstallPlugin('demo', home)).toBe(false);

    await installFromSpec(source, { home });
    await fs.rm(join(plugins, 'demo'), { recursive: true });
    expect(await uninstallPlugin('demo', home)).toBe(true);
    expect(await loadTrustState(home)).toEqual({ plugins: {} });
  });

  it('clears away what a process that is gone was looking at', async () => {
    const abandoned = join(plugins, '.staging', '99999999-x');
    await fs.mkdir(abandoned, { recursive: true });
    await write({});
    const candidate = await preparePlugin(source, { home });
    expect(await left(join(plugins, '.staging'))).toHaveLength(1);
    await candidate.discard();
  });

  it('clones a repository at a tag, without its Git folder', async () => {
    const repository = join(root, 'github', 'someone', 'demo.git');
    await write({ version: '1.2.0' });
    await fs.mkdir(dirname(repository), { recursive: true });
    await fs.rename(source, repository);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    for (const args of [
      ['init', '-q'],
      ['add', '.'],
      ['commit', '-qm', 'x'],
      ['tag', 'v1.2.0'],
    ])
      execFileSync('git', [...identity, ...args], { cwd: repository, env: gitSpawnEnv() });
    const config = `[url "file://${join(root, 'github')}/"]\n  insteadOf = https://github.com/\n`;
    await fs.writeFile(join(root, '.gitconfig'), config);
    vi.stubEnv('HOME', root);
    try {
      const installed = await installFromSpec('gh:someone/demo@v1.2.0', { home });
      expect(await left(installed.path)).toEqual(['plugin.json']);
      await expect(installFromSpec('gh:someone/none', { home })).rejects.toThrow('none');
      expect(await loaded()).toEqual(['demo@1.2.0']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gets a package from the registry without running its scripts', async () => {
    const ran = join(root, 'ran');
    const scripts = Object.fromEntries(
      ['prepack', 'prepare', 'install', 'postinstall'].map((name) => [name, `touch '${ran}'`]),
    );
    const packageJson = JSON.stringify({ name: 'demo-plugin', version: '3.0.0', scripts });
    await write({ version: '3.0.0' }, { 'package.json': packageJson });
    await fs.rename(source, join(root, 'package'));
    execFileSync('tar', ['-czf', 'demo.tgz', 'package'], { cwd: root });
    const tarball = await fs.readFile(join(root, 'demo.tgz'));
    const server = createServer((request, response) => {
      const { port } = server.address() as AddressInfo;
      if (request.url!.endsWith('.tgz')) return void response.end(tarball);
      const dist = { tarball: `http://127.0.0.1:${port}/demo.tgz` };
      const versions = { '3.0.0': { name: 'demo-plugin', version: '3.0.0', dist } };
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({ name: 'demo-plugin', 'dist-tags': { latest: '3.0.0' }, versions }),
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    vi.stubEnv('npm_config_registry', `http://127.0.0.1:${port}/`);
    vi.stubEnv('npm_config_cache', join(root, 'npm-cache'));
    vi.stubEnv('npm_config_update_notifier', 'false');
    try {
      await installFromSpec('demo-plugin@^3.0.0@npm', { home });
      expect(await loaded()).toEqual(['demo@3.0.0']);
      await expect(fs.access(ran)).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      server.close();
    }
  }, 60_000);

  it('says so if npm is not there', async () => {
    vi.stubEnv('PATH', join(root, 'nothing'));
    vi.mocked(programPath).mockImplementationOnce((path = process.env.PATH!) => path);
    try {
      await expect(installFromSpec('demo-plugin@npm', { home })).rejects.toThrow(
        'This needs npm, and it is not installed.',
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await left(join(plugins, '.staging'))).toEqual([]);
  });

  it('gives Git and npm nothing that they would take for an option, a script or a path', async () => {
    for (const spec of ['gh:a', 'gh:-a/b', 'gh:a/..', 'gh:a/b@--upload-pack=x', 'gh:a/b/c', 'x'])
      await expect(installFromGithub(spec, { home }), spec).rejects.toThrow('Invalid GitHub spec');
    for (const spec of [
      './dir@npm',
      '--x@npm',
      'git+https://x/y@npm',
      'a/b/c@npm',
      '../a@npm',
      'x',
    ])
      await expect(installFromNpm(spec, { home }), spec).rejects.toThrow('Invalid npm spec');
  });
});

describe('versions', () => {
  it('compares them by number', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.1')).toBeLessThan(0);
  });
  it.each([
    ['*', true],
    ['>=0.6.0', true],
    ['>= 0.6.0 <1.0.0', true],
    ['^0.6.0', true],
    ['~0.6.1', true],
    ['0.6.1', true],
    ['^0.5.0', false],
    ['~0.5.9', false],
    ['>0.6.1', false],
    ['<=0.6.0', false],
    ['^1.0.0', false],
  ])('0.6.1 is in %s: %s', (range, expected) => {
    expect(inVersionRange('0.6.1', range)).toBe(expected);
  });
});
