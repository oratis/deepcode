import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPluginsCommand, type PluginsCmdDeps } from './plugins-cmd.js';

vi.setConfig({ testTimeout: 30_000 });
const EXAMPLES = resolve(import.meta.dirname, '../../../examples/plugins');

describe('writing a plugin', () => {
  let root: string;
  let home: string;
  let cwd: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'dc-plugin-dev-'));
    home = join(root, 'home');
    cwd = join(root, 'cwd');
    await fs.mkdir(cwd);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  async function run(args: string[], deps: Partial<PluginsCmdDeps> = {}) {
    let text = '';
    const output = new Writable({
      write(chunk: Buffer, _encoding, done) {
        text += chunk.toString();
        done();
      },
    });
    const all = { cwd, home, output, errOutput: output, ...deps };
    return { code: await runPluginsCommand(args, all), text };
  }

  it('starts with one that works', async () => {
    expect((await run(['new', 'word-tools'])).code).toBe(0);
    const checked = await run(['test', 'word-tools']);
    expect(checked.text).toContain('✓ Its program loads and has the tools: count_words');
    expect(checked.text).toContain('Gives the model the tool count_words');
    expect(checked.code).toBe(0);

    await fs.writeFile(join(cwd, 'notes.md'), 'three words here\n');
    const input = '{"file":"notes.md"}';
    // Reading in the project needs no answer, as in a session.
    const called = await run(['test', 'word-tools', 'count_words', input]);
    expect(called).toEqual({ code: 0, text: 'notes.md has 3 words.\n' });
    expect((await run(['list'])).text).toContain('No plugins installed');
  });

  it('writes over nothing, and takes no name that a plugin cannot have', async () => {
    await fs.mkdir(join(cwd, 'mine'));
    await fs.writeFile(join(cwd, 'mine', 'index.js'), 'precious');
    expect(await run(['new', 'mine'])).toEqual({
      code: 1,
      text: expect.stringContaining('New failed: There is something in'),
    });
    expect(await fs.readdir(join(cwd, 'mine'))).toEqual(['index.js']);
    expect((await run(['new', 'my plugin'])).text).toContain('gives the plugin its name');
    expect(await fs.readdir(cwd)).toEqual(['mine']);
  });

  it('asks for what a tool wants to do, and refuses if there is nobody to ask', async () => {
    await run(['new', 'writer']);
    const manifest = JSON.parse(await fs.readFile(join(cwd, 'writer/plugin.json'), 'utf8'));
    manifest.permissions = ['write'];
    manifest.contributes.tools = [{ name: 'save', description: 'Saves.' }];
    await fs.writeFile(join(cwd, 'writer/plugin.json'), JSON.stringify(manifest));
    await fs.writeFile(
      join(cwd, 'writer/index.js'),
      `export default { tools: { save: async (_, { write }) => (await write('made', 'x'), 'saved') } };`,
    );
    const save = ['test', 'writer', 'save'];
    const nobody = await run(save);
    expect(nobody.code).toBe(1);
    expect(nobody.text).toContain('this run is unattended');
    const asked: string[] = [];
    const answer = (yes: boolean) => ({
      confirm: async (question: string) => {
        asked.push(question);
        return yes;
      },
    });
    expect((await run(save, answer(false))).code).toBe(1);
    expect(await fs.readdir(cwd)).toEqual(['writer']);
    expect(await run(save, answer(true))).toEqual({ code: 0, text: 'saved\n' });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain('Write {"file_path":"made","content":"x"}');
    expect(asked[0]).toContain('for plugin__writer__save');
  });

  it('says what is wrong', async () => {
    await run(['new', 'broken']);
    const has = async (...args: string[]) => (await run(['test', 'broken', ...args])).text;
    expect(await has('nope')).toContain('It has no tool "nope", only: count_words');
    expect(await has('count_words', '{')).toContain('The input is not JSON');
    expect(await has('count_words', '[]')).toContain('The input has to be a JSON object');
    await fs.writeFile(join(cwd, 'broken/index.js'), 'export default { tools: {} };');
    const { code, text } = await run(['test', 'broken']);
    expect(code).toBe(1);
    expect(text).toContain('index.js does not export the tool "count_words"');
  });

  it('has examples that work', async () => {
    const folders = (await fs.readdir(EXAMPLES, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
    for (const name of folders) {
      const { code, text } = await run(['test', join(EXAMPLES, name)]);
      expect(code, text).toBe(0);
      expect(text).not.toContain('It adds nothing');
    }
    await fs.writeFile(
      join(cwd, 'data.csv'),
      'city,people,note\r\nBern,134000,"small, ""old"""\r\nRome,2760000,\r\nBern,1,"two\nlines"\r\n',
    );
    const summary = [join(EXAMPLES, 'csv-tools'), 'csv_summary', '{"file":"data.csv"}'];
    expect((await run(['test', ...summary])).text).toBe(`data.csv has 3 rows and 3 columns.
- city: 3 filled in, 2 different
- people: 3 filled in, 3 different, 1 to 2760000
- note: 2 filled in, 2 different
`);
    const part = (pct: number) => ({ pct, covered: pct, total: 100 });
    const total = { lines: part(90), branches: part(30), branchesTrue: part(0) };
    await fs.writeFile(join(cwd, 'coverage.json'), JSON.stringify({ total }));
    const show = [join(EXAMPLES, 'coverage-card'), 'show_coverage', '{"file":"coverage.json"}'];
    expect((await run(['test', ...show])).text).toBe(
      'lines: 90% (90 of 100)\nbranches: 30% (30 of 100)\n\nOn screen: Test coverage (warn)\n  lines  90% (90 of 100) (ok)\n  branches  30% (30 of 100) (bad)\n',
    );
  });
});
