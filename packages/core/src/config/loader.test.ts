import { mkdtemp, rm } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendAllowMatcher,
  deepMerge,
  loadSettings,
  settingsPaths,
  writeSettings,
} from './loader.js';
import { evaluatePermission } from './permissions.js';

describe('settings loader', () => {
  let home: string;
  let cwd: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dc-home-'));
    cwd = await mkdtemp(join(tmpdir(), 'dc-cwd-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it('returns empty when no settings files exist', async () => {
    const s = await loadSettings({ cwd, home });
    expect(s.merged).toEqual({});
    expect(s.layers.user).toBeUndefined();
    expect(s.layers.project).toBeUndefined();
    expect(s.layers.local).toBeUndefined();
  });

  it('reads user-level only', async () => {
    const userPath = join(home, '.deepcode', 'settings.json');
    await writeSettings(userPath, { model: 'deepseek-chat', effortLevel: 'low' });
    const s = await loadSettings({ cwd, home });
    expect(s.merged.model).toBe('deepseek-chat');
    expect(s.merged.effortLevel).toBe('low');
  });

  it('--settings overrides all discovered layers (highest precedence)', async () => {
    await writeSettings(join(home, '.deepcode', 'settings.json'), {
      model: 'deepseek-chat',
      effortLevel: 'low',
    });
    await writeSettings(join(cwd, '.deepcode', 'settings.local.json'), {
      model: 'deepseek-reasoner',
    });
    const overridePath = join(cwd, 'custom-settings.json');
    await writeSettings(overridePath, { effortLevel: 'max' });
    const s = await loadSettings({ cwd, home, settingsPath: overridePath });
    expect(s.merged.model).toBe('deepseek-reasoner'); // override didn't set model → local wins
    expect(s.merged.effortLevel).toBe('max'); // override wins over user's low
    expect(s.layers.override).toEqual({ effortLevel: 'max' });
    expect(s.sources.overridePath).toBe(overridePath);
  });

  it('--settings with a missing file is a hard error', async () => {
    await expect(
      loadSettings({ cwd, home, settingsPath: join(cwd, 'does-not-exist.json') }),
    ).rejects.toThrow(/--settings/);
  });

  it('project overrides user', async () => {
    await writeSettings(join(home, '.deepcode', 'settings.json'), {
      model: 'deepseek-chat',
      effortLevel: 'low',
    });
    await writeSettings(join(cwd, '.deepcode', 'settings.json'), {
      model: 'deepseek-reasoner',
    });
    const s = await loadSettings({ cwd, home });
    expect(s.merged.model).toBe('deepseek-reasoner');
    expect(s.merged.effortLevel).toBe('low'); // inherited from user
  });

  it('local overrides project + user', async () => {
    await writeSettings(join(home, '.deepcode', 'settings.json'), { model: 'deepseek-chat' });
    await writeSettings(join(cwd, '.deepcode', 'settings.json'), { model: 'deepseek-reasoner' });
    await writeSettings(join(cwd, '.deepcode', 'settings.local.json'), { model: 'override' });
    const s = await loadSettings({ cwd, home });
    expect(s.merged.model).toBe('override');
  });

  it('tracks the winning source of each leaf without exposing values', async () => {
    const userPath = join(home, '.deepcode', 'settings.json');
    const projectPath = join(cwd, '.deepcode', 'settings.json');
    await writeSettings(userPath, {
      model: 'deepseek-chat',
      permissions: { allow: ['Read'] },
    });
    await writeSettings(projectPath, {
      model: 'deepseek-reasoner',
      permissions: { deny: ['Bash'] },
    });

    const loaded = await loadSettings({ cwd, home });
    expect(loaded.provenance).toEqual({
      '/model': { layer: 'project', path: projectPath },
      '/permissions/allow': { layer: 'user', path: userPath },
      '/permissions/deny': { layer: 'project', path: projectPath },
    });
    expect(JSON.stringify(loaded.provenance)).not.toContain('deepseek-reasoner');
  });

  it('deepMerge merges nested objects, arrays replace', () => {
    const merged = deepMerge<Record<string, unknown>>(
      { a: { x: 1, y: 2 }, list: [1, 2] },
      { a: { y: 9, z: 3 }, list: [9] },
    );
    expect(merged.a).toEqual({ x: 1, y: 9, z: 3 });
    expect(merged.list).toEqual([9]); // replaced, not concatenated
  });

  it('settingsPaths uses .deepcode/ layout', () => {
    const p = settingsPaths({ cwd: '/proj', home: '/home/u' });
    expect(p.userPath).toBe('/home/u/.deepcode/settings.json');
    expect(p.projectPath).toBe('/proj/.deepcode/settings.json');
    expect(p.localPath).toBe('/proj/.deepcode/settings.local.json');
  });

  it('settingsPaths accepts a direct DeepCode data directory', () => {
    const paths = settingsPaths({ cwd: '/proj', directory: '/custom/deepcode' });
    expect(paths.userPath).toBe('/custom/deepcode/settings.json');
  });

  it('reports parse errors loudly', async () => {
    const path = join(home, '.deepcode', 'settings.json');
    await fs.mkdir(join(home, '.deepcode'), { recursive: true });
    await fs.writeFile(path, '{ not valid json');
    await expect(loadSettings({ cwd, home })).rejects.toThrow(/parse/i);
  });

  it('rejects non-object settings and prototype-pollution keys', async () => {
    const path = join(home, '.deepcode', 'settings.json');
    await fs.mkdir(join(home, '.deepcode'), { recursive: true });
    await fs.writeFile(path, '[]');
    await expect(loadSettings({ cwd, home })).rejects.toThrow(/JSON object/);
    await fs.writeFile(path, '{"permissions":{"__proto__":{"allow":["Bash"]}}}');
    await expect(loadSettings({ cwd, home })).rejects.toThrow(/Unsafe settings key/);
  });

  it('merges permissions objects (not arrays)', async () => {
    await writeSettings(join(home, '.deepcode', 'settings.json'), {
      permissions: { allow: ['Read'] },
    });
    await writeSettings(join(cwd, '.deepcode', 'settings.json'), {
      permissions: { deny: ['Read(/etc/*)'] },
    });
    const s = await loadSettings({ cwd, home });
    expect(s.merged.permissions?.allow).toEqual(['Read']);
    expect(s.merged.permissions?.deny).toEqual(['Read(/etc/*)']);
  });

  describe('appendAllowMatcher', () => {
    it('creates the file and inserts the matcher when none exist', async () => {
      const path = join(home, '.deepcode', 'settings.local.json');
      await appendAllowMatcher(path, 'Bash');
      const raw = JSON.parse(await fs.readFile(path, 'utf8'));
      expect(raw.permissions.alwaysAllow).toEqual(['Bash']);
    });

    it('preserves existing allow entries', async () => {
      const path = join(home, '.deepcode', 'settings.local.json');
      await writeSettings(path, {
        model: 'deepseek-chat',
        permissions: { allow: ['Read'] },
      });
      await appendAllowMatcher(path, 'Bash');
      const raw = JSON.parse(await fs.readFile(path, 'utf8'));
      expect(raw.permissions).toEqual({ allow: ['Read'], alwaysAllow: ['Bash'] });
      expect(raw.model).toBe('deepseek-chat'); // unrelated fields untouched
    });

    it('is idempotent — does not duplicate', async () => {
      const path = join(home, '.deepcode', 'settings.local.json');
      await appendAllowMatcher(path, 'Bash');
      await appendAllowMatcher(path, 'Bash');
      const raw = JSON.parse(await fs.readFile(path, 'utf8'));
      expect(raw.permissions.alwaysAllow).toEqual(['Bash']);
    });

    it('takes nothing away from the rules of the user', async () => {
      const cwd = join(home, 'project');
      await writeSettings(settingsPaths({ cwd, home }).userPath, {
        permissions: { allow: ['Read', 'Bash(git diff:*)'], deny: ['Bash(rm:*)'] },
      });
      await appendAllowMatcher(settingsPaths({ cwd, home }).localPath, 'Bash(=npm test)');
      await appendAllowMatcher(settingsPaths({ cwd, home }).localPath, 'Bash(=rm x)');
      const rules = (await loadSettings({ cwd, home })).merged.permissions;
      const verdict = (tool: string, command = '') =>
        evaluatePermission({ tool, input: { command } }, rules);
      expect(verdict('Bash', 'npm test')).toBe('allow');
      expect(verdict('Read')).toBe('allow');
      expect(verdict('Bash', 'git diff')).toBe('allow');
      expect(verdict('Bash', 'npm test x')).toBe('no-match');
      expect(verdict('Bash', 'rm x')).toBe('deny');
    });

    it('ignores empty / whitespace matchers', async () => {
      const path = join(home, '.deepcode', 'settings.local.json');
      await appendAllowMatcher(path, '   ');
      // file should not even be created
      await expect(fs.access(path)).rejects.toThrow();
    });

    it('handles allow being absent on existing file', async () => {
      const path = join(home, '.deepcode', 'settings.local.json');
      await writeSettings(path, { permissions: { deny: ['Read'] } });
      await appendAllowMatcher(path, 'Bash');
      const raw = JSON.parse(await fs.readFile(path, 'utf8'));
      expect(raw.permissions.alwaysAllow).toEqual(['Bash']);
      expect(raw.permissions.deny).toEqual(['Read']);
    });
  });
});
