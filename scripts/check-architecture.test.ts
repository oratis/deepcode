import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { check } from './check-architecture.mjs';

const RULES = {
  LAYERS: {
    'packages/core/src': ['node:'],
    'apps/page/src': ['@deepcode/core/pure', 'react'],
    'apps/host/src': ['node:', '@deepcode/core'],
  },
  EXECUTORS: { 'packages/core/src/execution.ts': 'asks the rules' },
  PROCESSES: { 'packages/core/src/bash.ts': 'runs commands' },
  UNUSED: {},
};

/** A small repository that follows every rule. */
const GOOD: Record<string, string> = {
  'packages/core/package.json': JSON.stringify({
    exports: { '.': './dist/index.js', './pure': './dist/pure/index.js' },
  }),
  'packages/core/src/index.ts': `export { execute } from './execution.js';`,
  'packages/core/src/types.ts': `export interface ToolHandler { execute(input: string): void }`,
  'packages/core/src/pure/index.ts': `export const add = (a: number, b: number) => a + b;`,
  'packages/core/src/bash.ts': `import { spawn } from 'node:child_process';
    import type { ToolHandler } from './types.js';
    export const bash: ToolHandler = { execute: (input) => void spawn(input) };`,
  'packages/core/src/execution.ts': `import { bash } from './bash.js';
    export const execute = (input: string) => bash.execute(input);`,
  'apps/page/src/main.ts': `import { add } from '@deepcode/core/pure';
    import type { ToolHandler } from '@deepcode/core/types';
    add(1, 2) satisfies number; ({}) as ToolHandler;`,
  'apps/host/src/main.ts': `import { execute } from '@deepcode/core'; execute('ls');`,
};

describe('check-architecture', () => {
  let root = '';
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function errorsWith(changes: Record<string, string>, rules: object = {}): string[] {
    root = mkdtempSync(join(tmpdir(), 'deepcode-architecture-'));
    for (const [name, text] of Object.entries({ ...GOOD, ...changes })) {
      mkdirSync(join(root, dirname(name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return check(root, { ...RULES, ...rules });
  }

  it('has nothing to say about sources that keep to the rules', () => {
    expect(errorsWith({})).toEqual([]);
  });

  it.each([
    ['a page that imports core', `import { execute } from '@deepcode/core'; execute('');`],
    ['a page that imports it later', `await import('@deepcode/core');`],
    ['a page that passes it on', `export { execute } from '@deepcode/core';`],
    ['a page that reads files', `import { readFileSync } from 'node:fs'; readFileSync('');`],
    ['a page that starts a process', `import 'child_process';`],
    ['a page that goes around the package', `import '../../../packages/core/src/bash.js';`],
  ])('refuses %s', (_, text) => {
    expect(errorsWith({ 'apps/page/src/other.ts': text })).toEqual([
      expect.stringMatching(/^apps\/page\/src\/other\.ts:1 imports /),
    ]);
  });

  it('lets a page name a type, and a test import what it likes', () => {
    expect(
      errorsWith({
        'apps/page/src/other.ts': `import { type execute } from '@deepcode/core';
          export type Run = typeof execute;`,
        'apps/page/src/main.test.ts': `import 'node:fs'; import '@deepcode/core';`,
      }),
    ).toEqual([]);
  });

  it('refuses a tool call outside of the execution service, however it got the tool', () => {
    expect(
      errorsWith({
        'packages/core/src/shortcut.ts': `import type { ToolHandler } from './types.js';
          const run = (tools: Map<string, ToolHandler>) => tools.get('Bash')?.execute('ls'); run(new Map());`,
      }),
    ).toEqual([
      'packages/core/src/shortcut.ts:2 calls a tool by itself, past the permission rules.',
    ]);
  });

  it('refuses a new place that starts processes', () => {
    expect(
      errorsWith({
        'apps/host/src/git.ts': `import { execFile } from 'node:child_process'; execFile('git');`,
      }),
    ).toEqual([expect.stringMatching(/^apps\/host\/src\/git\.ts starts processes/)]);
  });

  it('finds what only tests use, and what core offers to nobody', () => {
    expect(
      errorsWith({
        'packages/core/src/old.ts': `export const old = 1; export const both = 2;`,
        'packages/core/src/old.test.ts': `import { old, both } from './old.js'; old + both;`,
        'packages/core/src/index.ts': `export { execute } from './execution.js';
          export { bash } from './bash.js';`,
        'apps/host/src/lazy.ts': `const { both } = await import('../../../packages/core/src/old.js'); both;`,
      }).sort(),
    ).toEqual([
      expect.stringMatching(/^apps\/host\/src\/lazy\.ts:1 imports .*outside of apps\/host\/src/),
      'packages/core/src/index.ts exports bash, which nothing outside of core uses.',
      'packages/core/src/old.ts exports old, which nothing but tests uses.',
    ]);
  });

  it('sees every way to use an export', () => {
    expect(
      errorsWith({
        'packages/core/src/kit.ts': `export const a = 1; export const b = 2; export const c = 3;
          export const d = 4; export class E {} export const f = () => 6;`,
        'packages/core/src/bash.ts': `${GOOD['packages/core/src/bash.ts']}
          import { a, b as other } from './kit.js'; import * as kit from './kit.js';
          const { d } = await import('./kit.js');
          type T = typeof kit.f;
          void [{ a }, { b: other }, kit.c, d, class extends kit.E {}, null as unknown as T];`,
      }),
    ).toEqual([]);
  });

  it('finds a way into core that nothing takes', () => {
    expect(errorsWith({ 'apps/page/src/main.ts': `export {};` })).toEqual([
      'packages/core/package.json exports ./pure, which nothing imports.',
      'packages/core/src/pure/index.ts exports add, which nothing but tests uses.',
    ]);
  });

  it('asks for the rules of a new part', () => {
    expect(errorsWith({ 'apps/new/src/main.ts': `export {};` })).toEqual([
      'apps/new/src/main.ts belongs to no part. Say in LAYERS what it may import.',
    ]);
  });

  it('does not let an exception outlive its reason', () => {
    expect(
      errorsWith(
        {},
        {
          EXECUTORS: { ...RULES.EXECUTORS, 'packages/core/src/gone.ts': '' },
          PROCESSES: { ...RULES.PROCESSES, 'packages/core/src/types.ts': '' },
          UNUSED: { 'packages/core/src/execution.ts': ['execute'] },
        },
      ),
    ).toEqual([
      'packages/core/src/gone.ts is in EXECUTORS, and need not be.',
      'packages/core/src/types.ts is in PROCESSES, and need not be.',
      'packages/core/src/execution.ts execute is in UNUSED, and need not be.',
    ]);
  });
});
