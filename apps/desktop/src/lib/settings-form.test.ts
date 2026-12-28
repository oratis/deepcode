import { describe, expect, it } from 'vitest';
import { settingAt, withSetting } from './settings-form.js';

const FILE = {
  model: 'deepseek-chat',
  statusLine: { command: 'date' },
  permissions: { defaultMode: 'plan', allow: ['Bash(ls)'], alwaysAllow: ['Read'] },
};

describe('settingAt', () => {
  it('reads a setting, and nothing where there is none', () => {
    expect(settingAt(FILE, 'permissions.defaultMode')).toBe('plan');
    for (const path of ['sandbox.mode', 'model.name', 'permissions.allow.0'])
      expect(settingAt(FILE, path), path).toBeUndefined();
  });
});

describe('withSetting', () => {
  it('changes one setting and nothing else, in a copy', () => {
    const before = structuredClone(FILE);
    expect(withSetting(FILE, 'permissions.defaultMode', 'default')).toEqual({
      ...FILE,
      permissions: { ...FILE.permissions, defaultMode: 'default' },
    });
    expect(FILE).toEqual(before);
  });

  it('makes the object a new setting needs, and removes it with the last one', () => {
    const made = withSetting(FILE, 'sandbox.mode', 'read-only');
    expect(made).toEqual({ ...FILE, sandbox: { mode: 'read-only' } });
    expect(withSetting(made, 'sandbox.mode', undefined)).toEqual(FILE);
    expect(withSetting(FILE, 'permissions.defaultMode', undefined).permissions).toEqual({
      allow: ['Bash(ls)'],
      alwaysAllow: ['Read'],
    });
  });

  it.each([['off'], [['mode']], [3]])('does not overwrite %j, which is no object', (sandbox) => {
    expect(() => withSetting({ sandbox }, 'sandbox.mode', 'read-only')).toThrow('"sandbox"');
  });
});
