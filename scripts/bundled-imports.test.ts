// The CLI, the desktop app and the editor extension ship as one bundled file.
// A module that is imported by a computed name is not in it: `import(name)`
// works from the repository, fails for users, and is easily caught by a
// fallback that hides it. Reminders and sub-agents were missing from releases
// that way until 0.6.1.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const sources = ['packages/core', 'packages/kernel', 'packages/protocol']
  .concat(['apps/cli', 'apps/server', 'apps/lsp', 'apps/vscode'])
  .flatMap((folder) =>
    readdirSync(join(root, folder, 'src'), { recursive: true, encoding: 'utf8' }).map((name) =>
      join(folder, 'src', name),
    ),
  )
  .filter((name) => name.endsWith('.ts') && !/\.test(-util)?\.ts$/.test(name));

it('imports modules by a name that the bundler can read', () => {
  expect(sources.length).toBeGreaterThan(100);
  const computed = sources.filter((name) =>
    // `import(require(` is in a script that a plugin's own process runs.
    /\bimport\(\s*(?!['"/\s]|require\()/.test(
      readFileSync(join(root, name), 'utf8').replace(/typeof import\(|^\s*(\/\/|\*).*$/gm, ''),
    ),
  );
  expect(computed).toEqual([]);
});
