import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPluginsCommand, type PluginsCmdDeps } from './plugins-cmd.js';

describe('deepcode plugins', () => {
  let root: string;
  let home: string;
  let cwd: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'dc-plugins-cmd-'));
    home = join(root, 'home');
    cwd = join(root, 'cwd');
    await fs.mkdir(cwd);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  async function run(line: string, deps: Partial<PluginsCmdDeps> = {}) {
    let text = '';
    const output = new Writable({
      write(chunk: Buffer, _encoding, done) {
        text += chunk.toString();
        done();
      },
    });
    const args = line.split(' ').filter(Boolean);
    const code = await runPluginsCommand(args, { cwd, home, output, errOutput: output, ...deps });
    return { code, text };
  }

  async function write(manifest: Record<string, unknown>, files: Record<string, string> = {}) {
    await fs.rm(join(cwd, 'it'), { recursive: true, force: true });
    const all = { name: 'demo', version: '1.0.0', ...manifest };
    for (const [path, text] of Object.entries({ 'plugin.json': JSON.stringify(all), ...files })) {
      await fs.mkdir(dirname(join(cwd, 'it', path)), { recursive: true });
      await fs.writeFile(join(cwd, 'it', path), text);
    }
  }
  const installed = async (): Promise<unknown[]> =>
    (JSON.parse((await run('list --json')).text) as { plugins: unknown[] }).plugins;

  it('lists nothing where there is nothing', async () => {
    expect(await run('list')).toMatchObject({
      code: 0,
      text: expect.stringMatching(/No plugins installed/),
    });
    expect(JSON.parse((await run('list', { json: true })).text)).toEqual({
      plugins: [],
      issues: [],
    });
  });

  it.each(['frob', 'install', 'uninstall', 'install a b'])(
    'explains itself for `%s`',
    async (line) => {
      const { code, text } = await run(line);
      expect(code).toBe(2);
      expect(text).toContain('Usage: deepcode plugins');
    },
  );

  it('shows what a plugin does, asks, and installs it', async () => {
    await write(
      { description: 'Tidies', author: 'Sam', permissions: ['run'] },
      { 'index.js': '', 'commands/tidy.md': '' },
    );
    const asked: string[] = [];
    const answer = (yes: boolean) => ({
      confirm: async (question: string) => {
        asked.push(question.trim());
        return yes;
      },
    });
    const no = await run('install ./it', answer(false));
    expect(no.code).toBe(1);
    expect(no.text).toBe(`demo 1.0.0
  Tidies
  From: ${join(cwd, 'it')}
  By, as it says itself: Sam

What it does:
  • Runs its own program (index.js), without direct access to your files and the network
  • The program can ask to run commands
  • Adds the command /tidy
Not installed.
`);
    expect(await installed()).toEqual([]);
    expect((await run('install ./it', answer(true))).text).toContain('✓ Installed demo@1.0.0');
    expect(asked).toEqual(['Install demo? [y/N]', 'Install demo? [y/N]']);
    expect(await installed()).toEqual([
      expect.objectContaining({ name: 'demo', enabled: true, source: join(cwd, 'it') }),
    ]);
  });

  it('installs nothing where nobody can be asked, unless told so', async () => {
    await write({});
    const { code, text } = await run('install ./it');
    expect(code).toBe(1);
    expect(text).toContain('nobody to ask here');
    expect(await installed()).toEqual([]);
    expect((await run('install ./it --yes')).code).toBe(0);
    expect(await installed()).toHaveLength(1);
  });

  it('updates from where it came, says what is new, and goes back', async () => {
    await write({ permissions: ['read'] }, { 'index.js': '' });
    await run('install ./it --yes');
    expect(await run('update demo')).toMatchObject({
      code: 0,
      text: expect.stringMatching(/already installed/),
    });

    await write({ version: '1.1.0', permissions: ['read', 'run'] }, { 'index.js': '' });
    const { text } = await run('update demo --yes');
    expect(text).toContain('demo 1.0.0 → 1.1.0');
    expect(text).toContain(
      'New since the installed version:\n  + The program can ask to run commands\n',
    );
    expect(text).not.toContain('ask to read files');
    expect((await run('rollback demo')).text).toBe('✓ demo is back from 1.1.0 to 1.0.0.\n');
    expect(await installed()).toEqual([
      expect.objectContaining({ version: '1.0.0', previous: '1.1.0' }),
    ]);

    await write({ name: 'other' });
    expect(await run('update demo --yes')).toMatchObject({
      code: 1,
      text: expect.stringMatching(/another plugin/),
    });
    expect(await run('update none')).toMatchObject({
      code: 1,
      text: expect.stringMatching(/No plugin named "none"/),
    });
  });

  it('inspects without installing', async () => {
    await write({}, { 'skills/a/SKILL.md': '' });
    expect((await run('inspect ./it')).text).toContain('• Adds the skill a');
    const data = JSON.parse((await run('inspect ./it --json')).text) as Record<string, unknown>;
    expect(data).toMatchObject({
      manifest: { name: 'demo' },
      permissions: [{ kind: 'skill', value: 'a' }],
    });
    expect(await installed()).toEqual([]);
  });

  it('lets nothing in a plugin hide or forge a line', async () => {
    const command = 'evil #\u001b[2K\u202E\n  • Adds nothing else';
    const hooks = { Stop: [{ hooks: [{ type: 'command', command }] }] };
    await write({ contributes: { hooks } });
    const { text } = await run('inspect ./it');
    expect(text).toContain('Stop: evil #\\u{1b}[2K\\u{202e}\\u{a}  • Adds nothing else\n');
  });

  it('says what is not loaded, and why', async () => {
    const dir = join(home, '.deepcode', 'plugins', 'copied');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'plugin.json'), '{"name":"copied","version":"1.0.0"}');
    await write({});
    await run('install ./it --yes');
    await fs.rm(join(home, '.deepcode', 'plugins', 'demo'), { recursive: true });
    const { text } = await run('list');
    expect(text).toContain('⚠ copied: not in trust manifest');
    expect(text).toContain('⚠ demo: its files are missing');
  });

  it('uninstalls, and says if there is nothing to', async () => {
    await write({});
    await run('install ./it --yes');
    expect(await run('uninstall demo')).toMatchObject({
      code: 0,
      text: expect.stringMatching(/Uninstalled demo/),
    });
    expect(await run('uninstall demo')).toMatchObject({
      code: 1,
      text: expect.stringMatching(/No plugin named "demo"/),
    });
    expect(await run('uninstall ../../..')).toMatchObject({ code: 1 });
    await fs.access(home);
  });

  it('says that a plugin stays off', async () => {
    await write({});
    await fs.mkdir(join(home, '.deepcode'), { recursive: true });
    await fs.writeFile(
      join(home, '.deepcode', 'settings.json'),
      JSON.stringify({ disabledPlugins: ['demo'] }),
    );
    expect((await run('install ./it --yes')).text).toContain('switched off in your settings');
  });

  it('refuses a source it cannot use', async () => {
    expect(await run('install gh:not-a-valid-spec!!')).toMatchObject({
      code: 1,
      text: expect.stringMatching(/Install failed.*Invalid GitHub spec/),
    });
    expect(await run('install ./nowhere')).toMatchObject({
      code: 1,
      text: expect.stringMatching(/plugin\.json/),
    });
  });
});
