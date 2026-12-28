import { describe, expect, it } from 'vitest';
import { evaluatePermission } from '../config/permissions.js';
import { effectivePermissions, SAFE_READONLY_TOOLS } from './policy.js';

describe('effectivePermissions', () => {
  const allow = [...SAFE_READONLY_TOOLS];

  it('defaults to the read-only tools, also next to an "always allow" answer', () => {
    expect(effectivePermissions(undefined)).toEqual({ allow });
    const rules = effectivePermissions({ alwaysAllow: ['Bash(=npm test)'] });
    expect(rules).toEqual({ allow, alwaysAllow: ['Bash(=npm test)'] });
    expect(evaluatePermission({ tool: 'Read', input: {} }, rules)).toBe('allow');
    expect(evaluatePermission({ tool: 'Bash', input: { command: 'npm test' } }, rules)).toBe(
      'allow',
    );
  });

  it('leaves configured rules as they are', () => {
    for (const rules of [{ allow: [] }, { deny: ['Read'] }, { defaultMode: 'plan' as const }])
      expect(effectivePermissions(rules)).toBe(rules);
  });
});
